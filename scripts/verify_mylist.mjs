// マイリスト機能の振る舞い検証ハーネス（ブラウザ無し・Node vm + 最小DOM）
// 使い方: node scripts/verify_mylist.mjs [distDir]（省略時は site-build/dist）
// 生成（node scripts/generate_site.mjs）の後に実行する回帰ガード。
// 2026-12-07 のマイリスト不具合（描画実行順バグ＋登録済みボタンの文字不可視）の再発検出用。
// 検証内容:
//  1) カードページ: app.js がボタンを配線し、クリックで localStorage に保存され、
//     ボタン表示が「★ ポートフォリオ登録済み」+ mylist-on になること（トグルで解除も）
//  2) style.css: .btn.mylist-on の状態で文字色と背景色が同色でないこと（不可視バグ検出）
//  3) マイリストページ: 生成HTML内のスクリプトを文書順に実行し、登録済みカードが
//     一覧に描画されること、「外す」で消えること
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const DIST = process.argv[2] || path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "site-build", "dist");
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };

// ---------- 共通スタブ ----------
function makeStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _map: m };
}
function makeButton(attrs, text = "") {
  const listeners = {};
  const classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
  return {
    _attrs: attrs, textContent: text, style: {},
    classList: {
      toggle(c, force) { if (force === undefined) force = !classes.has(c); if (force) classes.add(c); else classes.delete(c); },
      contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c),
    },
    getAttribute(n) { return n in attrs ? attrs[n] : null; },
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); },
    click() { (listeners.click || []).forEach((f) => f()); },
  };
}
function makePanel(id) {
  const el = {
    id, style: {}, _innerHTML: "", _lastQuery: [],
    set innerHTML(v) { this._innerHTML = String(v); },
    get innerHTML() { return this._innerHTML; },
    querySelectorAll(sel) {
      if (sel !== "[data-remove]") return [];
      const out = []; const re = /data-remove="([^"]+)"/g; let mm;
      while ((mm = re.exec(this._innerHTML))) out.push(makeButton({ "data-remove": mm[1] }));
      // ページ側 render() が配線したボタン実体を保持する（実ブラウザの同一ノード相当）。
      // ハーネス側は _lastQuery 経由でその実体をクリックすること。
      this._lastQuery = out;
      return out;
    },
  };
  return el;
}
function extractScripts(html) {
  const out = []; const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g; let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    if (/type="(?!module)[^"]+"/.test(attrs) && !/type="text\/javascript"/.test(attrs)) continue;
    const srcM = attrs.match(/src="([^"]+)"/);
    out.push({ src: srcM ? srcM[1] : null, code: m[2] });
  }
  return out;
}
function resolveLocal(src) {
  const clean = src.split("?")[0];
  if (!clean.startsWith("/")) return null;
  const p = path.join(DIST, clean);
  return fs.existsSync(p) ? p : null;
}

// app.js / cards-data.js から グローバル名とストレージキーを検出
const appJs = fs.readFileSync(path.join(DIST, "assets/app.js"), "utf8");
const globalName = (appJs.match(/window\.(\w+Mylist)/) || [])[1];
const storageKey = (appJs.match(/var KEY = '([^']+)'/) || [])[1];
ok(!!globalName && !!storageKey, `app.js から Mylist グローバル(${globalName}) と KEY(${storageKey}) を検出`);

