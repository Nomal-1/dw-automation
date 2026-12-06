import { MODULE_ID } from "../constants.js";

// "유대(Bond)" 판정(원조/방해)에 보정치를 자동으로 더한다.
//
// 던전월드 시스템은 유대 판정에서 아이템의 rollMod를 읽지 않는다(1.10.0 rolls.js에서도 확인).
// 플레이어가 유대 입력창에 넣은 값과 dataset.value만 공식에 더한다:
//   formula = `${dice}+${form.bond.value}` (+ dataset.value가 있으면 `+${dataset.value}`)
// 그래서 예전에는 레인저 명령(Command)의 "방해할 때 동물의 본능을 더한다"를 자동으로 못 하고,
// GM에게 "플레이어에게 더해서 입력하라고 알려 달라"는 창만 띄웠다.
//
// 이 장치를 쓰는 곳: lib/roll-wrapper.js(판정 직전에 모은 보정치 합계 — 다음 판정 +1/-2, 지속 주문,
// 죽음의 예감, 구인 -1, 주도권 +1 등)와 features/aid-or-interfere.js(명령의 동물 본능).
//
// 시스템의 판정 실행 함수(DwRolls.rollMoveExecute, static)를 감싸서, 유대 판정이고 이 액터에게
// 걸어 둔 보너스가 있으면 dataset.value에 더해 넘긴다. 시스템이 원래 쓰는 칸이라 엔터로 굴려도
// 버튼으로 굴려도 똑같이 공식에 들어간다(예: 2d6+2+1). 보너스는 한 번 쓰면 사라진다.

const pending = new Map(); // actorId -> { amount, at }
const EXPIRE_MS = 5 * 60 * 1000;

/** 이 액터의 다음 유대 판정 한 번에 amount를 더한다(여러 자동화가 더하면 합쳐진다). */
export function setPendingBondBonus(actor, amount) {
  if (!actor || !amount) return;
  const prev = pending.get(actor.id);
  const base = prev && Date.now() - prev.at <= EXPIRE_MS ? prev.amount : 0;
  pending.set(actor.id, { amount: base + (Number(amount) || 0), at: Date.now() });
}

export function clearPendingBondBonus(actor) {
  if (actor) pending.delete(actor.id);
}

function takePending(actor) {
  const entry = actor ? pending.get(actor.id) : null;
  if (!entry) return 0;
  pending.delete(actor.id);
  return Date.now() - entry.at <= EXPIRE_MS ? entry.amount : 0;
}

// 시스템은 판정 때 item.system.tags(없으면 actor.system.tags)를 JSON.parse한다. 태그가 "무리, 큼" 같은
// 쉼표 문자열로 저장돼 있으면 거기서 예외가 나서 굴림 자체가 안 된다(2026-12-06 DW02 세션 1: 손으로·도구로
// 만든 몬스터의 피해 굴림이 눌러도 안 굴러감 — 시트를 한 번 닫으면 태그 위젯이 JSON으로 다시 저장해 풀렸다).
// 굴리기 직전에 메모리 속 값만 [{value}] JSON으로 바꿔 준다(저장은 하지 않는다).
function jsonTagsOrNull(tags) {
  if (typeof tags !== "string" || !tags.trim()) return null;
  try {
    JSON.parse(tags);
    return null;
  } catch (err) {
    const list = tags.split(",").map((t) => t.trim()).filter(Boolean);
    return JSON.stringify(list.map((value) => ({ value })));
  }
}

function repairTagsInMemory(doc) {
  const sys = doc?.system;
  if (!sys) return;
  const fixed = jsonTagsOrNull(sys.tags);
  if (fixed === null) return;
  try {
    sys.tags = fixed;
    console.warn(`${MODULE_ID} | "${doc.name}" tags were not JSON; repaired in memory for this roll. Re-save the sheet to fix the data.`);
  } catch (err) {
    // 읽기 전용이면 그대로 둔다(시스템 오류가 그대로 난다)
  }
}

/** ready에서 한 번 부른다. 던전월드 시스템의 판정 클래스를 불러와 감싼다. */
export async function registerBondRollBonus() {
  if (game.system.id !== "dungeonworld") return;
  let DwRolls;
  try {
    ({ DwRolls } = await import("/systems/dungeonworld/module/rolls.js"));
  } catch (err) {
    console.warn(`${MODULE_ID} | bond roll bonus: could not load the system's rolls.js`, err);
    return;
  }
  if (typeof DwRolls?.rollMoveExecute !== "function" || DwRolls.rollMoveExecute.__dwautoBondBonus) return;

  const original = DwRolls.rollMoveExecute;
  const wrapped = async function (roll, dataset, templateData, form = null) {
    repairTagsInMemory(this.item);
    repairTagsInMemory(this.actor);
    if (String(roll ?? "").toLowerCase() === "bond") {
      const amount = takePending(this.actor);
      if (amount) dataset = { ...(dataset ?? {}), value: (Number(dataset?.value) || 0) + amount };
    }
    return original.call(this, roll, dataset, templateData, form);
  };
  wrapped.__dwautoBondBonus = true;
  DwRolls.rollMoveExecute = wrapped;
}
