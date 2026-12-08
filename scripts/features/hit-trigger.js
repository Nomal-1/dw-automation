import { MODULE_ID, SETTINGS } from "../constants.js";
import { CompatDialog, confirmDialog } from "../lib/dialogs.js";
import { activeGM, queryUser, registerQuery, updateActorAsGM } from "../lib/gm-query.js";
import { announceActionApplied } from "../lib/announce.js";
import { getOpenDebilities, getDebilityLabel, hasAllDebilities } from "../lib/debilities.js";
import { getShedCandidate, applyShed } from "./druid.js";
import { getEquippedArmorItems, getSacrificableArmorItems, damageArmorItem } from "./armor-assistant.js";
import { getBodyguardCandidates, resolveBodyguard } from "./hirelings.js";
import { getOutnumberedAskCandidate, applyOutnumberedAnswer, isConditionActive } from "./underdog.js";
import { findDecidingUser } from "../lib/deciding-user.js";
import { getActiveOngoingSpells, removeActiveOngoingSpell } from "../lib/ongoing-spells-state.js";
import { getHold, setHold } from "../lib/divine-hold-state.js";
import { getProtectedAllies } from "../lib/divine-protection-state.js";
import { getHoldGrantRow, getEffectiveSpellLevel } from "./spell-preparation.js";
import { isFerocitySpent, setFerocitySpent } from "../lib/animal-companion-state.js";
import { isHungerPenaltyActive, setHungerPenaltyActive } from "../lib/hunger-penalty-state.js";
import { getOrCreateTagsContainer } from "../lib/sheet-badges.js";
import { getMoveNameMap, shouldDeferForMissingTranslations } from "../lib/translation-import.js";
import { DEFAULT_HIT_TRIGGER_MOVES } from "../data/hit-trigger-moves.js";
import { findBurningBrandWeapon, addBurningBrandUses } from "./burning-brand.js";
import { setPendingRollBonus } from "../lib/roll-bonus-state.js";
import { setPendingSpellEffectBonus } from "../lib/spell-effect-bonus-state.js";
import { deactivateDuelistParryOnHit } from "./duelist-parry.js";
import { applyEverOnwardArmorRemovalOnHit } from "./ever-onward.js";
import { filterDisabledNames, isMoveItemDisabled } from "../lib/move-toggles.js";

// preUpdateActor에서 원래 HP 갱신을 취소해뒀다가(대화상자 결과를 기다리는 동안),
// 플레이어가 결국 무효화를 포기하면 이 플래그를 달아 "그대로 다시 적용"한다.
// 이 플래그가 있는 갱신은 우리 훅이 다시 가로채지 않는다(무한 루프 방지).
const SKIP_FLAG = "dwautoSkipHitTrigger";

// 데미지를 적용하는 사람(GM 등)이 아니라, 그 피해를 받는 캐릭터의 소유
// 플레이어가 무효화 여부를 결정해야 하므로 소켓으로 그 플레이어의 클라이언트에
// 대화상자를 띄운다.

