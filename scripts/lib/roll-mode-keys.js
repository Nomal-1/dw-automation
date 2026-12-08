import { MODULE_ID, SETTINGS } from "../constants.js";
import { CompatDialog } from "./dialogs.js";

// Hold Shift while starting a roll — clicking a move on the sheet, clicking a hotbar macro, or
// pressing a hotbar number key — and a small window asks Advantage / Normal / Disadvantage for that
// one roll. Without Shift the sheet's Normal/Advantage/Disadvantage switch is used as before, and
// the switch itself is never changed.
//
// The system keeps the mode in actor.flags.dungeonworld.rollMode and reads it inside
// DwRolls.rollMoveExecute (rolls.js 1.10.0), after an await. So:
// 1. a capture listener remembers whether Shift was held on the latest click (hotbar keys set the
//    same thing from their keybinding);
// 2. DwRolls.rollMove (entered right after that) marks the actor as "ask" — kept until the actual
//    roll, because moves that ask for a stat open a dialog first;
// 3. DwRolls.rollMoveExecute asks, sets the flag in memory only while the roll runs, then puts the
//    old value back. Nothing is saved.

// Other automations may open confirm dialogs between the click and the roll, so clicks inside a
// dialog do not overwrite the remembered keys, and the keys stay valid for a while.
const CLICK_WINDOW_MS = 60 * 1000;
const PENDING_MS = 60 * 1000;

let lastClick = { ask: false, at: 0 };
const pending = new Map(); // actorId -> time marked

function isEnabled() {
  try {
    return game.system.id === "dungeonworld" && !!game.settings.get(MODULE_ID, SETTINGS.ENABLE_ROLL_MODE_KEYS);
  } catch (err) {
    return false;
  }
}

function rememberClick(event) {
  if (event.target?.closest?.(".application.dialog, .dialog, .window-app.dialog")) return;
  lastClick = { ask: !!event.shiftKey, at: Date.now() };
}

function clickAsks() {
  return lastClick.ask && Date.now() - lastClick.at <= CLICK_WINDOW_MS;
}

function takePending(actor) {
  const at = actor ? pending.get(actor.id) : null;
  if (!at) return false;
  pending.delete(actor.id);
  return Date.now() - at <= PENDING_MS;
}

/** Advantage / Normal / Disadvantage for one roll. Closing the window keeps the sheet's setting. */
function askMode(actor) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const t = (k) => game.i18n.localize(`DWAUTO.RollModeKeys.${k}`);
    new CompatDialog({
      title: t("AskTitle"),
      content: `<p>${game.i18n.format("DWAUTO.RollModeKeys.AskPrompt", { name: foundry.utils.escapeHTML(actor.name) })}</p>`,
      buttons: {
        adv: { label: t("Adv"), callback: () => done("adv") },
        def: { label: t("Normal"), callback: () => done("def") },
        dis: { label: t("Dis"), callback: () => done("dis") }
      },
      default: "adv",
      close: () => done(null)
    }).render(true);
  });
}

/** Called once on ready. */
export async function registerRollModeKeys() {
  if (game.system.id !== "dungeonworld") return;
  document.addEventListener("pointerdown", rememberClick, true);
  document.addEventListener("click", rememberClick, true);

  let DwRolls;
  try {
    ({ DwRolls } = await import("/systems/dungeonworld/module/rolls.js"));
  } catch (err) {
    console.warn(`${MODULE_ID} | roll mode keys: could not load the system's rolls.js`, err);
    return;
  }
  if (typeof DwRolls?.rollMove !== "function" || typeof DwRolls?.rollMoveExecute !== "function") return;
  if (DwRolls.rollMove.__dwautoRollModeKeys) return;

  const originalRollMove = DwRolls.rollMove;
  const wrappedRollMove = function (options = {}) {
    if (isEnabled() && options?.actor) {
      if (clickAsks()) pending.set(options.actor.id, Date.now());
      else pending.delete(options.actor.id);
      lastClick = { ask: false, at: 0 };
    }
    return originalRollMove.call(this, options);
  };
  wrappedRollMove.__dwautoRollModeKeys = true;
  DwRolls.rollMove = wrappedRollMove;

  const originalExecute = DwRolls.rollMoveExecute;
  const wrappedExecute = async function (...args) {
    const actor = this.actor;
    if (!actor || !isEnabled() || !takePending(actor)) return originalExecute.apply(this, args);

    // The class keeps the current roll on static fields; put them back after waiting for the answer.
    const saved = { actor: this.actor, actorData: this.actorData, item: this.item };
    const mode = await askMode(actor);
    Object.assign(this, saved);
    if (!mode) return originalExecute.apply(this, args);

    actor.flags.dungeonworld ??= {};
    const before = actor.flags.dungeonworld.rollMode;
    actor.flags.dungeonworld.rollMode = mode;
    try {
      return await originalExecute.apply(this, args);
    } finally {
      // If the system saved a new mode meanwhile ("reset advantage after roll"), leave that alone.
      if (actor.flags.dungeonworld?.rollMode === mode) actor.flags.dungeonworld.rollMode = before;
    }
  };
  DwRolls.rollMoveExecute = wrappedExecute;
}

// Hotbar number keys: Shift+1..0 runs that slot and asks the roll mode.
// (Ctrl+number is the browser's tab switch and Alt+number is Foundry's hotbar page.)
// Players can rebind these under Configure Controls. Called from init.
export function registerRollModeKeybindings() {
  if (game.system.id !== "dungeonworld") return;
  const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];
  digits.forEach((digit, index) => {
    game.keybindings.register(MODULE_ID, `hotbar-ask-${digit}`, {
      name: game.i18n.format("DWAUTO.RollModeKeys.KeyAsk", { n: digit }),
      editable: [{ key: `Digit${digit}`, modifiers: ["Shift"] }],
      onDown: () => {
        if (!isEnabled()) return false;
        const page = ui.hotbar?.page ?? 1;
        const slot = (page - 1) * 10 + index + 1;
        const macro = game.macros.get(game.user.hotbar?.[slot]);
        if (!macro) return false;
        lastClick = { ask: true, at: Date.now() };
        macro.execute();
        return true;
      },
      precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL
    });
  });
}