// ---------- 1) カードページ ----------
const cardDir = fs.readdirSync(path.join(DIST, "card")).sort()[0];
const cardHtml = fs.readFileSync(path.join(DIST, "card", cardDir, "index.html"), "utf8");
const codeM = cardHtml.match(/data-mylist="([^"]+)"/);
ok(!!codeM, `カードページ ${cardDir} に data-mylist ボタンがある`);
const code = codeM[1];
{
  const storage = makeStorage();
  const btn = makeButton({ "data-mylist": code, class: "btn ghost" }, "☆ ポートフォリオに追加");
  const ctx = { console, localStorage: storage, document: { querySelectorAll: (s) => (s === "[data-mylist]" ? [btn] : []), getElementById: () => null, addEventListener: () => {}, readyState: "complete" } };
  ctx.window = ctx; vm.createContext(ctx);
  vm.runInContext(appJs, ctx, { filename: "app.js" });
  ok(btn.textContent === "☆ ポートフォリオに追加", "初期表示は「☆ ポートフォリオに追加」");
  btn.click();
  const saved = JSON.parse(storage.getItem(storageKey) || "[]");
  ok(saved.includes(code), `クリックで localStorage[${storageKey}] に ${code} が保存される`);
  ok(btn.textContent === "★ ポートフォリオ登録済み" && btn.classList.contains("mylist-on"), "登録後は「★ ポートフォリオ登録済み」+ mylist-on になる");
  btn.click();
  const after = JSON.parse(storage.getItem(storageKey) || "[]");
  ok(!after.includes(code) && btn.textContent === "☆ ポートフォリオに追加", "再クリックで解除され表示も戻る");
}

// ---------- 2) CSS 不可視チェック ----------
{
  const css = fs.readFileSync(path.join(DIST, "style.css"), "utf8");
  const ghost = (css.match(/\.btn\.ghost\{([^}]*)\}/) || [])[1] || "";
  const on = (css.match(/\.btn\.mylist-on\{([^}]*)\}/) || [])[1] || "";
  const base = (css.match(/\.btn\{([^}]*)\}/) || [])[1] || "";
  const pick = (s, prop) => { const m = s.match(new RegExp(prop + ":([^;]+)")); return m ? m[1].trim().toLowerCase() : null; };
  // mylist-on 状態の実効値: 背景は .btn.mylist-on（ghost と同詳細度・後勝ち）、色は mylist-on に無ければ ghost
  const bg = pick(on, "background") || pick(ghost, "background");
  const fg = pick(on, "color") || pick(ghost, "color") || pick(base, "color");
  ok(bg && fg && bg !== fg, `登録済み状態で文字色(${fg}) と背景色(${bg}) が同色でない`);
}

// ---------- 3) マイリストページ（文書順実行） ----------
{
  const storage = makeStorage();
  storage.setItem(storageKey, JSON.stringify([code]));
  const results = makePanel("results"), empty = makePanel("empty");
  const dcl = [];
  const ctx = {
    console, localStorage: storage,
    document: {
      readyState: "loading",
      querySelectorAll: () => [],
      getElementById: (id) => (id === "results" ? results : id === "empty" ? empty : null),
      addEventListener: (t, f) => { if (t === "DOMContentLoaded") dcl.push(f); },
    },
  };
  ctx.window = ctx; vm.createContext(ctx);
  const html = fs.readFileSync(path.join(DIST, "mylist", "index.html"), "utf8");
  const scripts = extractScripts(html);
  const errors = [];
  for (const s of scripts) {
    try {
      if (s.src) { const p = resolveLocal(s.src); if (p) vm.runInContext(fs.readFileSync(p, "utf8"), ctx, { filename: s.src }); }
      else if (s.code.trim()) vm.runInContext(s.code, ctx, { filename: "inline" });
    } catch (e) { errors.push(String(e && e.message || e)); }
  }
  ok(errors.length === 0, `マイリストページのスクリプトがエラー無く実行される${errors.length ? "（エラー: " + errors.join(" / ") + "）" : ""}`);
  dcl.forEach((f) => { try { f(); } catch (e) { errors.push("DCL: " + (e && e.message || e)); } });
  ok(results.innerHTML.includes(code), "登録済みカードがマイリスト一覧に描画される");
  ok(empty.style.display === "none", "登録がある時は空パネルが隠れる");
  const rmBtns = results._lastQuery;
  ok(rmBtns.length === 1, "「外す」ボタンが描画される");
  if (rmBtns.length) {
    rmBtns[0].click();
    const after = JSON.parse(storage.getItem(storageKey) || "[]");
    ok(!after.includes(code), "「外す」で localStorage から消える");
    ok(!results.innerHTML.includes(code) && empty.style.display !== "none", "「外す」後は一覧から消え空パネルが表示される");
  }
}

console.log(failures ? `\n== ${failures} FAIL ==` : "\n== ALL PASS ==");
process.exit(failures ? 1 : 0);
