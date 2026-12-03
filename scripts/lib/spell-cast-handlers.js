// "주문 시전"(Cast a Spell)에서 주문을 판정 *전에* 고르게 하는 흐름의 상태와,
// 다른 모듈(예: Nomal's DW 홈브루 자동화)이 그 흐름에 끼어들 수 있는 연결 지점.
//
// 흐름: 주문 시전 클릭 → (lib/roll-wrapper.js) 주문 고르기 → 등록된 핸들러의
// preRoll 보정치를 더해 판정 → (features/spellcasting.js) 결과 카드가 뜨면
// 미리 고른 주문으로 지속·치유·피해·부분성공 처리를 이어간다.
//
// 핸들러는 공개 API registerSpellCastHandler로 등록한다. 모든 메서드는 선택이다.
//   filterSpells({ actor, moveItem, spells }) → 고를 수 있는 주문 배열(또는 undefined)
//   preRoll({ actor, moveItem, spell })       → 이번 판정에 더할 숫자(음수 가능, await됨)
//   resolved({ actor, moveItem, spell, result, isExtreme })
//       → 결과 카드가 뜬 뒤, 피해·치유 처리 *전에* await된다(실패 포함).
const handlers = [];

export function registerSpellCastHandler(handler) {
  if (!handler || typeof handler !== "object") return () => {};
  handlers.push(handler);
  return () => {
    const i = handlers.indexOf(handler);
    if (i >= 0) handlers.splice(i, 1);
  };
}

async function safeCall(fn, payload, fallback) {
  try {
    return await fn(payload);
  } catch (err) {
    console.error("dw-automation | spell cast handler failed", err);
    return fallback;
  }
}

export async function filterCastableSpells(actor, moveItem, spells) {
  let list = spells;
  for (const h of handlers) {
    if (typeof h.filterSpells !== "function") continue;
    const next = await safeCall(h.filterSpells, { actor, moveItem, spells: list }, undefined);
    if (Array.isArray(next)) list = next;
  }
  return list;
}

export async function collectPreRollBonus(actor, moveItem, spell) {
  let total = 0;
  for (const h of handlers) {
    if (typeof h.preRoll !== "function") continue;
    total += Number(await safeCall(h.preRoll, { actor, moveItem, spell }, 0)) || 0;
  }
  return total;
}

export async function runResolvedHandlers(payload) {
  for (const h of handlers) {
    if (typeof h.resolved !== "function") continue;
    await safeCall(h.resolved, payload, undefined);
  }
}

// 판정 직전에 고른 주문을 결과 카드가 뜰 때까지 기억한다. 굴림과 결과 카드
// 처리는 같은 클라이언트(굴린 사람)에서 일어나므로 메모리로 충분하다.
const pendingCasts = new Map(); // actorId → { spellId, time }
const PENDING_TTL_MS = 5 * 60 * 1000;

export function rememberCastSpell(actor, spell) {
  pendingCasts.set(actor.id, { spellId: spell.id, time: Date.now() });
}

export function forgetCastSpell(actor) {
  pendingCasts.delete(actor.id);
}

export function takeCastSpell(actor) {
  const pending = pendingCasts.get(actor.id);
  pendingCasts.delete(actor.id);
  if (!pending || Date.now() - pending.time > PENDING_TTL_MS) return null;
  return actor.items.get(pending.spellId) ?? null;
}