function splitCommaList(settingKey) {
  const parse = (value) =>
    String(value ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const names = parse(game.settings.get(MODULE_ID, settingKey));
  // 이름 목록이면 설정 기본값(원문 영어 이름)도 항상 포함한다. 번역 자동 채우기가
  // 기본값을 한글로 바꿔 넣어도, 아이템의 원문 이름(flags.babele.originalName)으로
  // 계속 알아볼 수 있게 하기 위해서다. 한글 카드 제목과는 겹치지 않아 해가 없다.
  if (!settingKey.endsWith("Names")) return names;
  const defaults = parse(game.settings.settings.get(`${MODULE_ID}.${settingKey}`)?.default);
  // 직업별 자동화 창에서 끈 액션은 목록에서 뺀다(lib/move-toggles.js)
  return filterDisabledNames([...new Set([...names, ...defaults])]);
}

// 클레릭 신의 보우(Divine Intervention)/신의 가호(Divine Invincibility) 원문
// "you or an ally"의 "아군" 쪽: 예배 때 그 캐릭터를 보호 대상으로 지정해둔
// 다른 액터가 씬(또는 월드) 어딘가에 있으면, 그 시전자의 예비를 대신 쓰는
// 선택지를 후보에 끼워 넣는다(features/spell-preparation.js가 예배 시점에
// 보호 대상을 저장한다). 자기 자신을 지키는 경우는 이미 위 표의 "hold"
// 행이 처리하므로 여기서는 "다른 사람의 예비를 빌려 쓰는" 경우만 추가한다.
function getAllyHoldCandidates(actor) {
  const candidates = [];
  for (const caster of game.actors) {
    if (!caster || caster.id === actor.id) continue;
    if (caster.type !== "character") continue;

    const protectedIds = getProtectedAllies(caster);
    if (!protectedIds.includes(actor.id)) continue;

    const holdGrantRow = getHoldGrantRow(caster);
    if (!holdGrantRow) continue;

    candidates.push({
      name: game.i18n.format("DWAUTO.HitTrigger.AllyHoldOptionLabel", { caster: caster.name, move: holdGrantRow.name }),
      effect: "allyHold",
      casterId: caster.id,
      casterMoveName: holdGrantRow.name
    });
  }
  return candidates;
}

// Druid Shed(변신 중 피해를 무효화하며 변신 해제)는 설정 표가 아니라
// druid.js가 관리하는 상태(변신 중인지)에 딸려 있어서, 매번 이 표 기반
// 후보 목록에 조건부로 끼워 넣는다. 변신 중이 아니면 애초에 후보에
// 들어가지 않는다(features/druid.js의 getShedCandidate 참고).
function getHitTriggerCandidates(actor) {
  const table = game.settings.get(MODULE_ID, SETTINGS.HIT_TRIGGER_MOVES);
  const candidates = table.filter((row) => actor.items.some((i) => i.type === "move" && ((i.name === row.name || i.flags?.babele?.originalName === row.name) && !isMoveItemDisabled(i))));

  const shed = getShedCandidate(actor);
  if (shed) candidates.push(shed);

  candidates.push(...getAllyHoldCandidates(actor));

  return candidates;
}

async function grantForward(actor) {
  const current = Number(actor.system.attributes?.forward?.value) || 0;
  await actor.update({ "system.attributes.forward.value": current + 1 });
}

// 무효화를 위해 어느 방어구의 내구도를 깎을지 물어본다. 후보가 하나도 없으면
// (장착 중인 방어구가 없으면) null을 반환해서 아이템 손상 없이 장갑 수치만
// 깎도록 한다.
function promptArmorItemChoice(items) {
  return new Promise((resolve) => {
    const options = items.map((item) => `<option value="${item.id}">${item.name}</option>`).join("");

    new CompatDialog({
      title: game.i18n.localize("DWAUTO.HitTrigger.ArmorItemPromptTitle"),
      content: `
        <form>
          <p>${game.i18n.localize("DWAUTO.HitTrigger.ArmorItemPromptContent")}</p>
          <div class="form-group">
            <select name="item">${options}</select>
          </div>
        </form>
      `,
      buttons: {
        ok: {
          label: game.i18n.localize("DWAUTO.Confirm"),
          callback: (html) => resolve(html.find('[name="item"]').val())
        },
        cancel: {
          label: game.i18n.localize("DWAUTO.Cancel"),
          callback: () => resolve(undefined)
        }
      },
      default: "ok",
      close: () => resolve(undefined)
    }).render(true);
  });
}

// Armor Mastery/Armored Perfection: 무효화하는 대신, 실제로 장착 중인 방어구
// 하나를 골라 그 아이템의 장갑 태그를 1 깎고(0이 되면 태그를 없애고 이름에
// "(파괴됨)"을 붙임) 캐릭터의 장갑 수치도 1 내린다. 태그를 바꾼 뒤 장갑
// 재계산(armor-assistant.js)을 다시 부르지는 않는다 — 재계산을 하면 방금
// 깎은 손상이 바로 다시 합산되어 사라져버리기 때문에, 장갑 수치는 여기서
// 직접 -1 한다.
//
// 장착 중인 방어구가 아예 없으면 아이템 선택 없이 장갑 수치만 깎는다.
// 방어구가 있는데 선택을 취소하면(대화상자 닫기 포함) 이 무효화 자체를
// 취소한 것으로 보고 null을 반환한다 — 호출부가 원래 피해를 그대로
// 적용한다.
async function applyArmorNegation(actor, row, damage) {
  const equippedArmor = getSacrificableArmorItems(actor);
  let itemDetail = "";

  if (equippedArmor.length > 0) {
    const itemId = await promptArmorItemChoice(equippedArmor);
    if (itemId === undefined) return null;

    const item = actor.items.get(itemId);
    if (item) {
      const result = await damageArmorItem(item);
      itemDetail = result.destroyed
        ? game.i18n.format("DWAUTO.HitTrigger.ArmorItemDestroyed", { item: result.itemName })
        : game.i18n.format("DWAUTO.HitTrigger.ArmorItemDamaged", { item: result.itemName, value: result.newValue });
    }
  }

  const current = Number(actor.system.attributes?.ac?.value) || 0;
  const next = Math.max(0, current - 1);
  await actor.update({ "system.attributes.ac.value": next });
  if (row.grantsForward) await grantForward(actor);

  const detailKey = row.grantsForward ? "DWAUTO.HitTrigger.ArmorAppliedForward" : "DWAUTO.HitTrigger.ArmorApplied";
  const detail = game.i18n.format(detailKey, { damage, armor: next }) + (itemDetail ? `<br>${itemDetail}` : "");
  announceActionApplied(actor, row.name, detail);

  if (next === 0) {
    ui.notifications.warn(game.i18n.format("DWAUTO.HitTrigger.ArmorDestroyed", { name: actor.name }));
  }

  return true;
}

function promptDebilityChoice(actor, row) {
  return new Promise((resolve) => {
    // 확인 버튼의 콜백은 async라서 약화를 저장하는 await 도중에 Dialog가 닫히며
    // close 핸들러가 먼저 불린다. 그때 resolve(false)가 먼저 나가면 "취소"로 오해해
    // 무효화했던 피해를 그대로 다시 적용해버린다(약화도 입고 피해도 입음). 확인을
    // 눌렀다면 close에서는 아무것도 하지 않는다.
    let submitted = false;
    const open = getOpenDebilities(actor);
    const options = open.map((key) => `<option value="${key}">${getDebilityLabel(key)}</option>`).join("");

    new CompatDialog({
      title: row.name,
      content: `
        <form>
          <p>${game.i18n.localize("DWAUTO.HitTrigger.DebilityInstruction")}</p>
          <div class="form-group">
            <select name="debility">${options}</select>
          </div>
        </form>
      `,
      buttons: {
        ok: {
          label: game.i18n.localize("DWAUTO.Confirm"),
          callback: async (html) => {
            submitted = true;
            const key = html.find('[name="debility"]').val();
            await actor.update({ [`system.abilities.${key}.debility`]: true });
            announceActionApplied(
              actor,
              row.name,
              game.i18n.format("DWAUTO.HitTrigger.DebilityApplied", { debility: getDebilityLabel(key) })
            );
            resolve(true);
          }
        },
        cancel: {
          label: game.i18n.localize("DWAUTO.Cancel"),
          callback: () => resolve(false)
        }
      },
      default: "ok",
      close: () => {
        if (!submitted) resolve(false);
      }
    }).render(true);
  });
}

// 위저드 Spell Defense 전용: 완전 무효화가 아니라 "유지 중인 지속 주문 하나를
// 끝내고, 그 주문 레벨만큼만 피해를 경감"하는 대가다. 유지 중인 지속 주문
// 중 하나를 고르는 대화상자. 취소하면 null. 원문 레벨이 아니라
// getEffectiveSpellLevel(spell-preparation.js)로 계산해서, 천재/대가 등으로
// 낮춰둔 레벨이 그대로 반영되게 한다.
function promptSpellDefenseChoice(actor, row, active) {
  const options = active
    .map((s) => {
      const level = getEffectiveSpellLevel(actor, actor.items.get(s.itemId));
      return `<option value="${s.itemId}">${s.name} (Lv.${level})</option>`;
    })
    .join("");

  return new Promise((resolve) => {
    new CompatDialog({
      title: row.name,
      content: `
        <form>
          <p>${game.i18n.localize("DWAUTO.HitTrigger.SpellDefenseChooseInstruction")}</p>
          <div class="form-group">
            <select name="spell">${options}</select>
          </div>
        </form>
      `,
      buttons: {
        ok: {
          label: game.i18n.localize("DWAUTO.Confirm"),
          callback: (html) => resolve(html.find('[name="spell"]').val())
        },
        cancel: {
          label: game.i18n.localize("DWAUTO.Cancel"),
          callback: () => resolve(undefined)
        }
      },
      default: "ok",
      close: () => resolve(undefined)
    }).render(true);
  });
}

// 완전 무효화(applyArmorNegation)와 달리, 원래 피해에서 (피해 - 주문 레벨)만
// 실제로 적용한다 — buildHpChange로 원래 변경사항의 다른 필드는 그대로 두고
// hp 필드만 다시 계산해서 덮어쓴다. 선택을 취소하면 null을 반환해서 호출부가
// 원래 피해를 그대로 적용하게 한다.
async function applySpellDefense(actor, row, damage, originalChanges, originalOptions) {
  const active = getActiveOngoingSpells(actor);
  const spellId = await promptSpellDefenseChoice(actor, row, active);
  if (spellId === undefined) return null;

  const spellItem = actor.items.get(spellId);
  const spellLevel = getEffectiveSpellLevel(actor, spellItem);
  const reducedDamage = Math.max(0, damage - spellLevel);

  await removeActiveOngoingSpell(actor, spellId);

  const adjustedChanges = buildHpChange(originalChanges, actor, reducedDamage);
  await actor.update(adjustedChanges, { ...originalOptions, [SKIP_FLAG]: true });

  announceActionApplied(
    actor,
    row.name,
    game.i18n.format("DWAUTO.HitTrigger.SpellDefenseApplied", {
      spell: spellItem?.name ?? "?",
      level: spellLevel,
      original: damage,
      damage: reducedDamage
    })
  );

  return true;
}

// 클레릭 Divine Intervention/Invincibility 전용: 기원(Commune)으로 얻어둔
// hold를 하나 써서 완전 무효화한다(Armor Mastery류와 달리 장비/약화 대가가
// 없다). 이건 "자기 자신"을 지키는 경우다 — 원문의 "you or an ally" 중
// "아군" 쪽은 아래 applyAllyHoldNegation/getAllyHoldCandidates가 담당한다
// (data/hold-grant-moves.js 참고).
async function applyHoldNegation(actor, row) {
  const current = getHold(actor);
  if (current <= 0) return null;

  const next = current - 1;
  await setHold(actor, next);
  announceActionApplied(actor, row.name, game.i18n.format("DWAUTO.HitTrigger.HoldApplied", { remaining: next }));

  return true;
}

// 아군의 예비를 빌려 쓸 때, 그 시전자 액터에 수정 권한이 있으면(같은
// 플레이어가 두 캐릭터를 다 갖고 있거나, 지금 이 클라이언트가 GM인 경우)
// 바로 소모하고, 없으면(보통 경우 — 다른 플레이어의 캐릭터) 접속 중인
// GM에게 넘겨서 대신 소모해달라고 요청한다. 이미 그 캐릭터 자신의 판단으로
// "쓰겠다"고 고른 뒤라 별도 승인 대화상자 없이(원조/방해의 보너스 부여와
// 달리 임의의 수치를 정하는 것도 아니라서) 그대로 처리한다.

async function spendCasterHold(caster) {
  if (caster.isOwner) {
    const current = getHold(caster);
    if (current <= 0) return false;
    await setHold(caster, current - 1);
    return true;
  }

  return !!(await queryUser(activeGM(), "allyHoldSpend", { casterActorId: caster.id }, false));
}

// GM 쪽: 시전자의 예비를 하나 쓴다. 예비가 없으면 false.
async function receiveAllyHoldSpend({ casterActorId }) {
  const caster = game.actors.get(casterActorId);
  if (!caster) return false;
  const current = getHold(caster);
  if (current <= 0) return false;
  await setHold(caster, current - 1);
  return true;
}

// 받는 쪽: 피격 반응 창을 띄운다(기다리지 않고 바로 "받았다"고 답한다).
function receiveHitTriggerRelay(data) {
  const actor = game.actors.get(data.actorId);
  if (!actor) {
    console.warn(`${MODULE_ID} | hit-trigger: actor ${data.actorId} not found on this client`);
    return false;
  }
  handleIncomingDamage({
    actor,
    damage: data.damage,
    changes: data.changes,
    options: data.options,
    candidates: data.candidates,
    outnumberedCandidates: data.outnumberedCandidates
  });
  return true;
}

// 클레릭 신의 보우/신의 가호 전용: 아군을 지켜주는 시전자의 예비를 하나
// 소모해서 완전 무효화한다(applyHoldNegation과 같은 효과, 대상 액터만 다르다).
async function applyAllyHoldNegation(actor, row) {
  const caster = game.actors.get(row.casterId);
  if (!caster) return null;

  const spent = await spendCasterHold(caster);
  if (!spent) {
    ui.notifications.warn(game.i18n.format("DWAUTO.HitTrigger.AllyHoldFailed", { caster: caster.name }));
    return null;
  }

  announceActionApplied(
    actor,
    row.casterMoveName,
    game.i18n.format("DWAUTO.HitTrigger.AllyHoldApplied", { caster: caster.name })
  );
  return true;
}

// 레인저 Man's Best Friend 전용: 동반 동물이 대신 맞아줘서 완전 무효화한다.
// 대가/선택지가 없어서(druid.js의 applyShed처럼) 곧바로 적용한다.
async function applyAnimalCompanionNegation(actor, row) {
  await setFerocitySpent(actor, true);
  announceActionApplied(actor, row.name, game.i18n.localize("DWAUTO.HitTrigger.AnimalCompanionApplied"));
}

// 바바리안 Indestructible Hunger 전용: 완전 무효화하는 대신 "욕구를 채울
// 때까지 -1 ongoing"을 진다. 대가/선택지가 없어서 곧바로 적용한다 — 이미
// 지고 있으면 애초에 promptHitTrigger의 usable 필터에서 후보로도 안 뜬다
// (원문 그대로 "이미 있으면 이 선택지를 고를 수 없음").
async function applyOngoingPenaltyNegation(actor, row) {
  await setHungerPenaltyActive(actor, true);
  announceActionApplied(actor, row.name, game.i18n.localize("DWAUTO.HitTrigger.OngoingPenaltyApplied"));
}

// lib/roll-wrapper.js가 매 판정마다 호출한다. 페널티가 활성화되어 있으면
// -1, 아니면 0.
export function getOngoingPenaltyMalus(actor) {
  return isHungerPenaltyActive(actor) ? -1 : 0;
}

// 소각술사 불에는 불(Fighting Fire with Fire) 전용 선택 다이얼로그. "불타는
// 낙인 사용 횟수를 추가한다"는 지금 활성화된 불타는 낙인 무기가 있을 때만
// 보여준다(원문 "if active").
function promptFireAidChoice(row, amount, hasBurningBrand) {
  return new Promise((resolve) => {
    const buttons = {};
    if (hasBurningBrand) {
      buttons.addUses = {
        label: game.i18n.format("DWAUTO.HitTrigger.FireAidAddUses", { amount }),
        callback: () => resolve("addUses")
      };
    }
    buttons.forward = {
      label: game.i18n.format("DWAUTO.HitTrigger.FireAidForward", { amount }),
      callback: () => resolve("forward")
    };
    buttons.reduceDamage = {
      label: game.i18n.format("DWAUTO.HitTrigger.FireAidReduceDamage", { amount }),
      callback: () => resolve("reduceDamage")
    };

    new CompatDialog({
      title: row.name,
      content: `<p>${game.i18n.format("DWAUTO.HitTrigger.FireAidInstruction", { amount })}</p>`,
      buttons,
      close: () => resolve(null)
    }).render(true);
  });
}

// 소각술사 불에는 불 원문: "홀수 피해를 받으면(방어구 적용 후) 1d4를 굴려서,
// 그 결과만큼 (1) 활성화된 불타는 낙인의 사용 횟수에 더하거나 (2) 다음
// 불타는 낙인 판정에 forward로 받거나 (3) 받는 피해를 그만큼 줄인다 중
// 하나를 고른다." (1)/(2)는 피해 자체를 줄이지 않으므로 원래 피해를 그대로
// 적용하도록 null을 반환하고(호출부가 originalChanges를 그대로 적용한다),
// (3)만 applySpellDefense와 같은 방식으로 직접 재계산한 피해를 적용하고
// true를 반환한다. 선택을 취소하면(대화상자 닫기 포함) 굴린 1d4는 그냥
// 버려지고 원래 피해가 그대로 적용된다.
async function applyFireAid(actor, row, damage, originalChanges, originalOptions) {
  const roll = new Roll("1d4");
  await roll.evaluate();
  await roll.toMessage({ speaker: ChatMessage.getSpeaker({ actor }), flavor: row.name });
  const amount = roll.total;

  const burningBrandWeapon = findBurningBrandWeapon(actor);
  const choice = await promptFireAidChoice(row, amount, Boolean(burningBrandWeapon));
  if (!choice) return null;

  if (choice === "addUses") {
    await addBurningBrandUses(burningBrandWeapon, amount);
    announceActionApplied(
      actor,
      row.name,
      game.i18n.format("DWAUTO.HitTrigger.FireAidAddUsesApplied", { amount, weapon: burningBrandWeapon.name })
    );
    return null;
  }

  if (choice === "forward") {
    const burningBrandNames = new Set(splitCommaList(SETTINGS.BURNING_BRAND_MOVE_NAMES));
    try {
      const nameMap = await getMoveNameMap();
      const translated = nameMap.get("Burning Brand");
      if (translated) burningBrandNames.add(translated);
    } catch (err) {
      // 번역 데이터를 못 읽으면 설정값만으로 제한한다.
    }
    const restrictToMoveNames = burningBrandNames.size > 0 ? [...burningBrandNames] : null;
    await setPendingRollBonus(actor, amount, row.name, restrictToMoveNames);
    announceActionApplied(actor, row.name, game.i18n.format("DWAUTO.HitTrigger.FireAidForwardApplied", { amount }));
    return null;
  }

  const reducedDamage = Math.max(0, damage - amount);
  const adjustedChanges = buildHpChange(originalChanges, actor, reducedDamage);
  await actor.update(adjustedChanges, { ...originalOptions, [SKIP_FLAG]: true });
  announceActionApplied(
    actor,
    row.name,
    game.i18n.format("DWAUTO.HitTrigger.FireAidReduceDamageApplied", { amount, original: damage, damage: reducedDamage })
  );
  return true;
}

// 클레릭 속죄(Penitent)/회개(Martyr, 속죄 대체) 전용: 다른 선택지들과 반대로
// 피해를 줄이는 게 아니라, 고통을 받아들여 1d4 피해를 추가로 받는 대신
// 이득을 얻는다. 그래서 취소/실패 개념이 없다 — 고르는 순간 무조건 적용된다.
async function applyEmbracePain(actor, row, damage, originalChanges, originalOptions) {
  const roll = new Roll("1d4");
  await roll.evaluate();
  await roll.toMessage({ speaker: ChatMessage.getSpeaker({ actor }), flavor: row.name });
  const extra = roll.total;
  const total = damage + extra;

  const adjustedChanges = buildHpChange(originalChanges, actor, total);
  await actor.update(adjustedChanges, { ...originalOptions, [SKIP_FLAG]: true });

  const castSpellNames = splitCommaList(SETTINGS.CAST_SPELL_MOVE_NAMES);
  await setPendingRollBonus(actor, 1, row.name, castSpellNames.length > 0 ? castSpellNames : null);

  announceActionApplied(actor, row.name, game.i18n.format("DWAUTO.HitTrigger.EmbracePainApplied", { extra, total }));

  if (row.addLevelToSpellEffect) {
    const level = Number(actor.system.attributes?.level?.value) || 1;
    await setPendingSpellEffectBonus(actor, level, row.name);
    announceActionApplied(actor, row.name, game.i18n.format("DWAUTO.HitTrigger.EmbracePainSpellLevelBonus", { level }));
  }
}

// Armor Mastery류는 "방어구의 장갑을 1 깎아서" 무효화하는 무브라, 깎을
// 장갑이 없으면 쓸 수 없다. 장착한 방어구가 있으면 그중 장갑 태그가 남은 것이
// 하나라도 있어야 하고(전부 파괴됐으면 불가), 장착한 방어구 아이템이 아예
// 없는 캐릭터는 장갑 수치 자체가 1 이상일 때만 쓸 수 있다.
function canSacrificeArmor(actor) {
  if (getSacrificableArmorItems(actor).length > 0) return true;
  if (getEquippedArmorItems(actor).length > 0) return false;
  return (Number(actor.system.attributes?.ac?.value) || 0) > 0;
}

// preUpdateActor가 이미 원래 HP 갱신을 막아둔 뒤 호출된다. 플레이어가 결국
// 무효화를 포기하면(선택 취소, 대화상자 닫기 포함) 원래 변경사항을 그대로
// 다시 적용해서 피해를 정상적으로 받게 한다.
async function promptHitTrigger(actor, candidates, damage, originalChanges, originalOptions) {
  const usable = candidates.filter((row) => {
    if (row.effect === "debility") return !hasAllDebilities(actor);
    if (row.effect === "spellDefense") return getActiveOngoingSpells(actor).length > 0;
    if (row.effect === "hold") return getHold(actor) > 0;
    if (row.effect === "allyHold") return getHold(game.actors.get(row.casterId)) > 0;
    if (row.effect === "animalCompanion") return !isFerocitySpent(actor);
    if (row.effect === "ongoingPenalty") return !isHungerPenaltyActive(actor);
    if (row.effect === "fireAid") return damage % 2 !== 0;
    if (row.effect === "armor") return canSacrificeArmor(actor);
    return true;
  });
  if (usable.length === 0) {
    await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
    return;
  }

  let resolved = false;
  const reapplyOriginal = async () => {
    if (resolved) return;
    resolved = true;
    await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
  };

  const optionsHtml = usable.map((row, index) => `<option value="${index}">${row.name}</option>`).join("");

  new CompatDialog({
    title: game.i18n.localize("DWAUTO.HitTrigger.PromptTitle"),
    content: `
      <form>
        <p>${game.i18n.format("DWAUTO.HitTrigger.PromptContent", { name: actor.name, damage })}</p>
        <div class="form-group">
          <select name="choice">
            <option value="-1">${game.i18n.localize("DWAUTO.HitTrigger.TakeDamage")}</option>
            ${optionsHtml}
          </select>
        </div>
      </form>
    `,
    buttons: {
      ok: {
        label: game.i18n.localize("DWAUTO.Confirm"),
        callback: async (html) => {
          // 확인 버튼을 빠르게 두 번 누르면 같은 무효화가 두 번 처리되어 대화상자가
          // 겹쳐 뜨고 피해가 이중으로 계산될 수 있다 — 이미 처리 중이면 무시한다.
          if (resolved) return;
          resolved = true;
          const idx = Number(html.find('[name="choice"]').val());
          if (idx < 0) {
            await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
            return;
          }

          const row = usable[idx];
          if (row.effect === "debility") {
            const accepted = await promptDebilityChoice(actor, row);
            if (!accepted) await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
          } else if (row.effect === "shed") {
            await applyShed(actor, damage);
          } else if (row.effect === "spellDefense") {
            const applied = await applySpellDefense(actor, row, damage, originalChanges, originalOptions);
            if (applied === null) await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
          } else if (row.effect === "hold") {
            const applied = await applyHoldNegation(actor, row);
            if (applied === null) await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
          } else if (row.effect === "allyHold") {
            const applied = await applyAllyHoldNegation(actor, row);
            if (applied === null) await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
          } else if (row.effect === "animalCompanion") {
            await applyAnimalCompanionNegation(actor, row);
          } else if (row.effect === "ongoingPenalty") {
            await applyOngoingPenaltyNegation(actor, row);
          } else if (row.effect === "fireAid") {
            const applied = await applyFireAid(actor, row, damage, originalChanges, originalOptions);
            if (applied === null) await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
          } else if (row.effect === "embracePain") {
            await applyEmbracePain(actor, row, damage, originalChanges, originalOptions);
          } else {
            const applied = await applyArmorNegation(actor, row, damage);
            if (applied === null) await actor.update(originalChanges, { ...originalOptions, [SKIP_FLAG]: true });
          }
        }
      },
      cancel: {
        label: game.i18n.localize("DWAUTO.Cancel"),
        callback: reapplyOriginal
      }
    },
    default: "cancel",
    close: reapplyOriginal
  }).render(true);
}

function buildHpChange(originalChanges, actor, finalDamage) {
  const oldHp = Number(actor.system.attributes?.hp?.value ?? 0);
  const flat = foundry.utils.flattenObject(originalChanges);
  flat["system.attributes.hp.value"] = Math.max(0, oldHp - finalDamage);
  return flat;
}

// 던전월드 시스템의 피해 적용 버튼(전체/절반/두배)은 실제로
// actor.applyDamage()를 거치는데, 거기서 "이번에 장갑이 얼마를 깎아줬는지"
// (options.dw.armor.reduced/piercing/value)를 update()의 옵션에 실어서
// 넘겨준다. 그 덕분에 여기서 "장갑 적용 전 원래 피해량"을 역산할 수 있고
// (damage + reduced), 열세 여부가 바뀌어 장갑이 바뀌면 그 새 장갑 기준으로
// 이번 피해를 다시 계산해서 실제로 "바뀐 장갑으로 피해 적용"이 되게 한다.
// options.dw.armor가 없으면(예: 시트에서 HP를 직접 고친 경우처럼 시스템의
// 피해 적용 버튼을 거치지 않은 갱신) 역산할 근거가 없으므로 원래 피해량을
// 그대로 쓴다.
function recalculateDamageForNewArmor(damage, options, newArmor) {
  const armorInfo = options?.dw?.armor;
  if (!armorInfo) return null;

  const rawAmount = damage + (Number(armorInfo.reduced) || 0);
  const piercing = Number(armorInfo.piercing) || 0;
  // A hireling bodyguard's block (features/hirelings.js) counts as extra armor for this hit only.
  const effectiveArmor = newArmor + (Number(options?.dwautoBodyguardBonus) || 0);
  const newReduced = Math.max(effectiveArmor - piercing, 0);
  return Math.max(rawAmount - newReduced, 0);
}

// preUpdateActor(로컬이든 소켓으로 넘겨받았든)가 이미 원래 HP 갱신을 막아둔
// 뒤 호출된다. 조건부 장갑 보너스 무브(오기/투지, 나무껍질류 등)들 중
// "피격 때마다 묻기"가 켜진 것들을 무브별로 하나씩 순서대로 Y/N 확인한다.
// (한 액터가 이런 무브를 여러 개 가져도 서로 독립적으로 물어본다.) 답에 따라
// 상태가 실제로 바뀌면 그 무브의 토글과 장갑을 갱신하고, 매번 최신 장갑
// 기준으로 이번 피해량 자체를 다시 계산한다(recalculateDamageForNewArmor는
// 항상 원래 피해량+역산한 원본값을 기준으로 다시 계산하므로 여러 번 불러도
// 누적 오차 없이 항상 정확하다). 그 다음 무효화 무브(Armor Mastery/Bloody
// Aegis류)가 있으면 원래 promptHitTrigger로 이어간다. 없으면 (재계산된)
// 피해량 그대로 HP 갱신을 다시 적용한다.
async function handleIncomingDamage({ actor, damage, changes, options, candidates, outnumberedCandidates }) {
  let finalDamage = damage;

  for (const candidate of outnumberedCandidates ?? []) {
    const nowActive = await confirmDialog({
      title: candidate.moveName,
      content: `<p>${game.i18n.format("DWAUTO.Underdog.AskPrompt", { name: candidate.moveName })}</p>`,
      defaultYes: isConditionActive(actor, candidate.moveId)
    });
    const { changed, newArmor } = await applyOutnumberedAnswer(actor, candidate.moveId, candidate.moveName, nowActive);

    if (changed) {
      const recalculated = recalculateDamageForNewArmor(damage, options, newArmor);
      if (recalculated !== null) {
        finalDamage = recalculated;
        announceActionApplied(
          actor,
          candidate.moveName,
          game.i18n.format("DWAUTO.Underdog.DamageRecalculated", { damage: finalDamage })
        );
      }
    }
  }

  const adjustedChanges = buildHpChange(changes, actor, finalDamage);

  if (candidates.length === 0) {
    await actor.update(adjustedChanges, { ...options, [SKIP_FLAG]: true });
    return;
  }

  await promptHitTrigger(actor, candidates, finalDamage, adjustedChanges, options);
}

function onPreUpdateActor(actor, changes, options, userId) {
  if (options[SKIP_FLAG]) return true;
  if (game.system.id !== "dungeonworld") return true;
  if (!game.settings.get(MODULE_ID, SETTINGS.ENABLE_HIT_TRIGGER_ASSISTANT)) return true;
  if (actor.type !== "character") return true;
  // preUpdate 훅은 그 갱신을 시작한 클라이언트에서만 실행되므로, 이 체크는
  // 방어적인 목적일 뿐이다(다른 클라이언트에서 이 훅이 불릴 일은 없다).
  if (userId !== game.user.id) return true;

  const flat = foundry.utils.flattenObject(changes);
  const newHp = flat["system.attributes.hp.value"];
  if (newHp === undefined || newHp === null) return true;

  const oldHp = Number(actor.system.attributes?.hp?.value ?? 0);
  const damage = oldHp - Number(newHp);
  if (damage <= 0) return true;

  // 바드 결투사의 호신술(Duelist's Parry)의 "다음 피격까지 장갑 +1"은
  // 무효화/경감 후보가 아니라 그냥 "맞았으니 꺼진다"는 부수 효과라, 아래
  // 후보 목록/소켓 릴레이/재캡슐화 분기와 완전히 무관하게 여기서 바로
  // (기다리지 않고) 처리한다. 이번 피해 자체는 이미 시스템이 계산을
  // 끝낸 뒤라 영향이 없다 — 그저 다음 피격부터 보너스가 빠지도록 끄는
  // 것뿐이다(features/duelist-parry.js 참고).
  deactivateDuelistParryOnHit(actor);

  // 팔라딘 끝없는 전진(Ever Onward)의 "다음 피격까지 장갑 +2" 예약도 같은
  // 이유로 여기서 바로 처리한다(features/ever-onward.js 참고) — 이번
  // 피해는 이미 시스템이 계산을 끝낸 뒤라 영향이 없다.
  applyEverOnwardArmorRemovalOnHit(actor);

  const candidates = getHitTriggerCandidates(actor);
  const outnumberedCandidates = getOutnumberedAskCandidate(actor);
  // Hireling bodyguards (features/hirelings.js): the GM is asked first, then the rest goes on.
  const hasBodyguards = !!options?.dw?.armor && getBodyguardCandidates().length > 0;
  if (candidates.length === 0 && outnumberedCandidates.length === 0 && !hasBodyguards) return true;

  if (hasBodyguards) {
    resolveBodyguard(actor, damage, options, recalculateDamageForNewArmor)
      .then(({ damage: guardedDamage, options: guardedOptions }) => {
        const guardedChanges = buildHpChange(changes, actor, guardedDamage);
        if (candidates.length === 0 && outnumberedCandidates.length === 0) {
          return actor.update(guardedChanges, { ...guardedOptions, [SKIP_FLAG]: true });
        }
        return relayHitTrigger(actor, guardedDamage, guardedChanges, guardedOptions, candidates, outnumberedCandidates);
      })
      .catch((err) => {
        console.error(`${MODULE_ID} | hirelings: bodyguard step failed, applying original damage`, err);
        actor.update(changes, { ...options, [SKIP_FLAG]: true });
      });
    return false;
  }

  relayHitTrigger(actor, damage, changes, options, candidates, outnumberedCandidates);
  return false;
}

function relayHitTrigger(actor, damage, changes, options, candidates, outnumberedCandidates) {

  // 여기서 갱신을 막고(false 반환), 대화상자 결과에 따라 원래 변경사항을 다시
  // 적용하거나 대체 효과를 적용한다. preUpdate 훅은 반환값을 동기적으로만
  // 확인하므로(비동기 함수는 항상 Promise를 반환해 false로 인식되지 않는다)
  // 이 함수 자체는 async로 선언하지 않고, 아래 호출은 기다리지 않는다.
  //
  // 무효화/경감 여부는 피해를 "주는" 사람(지금 이 갱신을 시작한 클라이언트,
  // 보통 GM)이 아니라 피해를 "받는" 캐릭터의 소유 플레이어가 결정해야
  // 하므로, 그 플레이어가 따로 접속해 있다면 소켓으로 넘긴다.
  const decidingUser = findDecidingUser(actor);
  if (decidingUser && decidingUser.id !== game.user.id) {
    // 그 플레이어에게 넘기고, 넘기지 못하면(그 사이 나갔다 등) 여기서 묻는다
    queryUser(decidingUser, "hitTriggerRelay", { actorId: actor.id, candidates, outnumberedCandidates, damage, changes, options }, false).then(
      (delivered) => {
        if (!delivered) handleIncomingDamage({ actor, damage, changes, options, candidates, outnumberedCandidates });
      }
    );
  } else {
    console.log(`${MODULE_ID} | hit-trigger: no other connected owner found for ${actor.name}, prompting locally`);
    handleIncomingDamage({ actor, damage, changes, options, candidates, outnumberedCandidates });
  }
}

// 약화를 새로 얻으면(피의 보루로 얻은 경우 포함, 원인 불문) Indomitable을
// 가진 캐릭터는 +1 forward를 받는다. updateActor는 모든 클라이언트에서
// 실행되므로, 실제로 그 갱신을 수행한 클라이언트에서만 반응하도록 userId를
// 확인한다(그렇지 않으면 접속자 수만큼 중복 적용된다). 시스템 native
// forward 필드 대신 lib/roll-bonus-state.js의 대기 보정치에 얹는다 —
// features/self-forward.js가 이 값을 그대로 읽어서 Indomitable 옆에
// 적용중/적용안됨 배지를 보여주고 수동 토글도 제공한다(data/
// self-forward-moves.js 참고).
function onUpdateActor(actor, changes, options, userId) {
  if (options[SKIP_FLAG]) return;
  if (game.system.id !== "dungeonworld") return;
  if (!game.settings.get(MODULE_ID, SETTINGS.ENABLE_HIT_TRIGGER_ASSISTANT)) return;
  if (actor.type !== "character") return;
  if (userId !== game.user.id) return;

  const flat = foundry.utils.flattenObject(changes);
  const gainedDebility = Object.entries(flat).some(
    ([key, value]) => key.startsWith("system.abilities.") && key.endsWith(".debility") && value === true
  );
  if (!gainedDebility) return;

  const indomitableNames = splitCommaList(SETTINGS.INDOMITABLE_MOVE_NAMES);
  const hasIndomitable = actor.items.some((i) => i.type === "move" && ((indomitableNames.includes(i.name) || indomitableNames.includes(i.flags?.babele?.originalName)) && !isMoveItemDisabled(i)));
  if (!hasIndomitable) return;

  const moveName = actor.items.find((i) => i.type === "move" && ((indomitableNames.includes(i.name) || indomitableNames.includes(i.flags?.babele?.originalName)) && !isMoveItemDisabled(i))).name;
  setPendingRollBonus(actor, 1, moveName, null).then(() => {
    announceActionApplied(actor, moveName, game.i18n.localize("DWAUTO.HitTrigger.IndomitableApplied"));
  });
}

// v0.35.x에 위저드 Spell Defense를 새로 찾아 DEFAULT_HIT_TRIGGER_MOVES에
// 추가했다. 이 표는 처음부터(Armor Mastery 3개 행) 지금까지 추가 마이그레이션이
// 없었으므로, 이미 저장된 표에 없는 이름만 골라 한 번 추가해준다 —
// features/underdog.js의 migrateAddSurveyedDefaults와 같은 패턴.
async function migrateAddSurveyedDefaults() {
  if (!game.user.isGM) return;

  const rows = game.settings.get(MODULE_ID, SETTINGS.HIT_TRIGGER_MOVES);
  const existingNames = new Set(rows.map((r) => r.name));

  let nameMap = null;
  try {
    nameMap = await getMoveNameMap();
  } catch (err) {
    // 번역 데이터를 못 읽어도 최소한 영문 이름으로는 추가한다.
  }
  if (shouldDeferForMissingTranslations(nameMap, "hit-trigger")) return;

  const toAdd = [];
  for (const row of DEFAULT_HIT_TRIGGER_MOVES) {
    if (existingNames.has(row.name)) continue;

    const translatedName = nameMap?.get(row.name);
    if (translatedName && existingNames.has(translatedName)) continue;

    toAdd.push(translatedName ? { ...row, name: translatedName } : row);
  }

  if (toAdd.length === 0) return;

  await game.settings.set(MODULE_ID, SETTINGS.HIT_TRIGGER_MOVES, [...rows, ...toAdd]);
  console.log(
    `${MODULE_ID} | hit-trigger: added ${toAdd.length} newly-surveyed default(s) to Hit-Trigger Moves`,
    toAdd.map((r) => r.name)
  );
}

// Man's Best Friend의 기본값이 작은따옴표(')로 잘못 들어가 있었다(공식
// 컴펜디엄 원문은 어퍼스트로피(’)). translateOne은 정확히 일치하는 이름만
// 번역하므로, 이 오타 때문에 일괄 번역을 몇 번을 돌려도 이 행만 계속 영문
// 그대로 남아 있었다 — Duelist's Parry/Kill 'Em All 등에서 이미 겪은 것과
// 같은 부류의 실수다. data/hit-trigger-moves.js는 이제 고쳐졌지만, 이미
// migrateAddSurveyedDefaults로 저장돼버린 GM의 표에는 옛 오타가 그대로
// 남아있으므로, 그 이름을 찾아 고쳐 쓰고 번역까지 한 번에 적용한다.
const MANS_BEST_FRIEND_TYPO = "Man's Best Friend";

async function migrateFixMansBestFriendApostrophe() {
  if (!game.user.isGM) return;

  const rows = game.settings.get(MODULE_ID, SETTINGS.HIT_TRIGGER_MOVES);
  const index = rows.findIndex((r) => r.name === MANS_BEST_FRIEND_TYPO);
  if (index === -1) return;

  let correctedName = DEFAULT_HIT_TRIGGER_MOVES.find((r) => r.effect === "animalCompanion")?.name ?? MANS_BEST_FRIEND_TYPO;
  try {
    const nameMap = await getMoveNameMap();
    correctedName = nameMap.get(correctedName) ?? correctedName;
  } catch (err) {
    // 번역 데이터를 못 읽어도 최소한 올바른 어퍼스트로피의 영문 이름으로는 고친다.
  }

  const next = [...rows];
  next[index] = { ...next[index], name: correctedName };
  await game.settings.set(MODULE_ID, SETTINGS.HIT_TRIGGER_MOVES, next);
  console.log(`${MODULE_ID} | hit-trigger: fixed Man's Best Friend apostrophe typo -> "${correctedName}"`);
}

// 레인저 Man's Best Friend 옆에 사나움 상태를, 바바리안 Indestructible
// Hunger 옆에 페널티 상태를 배지로 보여준다. 둘 다 "언제 원래대로 돌아오는지"
// (몇 시간 휴식 / 욕구를 채움)를 채팅 트리거로 자동 감지할 수 없어서,
// 클릭하면 상태를 그대로 뒤집는다(GM/플레이어 누구나 조작 가능 — hold처럼
// GM 전용으로 제한하지 않는다).
function onRenderActorSheet(app, html) {
  if (game.system.id !== "dungeonworld") return;
  if (!game.settings.get(MODULE_ID, SETTINGS.ENABLE_HIT_TRIGGER_ASSISTANT)) return;

  const actor = app.actor;
  if (actor.type !== "character") return;

  const table = game.settings.get(MODULE_ID, SETTINGS.HIT_TRIGGER_MOVES);
  for (const row of table) {
    if (row.effect !== "animalCompanion" && row.effect !== "ongoingPenalty") continue;

    const moveItem = actor.items.find((i) => i.type === "move" && ((i.name === row.name || i.flags?.babele?.originalName === row.name) && !isMoveItemDisabled(i)));
    if (!moveItem) continue;

    const $item = html.find(`.item[data-item-id="${moveItem.id}"]`);
    if (!$item.length) continue;

    const $tags = getOrCreateTagsContainer($item);

    if (row.effect === "animalCompanion") {
      if ($tags.find(".dwauto-animal-companion-badge").length) continue;

      const spent = isFerocitySpent(actor);
      const $badge = $(
        `<a class="tag dwauto-animal-companion-badge${spent ? " dwauto-animal-companion-on" : ""}" title="${game.i18n.localize("DWAUTO.HitTrigger.AnimalCompanionToggleTitle")}">${game.i18n.localize(spent ? "DWAUTO.HitTrigger.AnimalCompanionSpent" : "DWAUTO.HitTrigger.AnimalCompanionReady")}</a>`
      );
      $tags.append($badge);

      $badge.on("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        await setFerocitySpent(actor, !spent);
      });
    } else {
      if ($tags.find(".dwauto-hunger-penalty-badge").length) continue;

      const active = isHungerPenaltyActive(actor);
      const $badge = $(
        `<a class="tag dwauto-hunger-penalty-badge${active ? " dwauto-hunger-penalty-on" : ""}" title="${game.i18n.localize("DWAUTO.HitTrigger.HungerPenaltyToggleTitle")}">${game.i18n.localize(active ? "DWAUTO.HitTrigger.HungerPenaltyActive" : "DWAUTO.HitTrigger.HungerPenaltyReady")}</a>`
      );
      $tags.append($badge);

      $badge.on("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        await setHungerPenaltyActive(actor, !active);
      });
    }
  }
}

export function registerHitTriggerAssistant() {
  Hooks.on("preUpdateActor", onPreUpdateActor);
  Hooks.on("updateActor", onUpdateActor);
  Hooks.on("renderActorSheet", onRenderActorSheet);
  registerQuery("allyHoldSpend", receiveAllyHoldSpend);
  registerQuery("hitTriggerRelay", receiveHitTriggerRelay);
  Hooks.once("ready", () => {
    migrateFixMansBestFriendApostrophe().then(() => migrateAddSurveyedDefaults());
  });
}
