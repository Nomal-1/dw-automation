const { ApplicationV2 } = foundry.applications.api;

// 위키 검색 창. 일지 이름, 다른 이름(flags.world.aliases), 페이지 제목, 본문을 함께 찾는다.
// 검색어를 띄어 쓰면 모든 낱말이 들어 있는 것만 나온다.
// 권한: 일지는 "제한" 이상, 페이지는 "관찰자" 이상인 것만 결과에 넣는다(GM은 전부).

const L = (key, data) => (data ? game.i18n.format(`DWAUTO.WikiSearch.${key}`, data) : game.i18n.localize(`DWAUTO.WikiSearch.${key}`));
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const MAX_RESULTS = 40;
const SNIPPET = 60;

// 본문 HTML -> 검색용 평문. 페이지가 바뀌면 다시 만든다.
const textCache = new Map(); // page uuid -> { stamp, text }
function plainText(page) {
  const stamp = page._stats?.modifiedTime ?? 0;
  const cached = textCache.get(page.uuid);
  if (cached && cached.stamp === stamp) return cached.text;
  let html = page.text?.content ?? "";
  html = html.replace(/@\w+\[[^\]]*\]\{([^}]*)\}/g, "$1").replace(/@\w+\[([^\]]*)\]/g, "$1");
  const div = document.createElement("div");
  div.innerHTML = html.replace(/<\/?(br|p|li|h\d|div|tr|td)\b[^>]*>/gi, " $&");
  const text = (div.textContent ?? "").replace(/\s+/g, " ").trim();
  textCache.set(page.uuid, { stamp, text });
  return text;
}

function aliasesOf(entry) {
  const raw = entry.getFlag?.("world", "aliases");
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === "string") return raw.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}

function canSeePage(page, user) {
  if (user.isGM) return true;
  return page.testUserPermission(user, "OBSERVER");
}

function highlight(text, terms) {
  let out = esc(text);
  for (const term of terms) {
    if (!term) continue;
    const re = new RegExp(RegExp.escape(esc(term)), "gi");
    out = out.replace(re, (m) => `<mark>${m}</mark>`);
  }
  return out;
}

function snippetOf(text, terms) {
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return text.slice(0, SNIPPET * 2) + (text.length > SNIPPET * 2 ? "…" : "");
  const start = Math.max(0, at - SNIPPET);
  const end = Math.min(text.length, at + SNIPPET);
  return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

/** 검색. 결과: [{ entry, page|null, where: "name"|"alias"|"page"|"text", snippet, score }] */
export function searchWiki(query, user = game.user) {
  const terms = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const results = [];
  for (const entry of game.journal) {
    if (!user.isGM && !entry.testUserPermission(user, "LIMITED")) continue;
    const name = entry.name ?? "";
    const aliases = aliasesOf(entry);
    const head = `${name} ${aliases.join(" ")}`.toLowerCase();
    const pages = entry.pages.contents.filter((p) => canSeePage(p, user)).sort((a, b) => a.sort - b.sort);

    // 이름·다른 이름만으로 모든 낱말이 맞으면 일지 자체를 결과로(가장 위)
    if (terms.every((t) => head.includes(t))) {
      const nameHit = terms.every((t) => name.toLowerCase().includes(t));
      const first = pages[0] ?? null;
      results.push({
        entry,
        page: first,
        where: nameHit ? "name" : "alias",
        snippet: first ? snippetOf(plainText(first), []) : "",
        score: nameHit ? (name.toLowerCase() === terms.join(" ") ? 100 : 90) : 80
      });
      continue;
    }
    // 아니면 페이지별로: 이름+다른 이름+페이지 제목+본문을 합쳐 모든 낱말이 들어 있는 페이지
    let best = null;
    for (const page of pages) {
      const body = page.type === "text" ? plainText(page) : "";
      const pageName = page.name ?? "";
      const all = `${head} ${pageName} ${body}`.toLowerCase();
      if (!terms.every((t) => all.includes(t))) continue;
      const titleHit = terms.some((t) => pageName.toLowerCase().includes(t));
      const hit = { entry, page, where: titleHit ? "page" : "text", snippet: snippetOf(body, terms), score: titleHit ? 60 : 40 };
      if (!best || hit.score > best.score) best = hit;
    }
    if (best) results.push(best);
  }
  results.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name, game.i18n.lang));
  return results.slice(0, MAX_RESULTS);
}

export class WikiSearchApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "dwauto-wiki-search",
    classes: ["dwauto-wiki-search"],
    window: { title: "DWAUTO.WikiSearch.Title", icon: "fas fa-magnifying-glass", resizable: true },
    position: { width: 460, height: 560 }
  };

  static #instance = null;

  static open(query = "") {
    const app = (this.#instance ??= new this());
    app.query = query || app.query || "";
    app.render({ force: true });
    return app;
  }

  query = "";
  #timer = null;

  async _renderHTML() {
    return `
      <div class="dwauto-ws-box">
        <input type="search" name="q" value="${esc(this.query)}" placeholder="${esc(L("Placeholder"))}" autocomplete="off">
        <p class="dwauto-ws-hint">${esc(L("Hint"))}</p>
      </div>
      <ol class="dwauto-ws-results"></ol>`;
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  _onRender(context, options) {
    const input = this.element.querySelector("input[name=q]");
    input.addEventListener("input", () => {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => {
        this.query = input.value;
        this.#renderResults();
      }, 150);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      this.element.querySelector(".dwauto-ws-results li[data-entry]")?.click();
    });
    this.element.querySelector(".dwauto-ws-results").addEventListener("click", (event) => {
      const li = event.target.closest("li[data-entry]");
      if (li) this.#openResult(li.dataset.entry, li.dataset.page);
    });
    this.#renderResults();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  #renderResults() {
    const list = this.element?.querySelector(".dwauto-ws-results");
    if (!list) return;
    const query = this.query.trim();
    if (!query) {
      list.innerHTML = "";
      return;
    }
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const results = searchWiki(query);
    if (!results.length) {
      list.innerHTML = `<li class="dwauto-ws-empty">${esc(L("NoResults"))}</li>`;
      return;
    }
    list.innerHTML = results
      .map((r) => {
        const aliases = aliasesOf(r.entry);
        const aliasLine = aliases.length ? `<span class="dwauto-ws-alias">${highlight(aliases.join(", "), terms)}</span>` : "";
        const pageLine = r.page && r.where !== "name" && r.where !== "alias" ? `<span class="dwauto-ws-page">› ${esc(r.page.name)}</span>` : "";
        const folder = r.entry.folder?.name ? `<span class="dwauto-ws-folder">${esc(r.entry.folder.name)}</span>` : "";
        return `<li data-entry="${r.entry.id}" data-page="${r.page?.id ?? ""}" title="${esc(L("OpenTip"))}">
          <div class="dwauto-ws-title">${folder}<strong>${highlight(r.entry.name, terms)}</strong>${pageLine}</div>
          ${aliasLine}
          ${r.snippet ? `<div class="dwauto-ws-snippet">${highlight(r.snippet, terms)}</div>` : ""}
        </li>`;
      })
      .join("");
  }

  #openResult(entryId, pageId) {
    const entry = game.journal.get(entryId);
    if (!entry) return;
    const options = { force: true };
    if (pageId) options.pageId = pageId;
    entry.sheet.render(options);
  }
}
