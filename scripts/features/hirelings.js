import { MODULE_ID, SETTINGS } from "../constants.js";
import { injectActorTab } from "../lib/actor-tabs.js";
import { CompatDialog } from "../lib/dialogs.js";
import { queryGM, registerQuery, updateActorAsGM } from "../lib/gm-query.js";
import { logAutomation } from "../lib/automation-log.js";

// Hirelings (rulebook "Hirelings"): an NPC actor becomes a hireling through a tab on its sheet.
// While "employed" is on, every player character sheet gets a Hirelings tab listing it, with a
// button to roll the "Order Hirelings" move (+Loyalty).
//
// Only two skills are automated for now:
// - Bodyguard: when a character takes damage through the system's apply-damage buttons, the GM is
//   asked "Will X block it?". If yes, the character's armor counts +Bodyguard for that hit and
//   the hireling's current Bodyguard drops by 1 (rest or healing restores it — the reset button on
//   the hireling tab). features/hit-trigger.js calls resolveBodyguard.
// - Soldier: the weapon dialog shows a "fight together with X" checkbox; checked, damage gets
//   +Soldier. features/attack-assistant.js reads getSoldierHirelings.
//
// Data lives in the NPC's flags (flags.dw-automation.hireling). The player's own rolls never
// write to the hireling directly — changes go through updateActorAsGM.

const FLAG = "hireling";
const DEFAULTS = {
  employed: false,
  loyalty: 0,
  bodyguard: 0,
  bodyguardCurrent: 0,
  soldier: 0,
  cost: "",
  nextLoyaltyMod: 0,
  prevDefaultOwnership: null
};

export function isHirelingsEnabled() {
  try {
    return game.system.id === "dungeonworld" && !!game.settings.get(MODULE_ID, SETTINGS.ENABLE_HIRELINGS);
  } catch (err) {
    return false;
  }
}

export function getHirelingData(actor) {
  return { ...DEFAULTS, ...(actor?.getFlag(MODULE_ID, FLAG) ?? {}) };
}

/** Employed hirelings (NPC actors with the employed toggle on). */
export function getEmployedHirelings() {
  if (!isHirelingsEnabled()) return [];
  return game.actors.filter((a) => a.type === "npc" && getHirelingData(a).employed);
}

/** Employed hirelings who can still block (current Bodyguard above 0). */
export function getBodyguardCandidates() {
  return getEmployedHirelings().filter((a) => getHirelingData(a).bodyguardCurrent > 0);
}

/** Employed hirelings with the Soldier skill. */
export function getSoldierHirelings() {
  return getEmployedHirelings().filter((a) => getHirelingData(a).soldier > 0);
}

const esc = (s) => foundry.utils.escapeHTML(String(s ?? ""));
// Korean particles: pick the form that fits the last syllable (ARCHITECTURE.md: 조사 규칙).
const PARTICLES = { iga: ["이", "가"], eulreul: ["을", "를"], eunneun: ["은", "는"], wagwa: ["과", "와"] };
export function josa(word, type) {
  const w = String(word ?? "");
  const code = w.charCodeAt(w.length - 1);
  const [withFinal, withoutFinal] = PARTICLES[type];
  if (code >= 0xac00 && code <= 0xd7a3) return w + ((code - 0xac00) % 28 ? withFinal : withoutFinal);
  return `${w}${withFinal}(${withoutFinal})`;
}
/** name + its particle forms, for i18n strings like "{nameIga}". */
export function nameParts(prefix, name) {
  return {
    [prefix]: name,
    [`${prefix}Iga`]: josa(name, "iga"),
    [`${prefix}Eulreul`]: josa(name, "eulreul"),
    [`${prefix}Eunneun`]: josa(name, "eunneun"),
    [`${prefix}Wagwa`]: josa(name, "wagwa")
  };
}

const t = (key, data) => (data ? game.i18n.format(`DWAUTO.Hireling.${key}`, data) : game.i18n.localize(`DWAUTO.Hireling.${key}`));
const signed = (n) => (n >= 0 ? `+${n}` : `${n}`);

function announce(hireling, html) {
  ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor: hireling }),
    content: `<p class="dwauto-action-applied"><i class="fas fa-user-shield"></i> ${html}</p>`
  });
  logAutomation("info", html.replace(/<[^>]+>/g, ""), { actor: hireling, source: "applied" });
}

// ---------- Bodyguard ----------

