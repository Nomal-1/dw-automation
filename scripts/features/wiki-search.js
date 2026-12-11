import { MODULE_ID } from "../constants.js";

// 위키 검색: 일지(JournalEntry)를 이름·다른 이름·본문으로 한 번에 찾는 창(apps/wiki-search-app.js)을
// 여는 버튼과 단축키, 채팅 명령 "/위키 검색어"를 맡는다. 플레이어도 쓸 수 있으며, 결과에는 그 사람이 볼 수 있는 페이지만 나온다.
//
// "다른 이름"은 일지의 flags.world.aliases(문자열 배열 또는 쉼표로 구분한 문자열)에서 읽는다.
// 노션 위키를 FVTT로 옮기는 스크립트(dw-workspace tools/wiki-to-fvtt)가 이 값을 채운다.

export const WIKI_SEARCH_SETTINGS = {
  ENABLED: "enableWikiSearch"
};

function isEnabled() {
  try {
    return game.settings.get(MODULE_ID, WIKI_SEARCH_SETTINGS.ENABLED);
  } catch (err) {
    return false;
  }
}

export async function openWikiSearch(query = "") {
  const { WikiSearchApp } = await import("../apps/wiki-search-app.js");
  return WikiSearchApp.open(query);
}

function onRenderJournalDirectory(app, html) {
  if (!isEnabled()) return;
  const root = html instanceof HTMLElement ? html : html?.[0];
  if (!root || root.querySelector(".dwauto-wiki-search-open")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dwauto-wiki-search-open";
  button.innerHTML = `<i class="fas fa-magnifying-glass"></i> ${game.i18n.localize("DWAUTO.WikiSearch.Open")}`;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    openWikiSearch();
  });
  const header = root.querySelector(".directory-header") ?? root.querySelector("header") ?? root;
  header.prepend(button);
}

/** init에서 부른다. */
export function registerWikiSearchSettings() {
  game.settings.register(MODULE_ID, WIKI_SEARCH_SETTINGS.ENABLED, {
    name: "DWAUTO.WikiSearch.EnableName",
    hint: "DWAUTO.WikiSearch.EnableHint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    requiresReload: true
  });
  game.keybindings.register(MODULE_ID, "openWikiSearch", {
    name: "DWAUTO.WikiSearch.KeybindName",
    hint: "DWAUTO.WikiSearch.KeybindHint",
    editable: [{ key: "KeyK", modifiers: ["Alt"] }],
    restricted: false,
    onDown: () => {
      if (!isEnabled()) return false;
      openWikiSearch();
      return true;
    }
  });
}

// 채팅 명령: "/위키 검색어" (또는 /wiki, !위키). 결과는 이 사람의 채팅창에만 잠깐 보이고
// 서버에 저장되지 않는다(다른 사람·GM에게도 안 보임). 검색어 없이 치면 검색 창을 연다.
const CHAT_COMMAND = /^[/!](위키|wiki)(?:\s+(.*))?$/i;
const CHAT_LIMIT = 5;

function onChatMessage(chatLog, message) {
  if (!isEnabled()) return;
  const match = String(message ?? "").trim().match(CHAT_COMMAND);
  if (!match) return;
  const query = (match[2] ?? "").trim();
  if (!query) openWikiSearch();
  else postSearchResults(query);
  return false;
}

async function postSearchResults(query) {
  const { searchWiki } = await import("../apps/wiki-search-app.js");
  const results = searchWiki(query);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const clean = (v) => String(v ?? "").replace(/[[\]{}]/g, "");
  let body;
  if (!results.length) body = `<p>${esc(game.i18n.localize("DWAUTO.WikiSearch.NoResults"))}</p>`;
  else {
    body = "<ul class=\"dwauto-ws-chat\">" + results.slice(0, CHAT_LIMIT).map((r) => {
      const label = r.page && r.where !== "name" && r.where !== "alias" ? `${clean(r.entry.name)} › ${clean(r.page.name)}` : clean(r.entry.name);
      const target = r.page?.uuid ?? r.entry.uuid;
      const snippet = r.snippet ? `<br><small>${esc(r.snippet)}</small>` : "";
      return `<li>@UUID[${target}]{${label}}${snippet}</li>`;
    }).join("") + "</ul>";
    if (results.length > CHAT_LIMIT) body += `<p><small>${esc(game.i18n.format("DWAUTO.WikiSearch.ChatMore", { count: results.length - CHAT_LIMIT }))}</small></p>`;
  }
  const content = `<p><strong>🔍 ${esc(query)}</strong></p>${body}`;
  const message = new ChatMessage.implementation({
    content,
    speaker: { alias: game.i18n.localize("DWAUTO.WikiSearch.Title") },
    whisper: [game.user.id]
  });
  await ui.chat.postOne(message, { notify: false });
}

export function registerWikiSearch() {
  Hooks.on("renderJournalDirectory", onRenderJournalDirectory);
  Hooks.on("chatMessage", onChatMessage);
}
