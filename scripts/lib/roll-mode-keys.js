import { MODULE_ID, SETTINGS } from "../constants.js";

// Shift+click rolls with advantage, Ctrl+click (Cmd on Mac) with disadvantage — on the sheet and
// on the hotbar alike — without touching the sheet's Normal/Advantage/Disadvantage switch.
// A plain click still uses whatever the switch says.
//
// The system keeps the mode in actor.flags.dungeonworld.rollMode and reads it once inside
// DwRolls.rollMoveExecute (rolls.js 1.10.0). So:
// 1. a capture listener remembers the modifier keys of the latest click;
// 2. DwRolls.rollMove (entered right after that click) turns them into a pending mode for the actor
//    — kept until the actual roll, because moves that ask for a stat open a dialog first;
// 3. DwRolls.rollMoveExecute sets the flag in memory only while the roll runs, then puts the old
//    value back. Nothing is saved.

// Other automations may open confirm dialogs between the click and the roll, so clicks inside a
// dialog do not overwrite the remembered keys, and the keys stay valid for a while.
const CLICK_WINDOW_MS = 60 * 1000;
const PENDING_MS = 60 * 1000;

let lastClick = { mode: null, at: 0 };
const pending = new Map(); // actorId -> { mode, at }

function isEnabled() {
  try {
    return game.system.id === "dungeonworld" && !!game.settings.get(MODULE_ID, SETTINGS.ENABLE_ROLL_MODE_KEYS);
  } catch (err) {
    return false;
  }
}

function rememberClick(event) {
  if (event.target?.closest?.(".application.dialog, .dialog, .window-app.dialog")) return;
  const mode = event.shiftKey ? "adv" : event.ctrlKey || event.metaKey ? "dis" : null;
  lastClick = { mode, at: Date.now() };
}

function clickMode() {
  return Date.now() - lastClick.at <= CLICK_WINDOW_MS ? lastClick.mode : null;
}

function takePending(actor) {
  const entry = actor ? pending.get(actor.id) : null;
  if (!entry) return null;
  pending.delete(actor.id);
  return Date.now() - entry.at <= PENDING_MS ? entry.mode : null;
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
      const mode = clickMode();
      lastClick = { mode: null, at: 0 };
      if (mode) pending.set(options.actor.id, { mode, at: Date.now() });
      else pending.delete(options.actor.id);
    }
    return originalRollMove.call(this, options);
  };
  wrappedRollMove.__dwautoRollModeKeys = true;
  DwRolls.rollMove = wrappedRollMove;

  const originalExecute = DwRolls.rollMoveExecute;
  const wrappedExecute = function (...args) {
    const actor = this.actor;
    const mode = isEnabled() ? takePending(actor) : null;
    if (!mode || !actor) return originalExecute.apply(this, args);

    actor.flags.dungeonworld ??= {};
    const before = actor.flags.dungeonworld.rollMode;
    actor.flags.dungeonworld.rollMode = mode;
    // The system reads the mode after an await (it test-evaluates the formula first), so keep the
    // in-memory value until the roll has finished. If the system saved a new mode meanwhile
    // ("reset advantage after roll"), leave that alone.
    const restore = () => {
      if (actor.flags.dungeonworld?.rollMode === mode) actor.flags.dungeonworld.rollMode = before;
    };
    try {
      return Promise.resolve(originalExecute.apply(this, args)).finally(restore);
    } catch (err) {
      restore();
      throw err;
    }
  };
  DwRolls.rollMoveExecute = wrappedExecute;
}

// Hotbar number keys: Shift+1..0 runs that slot with advantage, Ctrl+Shift+1..0 with disadvantage.
// (Plain Ctrl+number is taken by the browser for switching tabs; Alt+number is Foundry's hotbar page.)
// Players can rebind these under Configure Controls. Called from init.
export function registerRollModeKeybindings() {
  if (game.system.id !== "dungeonworld") return;
  const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];
  for (const [mode, modifiers, labelKey] of [
    ["adv", ["Shift"], "DWAUTO.RollModeKeys.KeyAdv"],
    ["dis", ["Control", "Shift"], "DWAUTO.RollModeKeys.KeyDis"]
  ]) {
    digits.forEach((digit, index) => {
      game.keybindings.register(MODULE_ID, `hotbar-${mode}-${digit}`, {
        name: game.i18n.format(labelKey, { n: digit }),
        editable: [{ key: `Digit${digit}`, modifiers }],
        onDown: () => {
          if (!isEnabled()) return false;
          const page = ui.hotbar?.page ?? 1;
          const slot = (page - 1) * 10 + index + 1;
          const macro = game.macros.get(game.user.hotbar?.[slot]);
          if (!macro) return false;
          lastClick = { mode, at: Date.now() };
          macro.execute();
          return true;
        },
        precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL
      });
    });
  }
}