// Runs on the GM's client (query handler). Shows the choice; on "yes" spends 1 Bodyguard and
// posts the chat line. Returns { hirelingId, bonus } or null.
async function promptBodyguardOnGM({ actorId, damage, hirelingIds }) {
  const target = game.actors.get(actorId);
  const guards = (hirelingIds ?? []).map((id) => game.actors.get(id)).filter((a) => a && getHirelingData(a).bodyguardCurrent > 0);
  if (!target || guards.length === 0) return null;

  const chosenId = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const buttons = {};
    for (const g of guards) {
      const d = getHirelingData(g);
      buttons[`g${g.id}`] = {
        label: t("BlockButton", { ...nameParts("name", g.name), bonus: d.bodyguardCurrent }),
        callback: () => done(g.id)
      };
    }
    buttons.none = { label: t("NoBlockButton"), callback: () => done(null) };
    new CompatDialog({
      title: t("BlockTitle"),
      content: `<p>${t("BlockPrompt", { target: esc(target.name), damage, names: guards.map((g) => esc(g.name)).join(", ") })}</p>`,
      buttons,
      default: "none",
      close: () => done(null)
    }).render(true);
  });
  if (!chosenId) return null;

  const hireling = game.actors.get(chosenId);
  const data = getHirelingData(hireling);
  const bonus = data.bodyguardCurrent;
  const next = Math.max(0, bonus - 1);
  await hireling.setFlag(MODULE_ID, FLAG, { ...data, bodyguardCurrent: next });
  announce(hireling, t("Blocked", { ...nameParts("name", esc(hireling.name)), ...nameParts("target", esc(target.name)), bonus, from: bonus, to: next }));
  if (next === 0) announce(hireling, t("BodyguardSpent", nameParts("name", esc(hireling.name))));
  return { hirelingId: chosenId, bonus };
}

/**
 * Called from features/hit-trigger.js before the damage lands. Needs the system's armor info
 * (options.dw.armor) to re-derive the damage with extra armor; without it there is no prompt.
 * Returns { damage, options } (possibly unchanged).
 */
export async function resolveBodyguard(actor, damage, options, recalc) {
  const guards = getBodyguardCandidates();
  if (!guards.length || !options?.dw?.armor || damage <= 0) return { damage, options };

  const answer = await queryGM("hirelingBodyguard", { actorId: actor.id, damage, hirelingIds: guards.map((g) => g.id) }, null);
  if (!answer?.bonus) return { damage, options };

  const currentArmor = Number(actor.system.attributes?.ac?.value ?? 0);
  const newDamage = recalc(damage, options, currentArmor + answer.bonus);
  if (newDamage === null) return { damage, options };

  const nextOptions = foundry.utils.deepClone(options);
  const armorInfo = nextOptions.dw.armor;
  const rawAmount = damage + (Number(armorInfo.reduced) || 0);
  armorInfo.reduced = rawAmount - newDamage;
  nextOptions.dwautoBodyguardBonus = (Number(options.dwautoBodyguardBonus) || 0) + answer.bonus;
  return { damage: newDamage, options: nextOptions };
}

// ---------- Order Hirelings ----------

async function rollOrder(hireling, orderingActor) {
  const data = getHirelingData(hireling);
  let formula = "2d6";
  for (const n of [data.loyalty, data.nextLoyaltyMod]) {
    if (n) formula += n > 0 ? ` + ${n}` : ` - ${-n}`;
  }
  const roll = await new Roll(formula).evaluate();
  const total = roll.total;
  const outcome = total >= 10 ? "OrderStrong" : total >= 7 ? "OrderWeak" : "OrderMiss";
  const modNote = data.nextLoyaltyMod ? `<br><span class="dwauto-action-detail">${t("OrderModUsed", { mod: signed(data.nextLoyaltyMod) })}</span>` : "";
  await roll.toMessage({
    speaker: ChatMessage.getSpeaker({ actor: orderingActor ?? hireling }),
    flavor: `<h3>${t("OrderTitle")}: ${esc(hireling.name)}</h3><p>${t(outcome, nameParts("name", esc(hireling.name)))}</p>${modNote}`
  });
  if (data.nextLoyaltyMod) {
    await updateActorAsGM(hireling, { [`flags.${MODULE_ID}.${FLAG}.nextLoyaltyMod`]: 0 });
  }
}

// ---------- NPC sheet: the Hireling tab (GM only) ----------

function renderHirelingTab($body, actor) {
  const d = getHirelingData(actor);
  $body.append(`
    <div class="dwauto-hireling">
      <p class="dwauto-hint">${t("TabHint")}</p>
      <div class="form-group"><label>${t("Employed")}</label><input type="checkbox" name="employed" ${d.employed ? "checked" : ""}></div>
      <div class="form-group"><label>${t("Loyalty")}</label><input type="number" name="loyalty" value="${d.loyalty}"></div>
      <div class="form-group"><label>${t("Bodyguard")}</label><input type="number" name="bodyguard" min="0" value="${d.bodyguard}">
        <span class="dwauto-hint">${t("BodyguardNow", { now: d.bodyguardCurrent, max: d.bodyguard })}</span>
        <button type="button" data-action="restore">${t("Restore")}</button></div>
      <div class="form-group"><label>${t("Soldier")}</label><input type="number" name="soldier" min="0" value="${d.soldier}"></div>
      <div class="form-group"><label>${t("Cost")}</label><input type="text" name="cost" value="${esc(d.cost)}"></div>
      <div class="form-group"><label>${t("NextMod")}</label>
        <select name="nextLoyaltyMod">${[-1, 0, 1].map((n) => `<option value="${n}" ${d.nextLoyaltyMod === n ? "selected" : ""}>${signed(n)}</option>`).join("")}</select></div>
    </div>`);

  const save = async (patch) => {
    const next = { ...getHirelingData(actor), ...patch };
    const updates = { [`flags.${MODULE_ID}.${FLAG}`]: next };
    // Employed hirelings must be readable by players (their sheets list them): raise default
    // ownership to Limited while employed and put the old value back when the toggle goes off.
    if ("employed" in patch) {
      const current = actor.ownership?.default ?? 0;
      if (patch.employed && current < CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED) {
        next.prevDefaultOwnership = current;
        updates["ownership.default"] = CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED;
      } else if (!patch.employed && next.prevDefaultOwnership !== null) {
        updates["ownership.default"] = next.prevDefaultOwnership;
        next.prevDefaultOwnership = null;
      }
      updates[`flags.${MODULE_ID}.${FLAG}`] = next;
    }
    await actor.update(updates);
    rerenderCharacterSheets();
  };

  $body.find('[name="employed"]').on("change", (e) => save({ employed: e.currentTarget.checked }));
  $body.find('[name="loyalty"]').on("change", (e) => save({ loyalty: Number(e.currentTarget.value) || 0 }));
  $body.find('[name="bodyguard"]').on("change", (e) => {
    // Changing the skill value refills it (the current value is "how many blocks are left").
    const v = Math.max(0, Number(e.currentTarget.value) || 0);
    save({ bodyguard: v, bodyguardCurrent: v });
  });
  $body.find('[name="soldier"]').on("change", (e) => save({ soldier: Math.max(0, Number(e.currentTarget.value) || 0) }));
  $body.find('[name="cost"]').on("change", (e) => save({ cost: e.currentTarget.value }));
  $body.find('[name="nextLoyaltyMod"]').on("change", (e) => save({ nextLoyaltyMod: Number(e.currentTarget.value) || 0 }));
  $body.find('[data-action="restore"]').on("click", async (e) => {
    e.preventDefault();
    const d2 = getHirelingData(actor);
    await save({ bodyguardCurrent: d2.bodyguard });
    announce(actor, t("Restored", { name: esc(actor.name), value: d2.bodyguard }));
  });
}

// ---------- Character sheet: the Hirelings tab ----------

function renderCharacterTab($body, actor, hirelings) {
  for (const h of hirelings) {
    const d = getHirelingData(h);
    const skills = [];
    if (d.bodyguard > 0) skills.push(t("BodyguardShort", { now: d.bodyguardCurrent, max: d.bodyguard }));
    if (d.soldier > 0) skills.push(`${t("Soldier")} ${d.soldier}`);
    const mod = d.nextLoyaltyMod ? ` <span class="dwauto-hint">(${t("NextModShort", { mod: signed(d.nextLoyaltyMod) })})</span>` : "";
    const $row = $(`
      <div class="dwauto-hireling-row">
        <img src="${esc(h.img)}" width="48" height="48">
        <div class="dwauto-hireling-info">
          <strong>${esc(h.name)}</strong>
          <div>${t("Loyalty")} ${signed(d.loyalty)}${mod}${skills.length ? ` · ${skills.join(" · ")}` : ""}</div>
          ${d.cost ? `<div class="dwauto-hint">${t("Cost")}: ${esc(d.cost)}</div>` : ""}
          ${d.bodyguard > 0 && d.bodyguardCurrent === 0 ? `<div class="dwauto-hint">${t("CannotBlock")}</div>` : ""}
        </div>
        <button type="button" data-action="order">${t("OrderButton")}</button>
      </div>`);
    $row.find('[data-action="order"]').on("click", (e) => {
      e.preventDefault();
      rollOrder(h, actor);
    });
    $body.append($row);
  }
}

function rerenderCharacterSheets() {
  for (const a of game.actors) if (a.type === "character" && a.sheet?.rendered) a.sheet.render(false);
}

function onRenderActorSheet(app, html) {
  if (!isHirelingsEnabled()) return;
  const actor = app.actor;
  if (actor.type === "npc" && game.user.isGM) {
    const $body = injectActorTab({ html, actor, tabKey: "dwauto-hireling", navLabel: t("TabLabel") });
    $body.addClass("dwauto-tab");
    renderHirelingTab($body, actor);
  } else if (actor.type === "character") {
    const hirelings = getEmployedHirelings();
    if (!hirelings.length) return;
    const $body = injectActorTab({ html, actor, tabKey: "dwauto-hirelings", navLabel: t("TabLabelPlural") });
    $body.addClass("dwauto-tab");
    renderCharacterTab($body, actor, hirelings);
  }
}

function onUpdateActor(actor, changes) {
  if (actor.type !== "npc") return;
  if (!foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.${FLAG}`)) return;
  rerenderCharacterSheets();
}

export function registerHirelings() {
  registerQuery("hirelingBodyguard", promptBodyguardOnGM);
  Hooks.on("renderActorSheet", onRenderActorSheet);
  Hooks.on("updateActor", onUpdateActor);
}
