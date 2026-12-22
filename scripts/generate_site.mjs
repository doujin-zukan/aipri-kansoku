// アイプリ買取＆販売価格観測所 静的生成器
// 構成はアイカツ観測所（ホーム/カード一覧/指数/ポートフォリオ）と
// 同型の自前実装。文言・デザインは自作。
// 入力: data/kansoku.db / 出力: site-build/dist/
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const BASE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(BASE, "site-build", "dist");
const SITE = "アイプリ買取＆販売価格観測所";
const ORIGIN = "https://aipri.kurousagi-investor.com";
const INDEXNOW_KEY = "fe8f383369642ef00d793e90f7a2d514"; // IndexNow（Bing系への即時通知）用キー。<key>.txt として公開配信する前提の値で秘密情報ではない。

// AdSense差し込み口: 既定値のスロットはユニット「rabuka-top」（ラブカと共用）。
// 環境変数 ADSENSE_CODE（head内）/ ADSENSE_SLOT_HTML（main冒頭）で
// 上書き可能。"none" を指定すると無効化できる。
const DEFAULT_ADSENSE_SLOT_HTML =
  `<!-- rabuka-top -->\n<ins class="adsbygoogle" style="display:block" data-ad-client="ca-pub-9549524315892885" data-ad-slot="9533069498" data-ad-format="auto" data-full-width-responsive="true"></ins>\n<script>(adsbygoogle = window.adsbygoogle || []).push({});</script>`;
function adsenseEnv(name, fallback) {
  const v = process.env[name];
  if (v === "none") return "";
  return v || fallback;
}
const ADSENSE_CODE = adsenseEnv("ADSENSE_CODE", "") || (() => {
  // 環境変数が無い場合はリポジトリ同梱の adsense-code.html を使う
  try {
    return fs.readFileSync(path.join(BASE, "adsense-code.html"), "utf8")
      .trim();
  } catch { return ""; }
})();
const ADSENSE_SLOT_HTML =
  adsenseEnv("ADSENSE_SLOT_HTML", DEFAULT_ADSENSE_SLOT_HTML);

// 手動広告は1ページ4枠（2026-12-17 社長指示）: top＋mid1/mid2＋bottom。自動広告は維持。
function adSlotDiv(pos) {
  if (!ADSENSE_SLOT_HTML) return "";
  const html = ADSENSE_SLOT_HTML.replace(/<!--[^>]*-->/, `<!-- observatory-${pos} -->`);
  return `<div class="ad-slot ad-slot-${pos}">${html}</div>\n`;
}

// 手動広告4枠（2026-12-17 社長指示「観測所も本家並みに」）:
// main冒頭(top)＋本文中盤2枠(mid1/mid2)＋main末尾(bottom)。
// 中盤はscript外のセクション/表/リストの閉じタグ直後に入れる
// （script内文字列の見出しに当てない。2026-12-13比較ページバグの教訓）。
function withMidAds(body) {
  if (!ADSENSE_SLOT_HTML || body.length < 1800) return body;
  const scriptRanges = [];
  for (const m of body.matchAll(/<script[\s>][\s\S]*?<\/script>/g))
    scriptRanges.push([m.index, m.index + m[0].length]);
  const inScript = (i) => scriptRanges.some(([a, b]) => i >= a && i < b);
  const bounds = [];
  for (const m of body.matchAll(/<\/(?:section|table|ul|details)>|<h2[\s>]|<details[\s>]/g)) {
    const pos = m[0].startsWith("</") ? m.index + m[0].length : m.index;
    if (!inScript(m.index) && pos > body.length * 0.15 &&
        pos < body.length * 0.9) bounds.push(pos);
  }
  if (!bounds.length) return body;
  const pick = (frac) => bounds.reduce((best, b) =>
    Math.abs(b - body.length * frac) < Math.abs(best - body.length * frac)
      ? b : best, bounds[0]);
  const spots = [...new Set([pick(0.38), pick(0.68)])]
    .filter((s) => s > 0).sort((a, b) => b - a);
  let out = body;
  spots.forEach((s, i) => {
    out = out.slice(0, s) + "\n" +
      adSlotDiv(spots.length === 2 && i === 0 ? "mid2" : "mid1") + out.slice(s);
  });
  return out;
}


// シリーズキーは family+弾数（ap1, apr6, oa1 ...）の動的キー。
// 並びはファミリー順→弾数の昇順。
const FAMILY_ORDER = ["ap", "apr", "oa", "om", "og", "m", "g",
  "sp", "app", "oap", "oasp", "other"];
function seriesSortKey(key) {
  const m = /^([a-z]+?)(\d+)(m?)$/.exec(key || "");
  const fam = m ? m[1] : (key || "other");
  const num = m ? parseInt(m[2], 10) : 0;
  const milfy = m && m[3] ? 1 : 0;
  const fi = FAMILY_ORDER.indexOf(fam);
  return [fi < 0 ? 99 : fi, num, milfy];
}
const RARITY_ORDER = ["SP", "★4", "★3", "★2"];
const INDEX_SIZE = 100; // アイプリ指数の構成銘柄数（基準価格上位）

const db = new DatabaseSync(path.join(BASE, "data", "kansoku.db"),
  { readOnly: true });
const cards = db.prepare("SELECT * FROM cards").all();
const priceRows = db.prepare(
  "SELECT * FROM prices ORDER BY code, source, date").all();
const furimaRows = db.prepare(
  "SELECT * FROM furima_stats ORDER BY code, date").all();
const runs = db.prepare("SELECT * FROM runs ORDER BY date").all();

const today = new Date(Date.now() + 9 * 3600 * 1000)
  .toISOString().slice(0, 10);
const firstDate = runs.length ? runs[0].date : today;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
              "'": "&#39;" }[c]));
}
function yen(n) {
  return n == null ? "—" : "¥" + n.toLocaleString("ja-JP");
}
function slug(code) {
  const c = byCode.get(code);
  let base = (c.series + "-" + c.card_code +
    (c.rarity ? "-" + c.rarity : "") + (c.parallel ? "-p" : ""))
    .toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (c.variant) {
    base += "-" + crypto.createHash("sha1").update(code)
      .digest("hex").slice(0, 6);
  }
  return base;
}
function raritySlug(r) {
  return r.toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "none";
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}
function addDays(date, n) {
  const d = new Date(Date.parse(date) + n * 86400000);
  return d.toISOString().slice(0, 10);
}
function dateRange(a, b) {
  const out = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------- 価格履歴の束ねと派生値 ----------
const HIST_SOURCES = ["surugaya", "fullahead", "fullahead_buy",
  "golden", "surugaya_buy", "furima"];
const byCode = new Map();
for (const c of cards) {
  const hist = {};
  for (const s of HIST_SOURCES) hist[s] = [];
  byCode.set(c.code, { ...c, hist, fstats: [] });
}
for (const p of priceRows) {
  const c = byCode.get(p.code);
  // 価格 NULL の行は「その日付で価格なし（売り切れ等）」への状態
  // 変化の記録として履歴に含める。数値計算側は NULL を「現在価格
  // なし」として扱う（judge/changePct/weightedAvg のガード参照）。
  if (c && c.hist[p.source]) c.hist[p.source].push(p);
}
for (const f of furimaRows) {
  const c = byCode.get(f.code);
  if (c) c.fstats.push(f);
}

function latest(hist) {
  return hist.length ? hist[hist.length - 1] : null;
}
// 最後に「価格が付いていた」記録の価格。最新行が価格なし（NULL）の
// 状態変化マーカーだと、価格実績のあるカードが「価格なし」に化ける。
// 公開判定はこちらを使う（下記参照）。
function lastKnownPrice(hist) {
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].price != null) return hist[i].price;
  }
  return null;
}
// 変化記録方式のため、任意日の価格は「その日以前の最終記録」で引く
function valueAt(hist, date) {
  let v = null;
  for (const h of hist) {
    if (h.date <= date) v = h.price;
    else break;
  }
  return v;
}
function changePct(hist, days) {
  if (!hist.length) return null;
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const past = valueAt(hist, addDays(today, -days));
  if (past == null || past === 0) return null;
  if (hist[0].date > addDays(today, -days)) return null; // 観測期間不足
  return (cur - past) / past * 100;
}

// トレンド補充専用の変動率（2026-12-10 PDCA）: changePct は観測期間が
// days に満たないと常に null を返すため、週間補充（chg7）は観測開始から
// 7日間一度も効かず、その間は価格変化の記録があってもトレンド欄が
// 「記録され次第表示」のプレースホルダに戻り続けた（社長指摘）。
// 期間不足のときだけ、最初の記録価格（観測開始時点）を基準にした
// 変動率で補う。通常の chg7（カードページの7日変動バッジ等）は
// 従来どおり changePct のまま変えない。
function changePctFill(hist, days) {
  if (!hist.length) return null;
  if (hist[0].date <= addDays(today, -days)) return changePct(hist, days);
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const first = hist.find((h) => h.price != null);
  if (!first || !first.price) return null;
  if (first.date >= latest(hist).date) return null; // 比較できる2時点が無い
  return (cur - first.price) / first.price * 100;
}
function weightedAvg(hist) {
  if (!hist.length) return null;
  let sum = 0, days = 0;
  for (let i = 0; i < hist.length; i++) {
    const end = i + 1 < hist.length ? hist[i + 1].date : today;
    const d = Math.max(1, daysBetween(hist[i].date, end) +
      (i + 1 === hist.length ? 1 : 0));
    if (hist[i].price != null) { // 価格なし期間は加重に含めない
      sum += hist[i].price * d;
      days += d;
    }
  }
  return days ? Math.round(sum / days) : null;
}
// 判定・変動の基準履歴（買取価格：フルアヘッド→ゴールデンホビー）。
// 販売価格の源は v1 では無し（2026-12-07 社長決定で駿河屋は対象外）。
// surugaya/fullahead/surugaya_buy のキーは将来の復活用に定義だけ残す。
function baseHist(card) {
  if (card.hist.fullahead_buy.length) return card.hist.fullahead_buy;
  return card.hist.golden;
}
function baseSrc(card) {
  if (card.hist.fullahead_buy.length) return "fullahead_buy";
  return "golden";
}
const SRC_LABEL = {
  surugaya: "販売価格（駿河屋）",
  fullahead: "販売価格（フルアヘッド）",
  fullahead_buy: "買取価格（フルアヘッド）",
  golden: "買取価格（ゴールデンホビー）",
  surugaya_buy: "買取価格（駿河屋）",
  furima: "フリマ相場（中央値）",
};
function judge(card) {
  const src = baseSrc(card);
  const hist = baseHist(card);
  if (!hist.length) return { key: "none", label: "価格未取得", src };
  const days = daysBetween(card.first_seen, today) + 1;
  const cur = latest(hist).price;
  // 現在価格が NULL（売り切れ等で価格なし）のときは判定しない
  if (cur == null) return { key: "none", label: "価格未取得", src };
  const min = Math.min(...hist.filter((h) => h.price != null && h.price > 0)
    .map((h) => h.price));
  if (days < 14) {
    return { key: "pending", label: "観測中", src, days, cur, min,
      reason: `観測${days}日目。買い時判定は観測14日経過後から表示します。` };
  }
  const dist = min > 0 ? (cur - min) / min * 100 : 0;
  let key, label;
  if (dist <= 5) { key = "buy"; label = "買い時（最安圏）"; }
  else if (dist <= 15) { key = "fair"; label = "まずまず"; }
  else if (dist <= 30) { key = "wait"; label = "様子見"; }
  else { key = "high"; label = "高値圏"; }
  return { key, label, src, days, cur, min, dist,
    reason: `史上最安${yen(min)}との距離は+${dist.toFixed(1)}%です。` };
}

// 市況解説文（2026-12-11 社長承認、ホロカ実装の横展開）: 価格データ
// からテンプレートで自動生成する。文章量を増やして自動広告のページ内
// ディスプレイを差し込まれやすくし、検索インデックスの材料も増やす
// のが目的。実データがある項目だけで文を組み立て、無い項目の文は
// 出さない。派生数値（増減率・差額・比率）はここで機械的に計算する。
// アイプリには店舗販売価格が無く、表示値はフリマ相場（Yahoo!フリマ
// 中央値）と買取価格2店舗（フルアヘッド／ゴールデンホビー）のため、
// ホロカの「販売価格→推移→買取との差」を「フリマ相場→フリマ推移→
// 買取との差」に読み替える。使う値はカードページの表示値そのもの
// （c.fstat の中央値・出品数・記録日、c.buyFa / c.buyGh の最新行）で、
// 表示価格と解説文の価格が食い違わないようにする。買取の基準は
// basePrice と同じ優先順位（フルアヘッド→ゴールデンホビー）。
function marketCommentary(c) {
  const sents = [];
  if (c.series_name) {
    const kind = [c.variant, c.parallel ? "パラレル" : ""]
      .filter(Boolean).join("・");
    const rarityPart = c.rarity ? `レアリティ${esc(c.rarity)}の` : "";
    const desc = rarityPart || kind
      ? `、${rarityPart}${kind ? esc(kind) : ""}カードです`
      : "のカードです";
    sents.push(`${esc(c.name)}（${esc(c.card_code)}）は${esc(c.series_name)}収録${desc}。`);
  }
  // フリマ相場（最新記録で出品がある場合のみ現在の相場として述べる。
  // 最新記録で出品0件なら、その旨だけを述べる）
  const furimaDisp = (c.fstat && c.fstat.count > 0 &&
    c.fstat.median != null) ? c.fstat : null;
  if (furimaDisp) {
    sents.push(`Yahoo!フリマの出品価格中央値は${furimaDisp.date}記録で${yen(furimaDisp.median)}（出品${furimaDisp.count}件）です。`);
  } else if (c.hasFurima && c.fstat && c.fstat.count === 0) {
    sents.push(`Yahoo!フリマでは${c.fstat.date}記録で出品がありません。`);
  }
  // 価格推移（フリマ相場の記録が2時点以上ある場合のみ。買取価格は
  // 両店とも現状1時点しか記録が無く推移を語れないため対象にしない）
  const priced = c.hist.furima.filter((h) => h.price != null);
  if (priced.length >= 2) {
    const cur = priced[priced.length - 1];
    let past = null, period = "";
    for (const days of [30, 7]) {
      const target = addDays(cur.date, -days);
      if (c.hist.furima[0].date <= target) {
        const v = valueAt(c.hist.furima, target);
        if (v != null && v > 0) { past = v; period = `直近${days}日`; break; }
      }
    }
    if (past == null && priced[0].date < cur.date && priced[0].price > 0) {
      past = priced[0].price;
      period = `観測開始（${priced[0].date}）から現在まで`;
    }
    if (past != null) {
      const pct = (cur.price - past) / past * 100;
      const pctAbs = Math.abs(pct).toFixed(1);
      if (pct >= 5) {
        sents.push(`${period}のフリマ相場は${yen(past)}から${yen(cur.price)}へ約${pctAbs}%上昇しており、相場は強含みです。`);
      } else if (pct > 0.5) {
        sents.push(`${period}のフリマ相場は${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な上昇となっています。`);
      } else if (pct <= -5) {
        sents.push(`${period}のフリマ相場は${yen(past)}から${yen(cur.price)}へ約${pctAbs}%下落しており、相場は弱含みです。`);
      } else if (pct < -0.5) {
        sents.push(`${period}のフリマ相場は${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な下落となっています。`);
      } else {
        sents.push(`${period}のフリマ相場は${yen(past)}から${yen(cur.price)}で、大きな変動はなく横ばいです。`);
      }
    }
  }
  // 買取価格（基準店舗）とフリマ相場との比較。フリマ相場が無い
  // カードは買取価格だけを述べる。
  const buyRows = [
    { shop: "フルアヘッド", row: c.buyFa },
    { shop: "ゴールデンホビー", row: c.buyGh },
  ].filter((b) => b.row && b.row.price != null);
  const buy = buyRows[0] || null;
  if (buy && furimaDisp) {
    const bp = buy.row.price, med = furimaDisp.median;
    if (bp < med) {
      const ratio = Math.round(bp / med * 100);
      sents.push(`買取価格（${buy.shop}、${buy.row.date}記録）は${yen(bp)}で、フリマ相場中央値との差は${yen(med - bp)}（買取は中央値の約${ratio}%）です。`);
    } else if (bp > med) {
      sents.push(`買取価格（${buy.shop}、${buy.row.date}記録）は${yen(bp)}で、フリマ相場中央値を上回っています。`);
    } else {
      sents.push(`買取価格（${buy.shop}、${buy.row.date}記録）は${yen(bp)}で、フリマ相場中央値と同額です。`);
    }
  } else if (buy) {
    sents.push(`買取価格（${buy.shop}）は${buy.row.date}記録で${yen(buy.row.price)}です。`);
  }
  // もう一方の店舗の買取価格（枠が余る場合のみ）
  if (sents.length < 4 && buyRows.length >= 2) {
    const other = buyRows[1];
    sents.push(`もう一方の買取価格（${other.shop}、${other.row.date}記録）は${yen(other.row.price)}です。`);
  }
  if (sents.length < 2) return "";
  return `<h2>市況解説</h2>\n<p>${sents.slice(0, 4).join("")}</p>\n`;
}

// 価格入力による割高・割安判定（2026-12-12 社長指示）: カードページに
// 価格入力欄と判定ボタンを置き、入力価格を当サイトの記録と比べて
// クライアント側JS（app.js）だけで判定する。必要な価格データは生成時に
// data属性へ埋め込む。アイプリには店舗販売価格が無いため、販売相当は
// 市況解説と同方式でフリマ相場中央値（最新記録で出品がある場合のみ）に
// 読み替える。補足として過去30日のフリマ相場記録平均（記録2件以上の
// 場合のみ）と買取価格2店舗との差を出す。データが無い項目は出さず、
// フリマ相場中央値が無いカードは「判定できません」と表示して、記録の
// ある価格との差だけを示す。
function priceCheckHtml(c) {
  const furimaDisp = (c.fstat && c.fstat.count > 0 &&
    c.fstat.median != null && c.fstat.median > 0) ? c.fstat : null;
  const avgRows = c.fstats.filter((f) => f.count > 0 &&
    f.median != null && f.median > 0 &&
    f.date >= addDays(today, -29) && f.date <= today);
  const avg30 = avgRows.length >= 2 ? {
    avg: Math.round(avgRows.reduce((s, f) => s + f.median, 0) /
      avgRows.length),
    n: avgRows.length,
    from: avgRows[0].date,
    to: avgRows[avgRows.length - 1].date,
  } : null;
  const buyFa = (c.buyFa && c.buyFa.price != null && c.buyFa.price > 0)
    ? c.buyFa : null;
  const buyGh = (c.buyGh && c.buyGh.price != null && c.buyGh.price > 0)
    ? c.buyGh : null;
  if (!furimaDisp && !avg30 && !buyFa && !buyGh) {
    return `<h2>この価格は割高？割安？</h2>\n<div class="panel">` +
      `<p class="muted" style="margin:0">判定に使える価格記録が` +
      `ありません。</p></div>\n`;
  }
  const attrs = [];
  if (furimaDisp) {
    attrs.push(`data-furima-median="${furimaDisp.median}"`,
      `data-furima-date="${esc(furimaDisp.date)}"`,
      `data-furima-count="${furimaDisp.count}"`);
  }
  if (avg30) {
    attrs.push(`data-avg30="${avg30.avg}"`, `data-avg30-n="${avg30.n}"`,
      `data-avg30-from="${esc(avg30.from)}"`,
      `data-avg30-to="${esc(avg30.to)}"`);
  }
  if (buyFa) {
    attrs.push(`data-buy-fa="${buyFa.price}"`,
      `data-buy-fa-date="${esc(buyFa.date)}"`);
  }
  if (buyGh) {
    attrs.push(`data-buy-gh="${buyGh.price}"`,
      `data-buy-gh-date="${esc(buyGh.date)}"`);
  }
  const intro = furimaDisp
    ? `気になる販売価格を入力すると、フリマ相場中央値` +
      `（${yen(furimaDisp.median)}・${furimaDisp.date}記録）など` +
      `当サイトの記録と比べて割高・割安を判定します。`
    : `現在の相場（フリマ相場中央値）の記録がないため割高・割安の` +
      `判定はできませんが、価格を入力すると記録のある価格との差を` +
      `表示します。`;
  return `<h2>この価格は割高？割安？</h2>
<div class="panel price-check" data-price-check ${attrs.join(" ")}>
<p class="muted" style="margin-top:0">${intro}</p>
<form class="price-check-form">
<label for="pc-input">価格</label>
<input id="pc-input" type="text" inputmode="numeric" autocomplete="off" placeholder="例：1500">
<span>円</span>
<button class="btn" type="submit">判定する</button>
</form>
<div class="pc-result" aria-live="polite"></div>
<p class="muted small" style="margin-bottom:0">判定は当サイトの記録との比較による目安です。カードの状態や送料などは含みません。</p>
</div>
`;
}

for (const c of byCode.values()) {
  c.sellSy = latest(c.hist.surugaya);
  c.sellFa = latest(c.hist.fullahead);
  c.buyFa = latest(c.hist.fullahead_buy);
  c.buyGh = latest(c.hist.golden);
  c.buySy = latest(c.hist.surugaya_buy);
  c.furima = latest(c.hist.furima);
  c.fstat = c.fstats.length ? c.fstats[c.fstats.length - 1] : null;
  c.hasFurima = c.fstats.some((f) => f.count > 0);
  c.judge = judge(c);
  const bh = baseHist(c);
  c.chg1 = changePct(bh, 1);
  c.chg7 = changePct(bh, 7);
  c.chg7f = changePctFill(bh, 7); // トレンド補充専用（期間不足時は開始時点比）
  c.chg30 = changePct(bh, 30);
  // フリマ相場の変動率（2026-12-10 PDCA、トレンド補充専用）:
  // アイプリの買取価格は観測開始以来一度も変動しておらず（買取全818種で
  // 変動0件）、買取履歴だけではトレンドが永遠に空になる。実際に動いて
  // いるのはフリマ相場（変動189種）のため、トレンド選定の補充系列として
  // フリマ履歴も使う。買取を優先し、フリマは買取に変動が無い分だけ使う。
  c.fchg1 = changePct(c.hist.furima, 1);
  c.fchg7f = changePctFill(c.hist.furima, 7);
  c.basePrice = c.buyFa?.price ?? c.buyGh?.price ?? 0;
  // 公開判定用の価格（2026-12-07 PDCA、他観測所の403事故の横展開）:
  // 最新行ではなく「最後に確認できた買取価格」の最大値で判定する。
  // 最新行ベースだと、価格実績のあるカードが状態変化の NULL 行ひとつで
  // 非公開化し、ページが差分同期で削除され得る。表示・指数に使う
  // basePrice は従来どおり最新行ベースで、変えるのは公開判定だけ。
  const buySignals = [lastKnownPrice(c.hist.fullahead_buy),
    lastKnownPrice(c.hist.golden)].filter((p) => p != null);
  c.pubPrice = buySignals.length ? Math.max(...buySignals) : 0;
  c.hasBuySignal = buySignals.length > 0;
}
// 公開フィルタ（2026-12-07 社長決定：金額しきい値を廃止、全観測所で統一）:
// 買取出典（フルアヘッド買取／ゴールデンホビー）で一度でも価格が付いた
// カードは金額にかかわらず全て公開し、価格データが一度も無いカードだけ
// を非公開にする。旧ルール（高レアリティ・サイン版・パラレル版は常時
// 公開、それ以外は買取価格 ¥300 以上）は廃止した。
const pubs = [...byCode.values()].filter((c) => c.hasBuySignal);
for (const c of pubs) c.isPublic = true;

// ---------- 品質ガード（PDCA 2026-12-07、全観測所共通） ----------
// 社長指摘の欠陥の再発防止:
// (1) 画像なし公開カードがトップのトレンド欄に「画像なし」で載った
//     → ここで検出し、トップのランキング/トレンド/新着欄から除外する
//        （カードページ自体はプレースホルダのまま残す）。
// (2) 売り切れダミー価格（¥99,999 等のセンチネル価格）が販売価格に
//     混入し、買取価格より安い「販売価格」がランキングに載った
//     → センチネル価格と「販売 < 買取」の異常を検出して警告する。
// 警告はビルドログと GitHub Actions の実行サマリーに残し、再発を
// 社長の目視でなく当日中に気づけるようにする。
// プレースホルダ画像（PRICE BASE の coming-soon.jpg 等）は「画像
// あり」と扱わない（PDCA 2026-12-09、アイカツ観測所からの横展開）。
// プレースホルダURLは HTTP 200 で返るため、URL の有無だけでは
// 誤判定する。主対応は実画像の用意であり、ここの除外は最後の
// 安全弁としてのみ働く。
const PLACEHOLDER_IMG_RE = /coming[-_]?soon|no[-_]?image|placeholder/i;
for (const c of pubs) {
  if (c.image_url && PLACEHOLDER_IMG_RE.test(c.image_url)) {
    c.image_url = null;
  }
  c.hasImage = !!(c.image_url && String(c.image_url).trim());
}
const imagelessPubs = pubs.filter((c) => !c.hasImage);
// フリマ相場は SELL_SOURCES に入れない：SP・プロモ系はフリマ中央値が
// ショップ買取表の価格を恒常的に大きく下回る市場構造で、「大幅逆転」が
// 欠陥でなく日常になるため（実測：カバー116種中27件が逆転、うち多数が
// 2倍超）。センチネル価格の検出は全履歴ソース走査でフリマにも効く。
const SELL_SOURCES = ["fullahead", "surugaya"];
const BUY_SOURCES = ["fullahead_buy", "golden", "surugaya_buy"];
const isSentinelPrice = (p) => p != null && /^9{5,}$/.test(String(p));
// 価格異常の表示は2段構えにする。「販売 < 買取」全件（買取目安の
// 見積もりが実売価格を上回る通常ケースを含む）を毎日目立つ警告に
// 出すと埋もれて再発に気づけなくなるため、::warning:: は欠陥の
// signature（センチネル価格／買取が販売の2倍以上の大幅逆転）に
// 絞り、全件は件数と一覧を実行サマリーに残す。
const sentinelHits = [];
const inversionHits = [];
for (const c of pubs) {
  const lat = {};
  for (const [src, h] of Object.entries(c.hist)) {
    const p = latest(h)?.price;
    if (p != null) lat[src] = p;
  }
  for (const [src, p] of Object.entries(lat)) {
    if (isSentinelPrice(p)) {
      sentinelHits.push(`${c.code} [${src}] センチネル価格 ¥${p.toLocaleString()}`);
    }
  }
  const sellP = SELL_SOURCES.map((s) => lat[s]).find((p) => p != null);
  if (sellP != null) {
    for (const s of BUY_SOURCES) {
      if (lat[s] != null && lat[s] > sellP) {
        inversionHits.push(
          `${c.code} 販売価格 ¥${sellP.toLocaleString()} < 買取[${s}] ¥${lat[s].toLocaleString()}` +
          (lat[s] >= sellP * 2 ? "（大幅逆転）" : ""));
      }
    }
  }
}
const severeHits = [...sentinelHits,
  ...inversionHits.filter((l) => l.includes("（大幅逆転）"))];
console.log(`[品質ガード] 画像なし公開カード: ${imagelessPubs.length} 件 / センチネル価格: ${sentinelHits.length} 件 / 販売<買取: ${inversionHits.length} 件（うち大幅逆転 ${severeHits.length - sentinelHits.length} 件）`);
if (imagelessPubs.length || severeHits.length || inversionHits.length) {
  const guardLines = [];
  if (imagelessPubs.length) {
    guardLines.push(`画像なし公開カード ${imagelessPubs.length} 件（トップ欄から除外）: ` +
      imagelessPubs.map((c) => c.code).join(", "));
  }
  for (const l of severeHits) guardLines.push(`価格異常（要対応）: ${l}`);
  if (inversionHits.length) {
    guardLines.push(`販売<買取 ${inversionHits.length} 件: ` + inversionHits.join(" / "));
  }
  for (const l of guardLines) {
    // 目立つ警告は画像なしと価格異常（要対応）だけに絞る
    if (!l.startsWith("販売<買取")) console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        guardLines.map((l) => `- ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// 自前配信画像の実在チェック（PDCA 2026-12-07）: /assets/ を指す
// のにソース（.b64）がリポジトリに無い画像は、生成物に含まれず
// 永遠に配信されない（ホロカ box-375298 のソース欠落で判明）。
// 参照されているのに実在しないものをビルド時に警告する。
const missingAssets = [];
for (const row of cards) {
  const u = row.image_url;
  if (u && u.startsWith("/assets/")) {
    const rel = u.slice(1);
    if (!fs.existsSync(path.join(BASE, rel)) &&
        !fs.existsSync(path.join(BASE, rel + ".b64"))) {
      missingAssets.push(`${row.code}: ${u}`);
    }
  }
}
console.log(`[品質ガード] 自前配信画像のソース欠落: ${missingAssets.length} 件`);
if (missingAssets.length) {
  const l = `自前配信画像のソース欠落 ${missingAssets.length} 件: ` +
    missingAssets.join(", ");
  console.log(`::warning::[品質ガード] ${l}`);
  console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n- ${l}\n`);
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// 価格があるのに非公開のカードの検出（PDCA 2026-12-07、横展開）:
// 公開判定の価格定義が壊れると、価格実績のあるカードのページが生成
// されなくなり、差分同期でライブから削除されてリンク切れ（403）に
// なる（ラブカ9件・ホロカ63件で発生）。一度でも買取価格シグナルがある
// （＝現行ルールでは公開のはず）なのに非公開のカードがいたら警告する。
// 検出条件は公開判定と同一のため構造的に 0 件のはずの回帰ガード。
const pricedUnpublished = [...byCode.values()].filter((c) => {
  if (c.isPublic) return false;
  const sig = [lastKnownPrice(c.hist.fullahead_buy),
    lastKnownPrice(c.hist.golden)].filter((p) => p != null);
  return sig.length > 0;
});
console.log(`[品質ガード] 価格があるのに非公開のカード: ${pricedUnpublished.length} 件`);
if (pricedUnpublished.length) {
  const l = `価格があるのに非公開のカード ${pricedUnpublished.length} 件（ページ未生成＝リンク切れの恐れ）: ` +
    pricedUnpublished.map((c) => c.code).join(", ");
  console.log(`::warning::[品質ガード] ${l}`);
  console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n- ${l}\n`);
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// バリアント衝突の生成時ガード（PDCA 2026-12-17、ホロカ博衣こより
// hBP04-012-SR イラスト違い上書きの横展開）: 同定キー
// （シリーズ|型番|レアリティ|パラレル|サイン種別）が同じ別
// バリアントは収集器側で衝突記録する。生成側では、DBに残った
// カード同士が同じURL（slug）になってページを上書きし合う形と、
// code と各列の不整合（キー設計の崩れ）を検出する。
// 2026-12-17 実測: ローカルDB 818件で slug 重複0・不整合0。
const slugOwners = new Map();
for (const c of pubs) {
  const s = slug(c.code);
  if (!slugOwners.has(s)) slugOwners.set(s, []);
  slugOwners.get(s).push(c.code);
}
const slugDupes = [...slugOwners.entries()]
  .filter(([, owners]) => owners.length > 1)
  .map(([s, owners]) => `${s}: ${owners.join(", ")}`);
const codeMismatch = cards.filter((c) => {
  const expect = [c.series, c.card_code, c.rarity || "",
    c.parallel ? "P" : "", c.variant || ""].join("|");
  return c.code !== expect;
}).map((c) => c.code);
console.log(`[品質ガード] slug重複（ページ上書き）: ${slugDupes.length} 件 / code列不整合: ${codeMismatch.length} 件`);
if (slugDupes.length || codeMismatch.length) {
  const lines = [];
  if (slugDupes.length)
    lines.push(`slug重複 ${slugDupes.length} 件: ` + slugDupes.join(" / "));
  if (codeMismatch.length)
    lines.push(`code列不整合 ${codeMismatch.length} 件: ` +
      codeMismatch.join(", "));
  for (const l of lines) {
    console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        lines.map((l) => `- ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

const seriesGroups = new Map();
for (const c of pubs) {
  if (!seriesGroups.has(c.series)) seriesGroups.set(c.series, []);
  seriesGroups.get(c.series).push(c);
}
const seriesList = [...seriesGroups.entries()]
  .map(([key, members]) => ({
    key, members, name: members[0].series_name || key,
  }))
  .sort((a, b) => {
    const ka = seriesSortKey(a.key), kb = seriesSortKey(b.key);
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
  });

const rarityGroups = new Map();
for (const c of pubs) {
  const r = c.rarity || "—";
  if (!rarityGroups.has(r)) rarityGroups.set(r, []);
  rarityGroups.get(r).push(c);
}
const rarityList = [...rarityGroups.entries()].sort((a, b) => {
  const ia = RARITY_ORDER.indexOf(a[0]);
  const ib = RARITY_ORDER.indexOf(b[0]);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
});

const recordDays = daysBetween(firstDate, today) + 1;
const todayStored = runs.filter((r) => r.date === today)
  .reduce((s, r) => s + r.stored, 0);

// アイプリ関連商品（楽天アフィリエイト）の静的厳選リスト。
// 日次収集には組み込まない。価格は調査時点の楽天市場の表示価格。
const RAKUTEN_GOODS = (() => {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(BASE, "scripts", "rakuten_goods.json"), "utf8"));
  } catch { return { items: [] }; }
})();
const aflLink = (itemUrl) => {
  const id4 = RAKUTEN_GOODS.affiliate?.id4;
  if (!id4) return itemUrl;
  return "https://hb.afl.rakuten.co.jp/ichiba/" + id4 +
    "/?pc=" + encodeURIComponent(itemUrl) + "&link_type=hybrid_url";
};
const goodsHtml = (g) => `<div class="card goods"><a href="${aflLink(g.url)}" target="_blank" rel="sponsored nofollow noopener"><img class="goods-img" src="${esc(g.img)}" alt="${esc(g.name)}" width="150" height="150" loading="lazy" decoding="async"><div class="name">${esc(g.name)}</div><div class="price-row"><span class="price">${yen(g.price)}</span></div><div class="muted">${esc(g.shop)}</div></a></div>`;

// ---------- 指数 ----------
// アイプリ指数: 基準日（観測開始日）の基準価格上位100種を固定
// バスケットとし、各銘柄の価格比（当日価格/組み入れ日価格）の単純
// 平均×100。基準日=100。価格は基準履歴（買取価格）を使う。
function buildIndex(members) {
  const dates = dateRange(firstDate, today);
  const series = dates.map((date) => {
    let sum = 0, n = 0;
    for (const m of members) {
      const v = valueAt(m.hist, date);
      if (v != null && m.basePrice > 0) { sum += v / m.basePrice; n++; }
    }
    return { date, value: n ? Math.round(sum / n * 10000) / 100 : null, n };
  });
  return series;
}

// 価格指数（2026-12-20 社長決定）: 除数は基準日の100枚の総額で固定し、
// 銘柄（組み入れ）は毎週月曜にその時点の高額カード上位INDEX_SIZE種へ
// 入れ替える。指数値は毎日更新し、
// 「現在の組み入れ100枚の総額 ÷ 基準日の100枚の総額 × 100」で計算する。
// 入れ替えで総額が2倍になれば指数は200になる（除数調整はしない）。
// 在庫切れで当日価格が取れない銘柄も、直近価格（その日以前の最後の
// 実価格）で組み入れ判定と総額計算に入れる（2026-12-20 社長指摘：
// 在庫がないから外れるのはおかしい）。価格が一度も取れていない銘柄だけ除外する。
function buildWeeklyTotalIndex(candidates) {
  // 直近価格: その日以前の最後の実価格。在庫切れ（null/0以下）の日は
  // 前の実価格を引き継ぐ。価格が一度も無ければ null。
  const lastKnownAt = (hist, date) => {
    let v = null;
    for (const h of hist) {
      if (h.date > date) break;
      if (h.price != null && h.price > 0) v = h.price;
    }
    return v;
  };
  const select = (date) => candidates
    .map((c) => ({ ...c, basePrice: lastKnownAt(c.hist, date) }))
    .filter((m) => m.basePrice != null && m.basePrice > 0)
    .sort((a, b) => b.basePrice - a.basePrice)
    .slice(0, INDEX_SIZE);
  const baseMembers = select(firstDate);
  const divisor = baseMembers.reduce((sum, m) => sum + m.basePrice, 0);
  const starts = new Set([firstDate]);
  for (const date of dateRange(firstDate, today)) {
    if (date > firstDate && new Date(Date.parse(date)).getUTCDay() === 1) starts.add(date);
  }
  let members = [];
  let segmentStart = firstDate;
  const segments = [];
  const series = dateRange(firstDate, today).map((date) => {
    if (starts.has(date)) {
      members = select(date);
      segmentStart = date;
      segments.push({ start: date, members });
    }
    let total = 0, n = 0;
    for (const m of members) {
      const v = lastKnownAt(m.hist, date);
      if (v != null && v > 0) { total += v; n++; }
    }
    return { date, value: divisor > 0 && n ? Math.round(total / divisor * 10000) / 100 : null, n, total };
  });
  return { series, members, segmentStart, segments, divisor, baseMembers };
}
const weeklyIndex = buildWeeklyTotalIndex(pubs.map((c) => ({ card: c, hist: baseHist(c) })));
const indexMembers = weeklyIndex.members; // 最新区間の組み入れ銘柄
const indexSegmentStart = weeklyIndex.segmentStart;
const indexSegments = weeklyIndex.segments;
const indexDivisor = weeklyIndex.divisor; // 基準日の100枚の総額（固定）
const indexSeries = weeklyIndex.series;
const indexNow = latest(indexSeries.filter((s) => s.value != null));
const indexPrev = indexSeries.length > 1
  ? indexSeries[indexSeries.length - 2] : null;

// ---------- レイアウト ----------
const CSS = `
.ad-slot{margin:18px 0;text-align:center;overflow:hidden;max-width:100%}\n.ad-slot ins.adsbygoogle{max-width:100%}\n*{box-sizing:border-box}
body{margin:0;font-family:"Hiragino Kaku Gothic ProN","Hiragino Sans",Meiryo,sans-serif;color:#26221c;background:#fbfaff;line-height:1.65}
a{color:#7c3aed;text-decoration:none}
a:hover{text-decoration:underline}
header{background:#fff;border-bottom:1px solid #ede9fe}
.header-inner{max-width:1080px;margin:0 auto;padding:10px 16px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.site-title{font-size:19px;font-weight:800;color:#26221c;white-space:nowrap}
.site-title a{color:#26221c}
.site-title .accent{color:#8b5cf6}
.hero{max-width:1600px;margin:0 auto;line-height:0}
.hero img{width:100%;height:auto;display:block}
.site-title{display:none}
nav.main{display:flex;gap:4px;flex-wrap:wrap}
nav.main a{color:#44403c;font-size:14px;font-weight:600;padding:6px 12px;border-radius:999px}
nav.main a:hover{background:#f5f3ff;text-decoration:none}
nav.main a.active{background:#8b5cf6;color:#fff}
nav.main .nav-sep{flex-basis:100%;border-top:1px solid #ede9fe;margin:6px 0 2px}
nav.main .nav-subhead{flex-basis:100%;font-size:11px;font-weight:700;color:#a8a29e;letter-spacing:.1em;padding:2px 12px 0}
nav.main a.nav-text{border-radius:10px}
.menu-btn{display:none;margin-left:auto;background:#fff;border:1px solid #ede9fe;border-radius:10px;color:#44403c;font-size:18px;line-height:1;padding:8px 13px;cursor:pointer;font-family:inherit}
main{max-width:1080px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:24px;margin:6px 0 12px;line-height:1.4}
h2{font-size:18px;margin:30px 0 12px;display:flex;align-items:center;gap:8px}
h2::before{content:"";width:5px;height:20px;background:#8b5cf6;border-radius:3px}
.hero-panel{background:linear-gradient(135deg,#f5f3ff,#faf5ff);border:1px solid #ddd6fe;border-radius:16px;padding:26px 24px;margin-bottom:8px}
.hero-panel h1{font-size:28px;margin:0 0 8px}
.hero-panel p{margin:0;color:#57534e;max-width:720px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:20px}
.stat{background:#fff;border:1px solid #ede9fe;border-radius:12px;padding:12px 16px}
.stat .num{font-size:24px;font-weight:800;color:#7c3aed;line-height:1.2}
.stat .label{font-size:12px;color:#78716c}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(248px,1fr));gap:12px}
.hscroll{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding:0 16px;margin:0 -16px;padding:2px 16px 10px;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.hscroll::-webkit-scrollbar{display:none}
.hscroll>.card{flex:none;scroll-snap-align:start}
.hscroll-cards>.card{width:min(232px,60vw)}
.hscroll-packs>.card{width:min(190px,52vw)}
.hscroll-goods>.card{width:min(168px,44vw)}
.goods a{text-decoration:none;color:inherit}
.goods-img{width:100%;height:auto;aspect-ratio:1;object-fit:contain;border-radius:6px;background:#fff}
.goods .name{font-size:.82rem;line-height:1.35;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.more-link{margin-left:auto;font-size:13px;font-weight:600;white-space:nowrap}
.card{background:#fff;border:1px solid #ede9fe;border-radius:12px;padding:14px 16px;box-shadow:0 1px 3px rgba(76,29,149,.06)}
.card .name{font-weight:700;font-size:15px;line-height:1.45}
.card .code{font-size:11px;color:#a8a29e;font-family:monospace}
.card-top{display:flex;gap:10px;align-items:flex-start}
.card-main{min-width:0;flex:1}
.thumb{width:54px;height:76px;object-fit:cover;border-radius:6px;background:#f5f3ff;border:1px solid #ede9fe;flex:none}
.thumb-l{width:80px;height:113px;object-fit:cover;border-radius:8px;background:#f5f3ff;border:1px solid #ede9fe;flex:none}
.thumb-s{width:32px;height:45px;object-fit:cover;border-radius:4px;background:#f5f3ff;border:1px solid #ede9fe;vertical-align:middle;margin-right:8px}
.thumb-xs{width:20px;height:28px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:5px}
.ph{display:inline-flex;align-items:center;justify-content:center;color:#b4a7d6;font-size:10px;text-align:center;line-height:1.3}
.card-photo{width:190px;max-width:62vw;height:auto;border-radius:10px;border:1px solid #ede9fe;background:#f5f3ff}
span.card-photo.ph{height:268px;font-size:12px;vertical-align:top}
.chip{display:inline-block;background:#f5f3ff;color:#6d28d9;border-radius:999px;padding:1px 9px;font-size:11px;margin:5px 4px 0 0}
.chip.rarity{background:#8b5cf6;color:#fff;font-weight:700}
.chip.series{background:#e7e5e4;color:#44403c}
.price-row{display:flex;justify-content:space-between;align-items:baseline;margin-top:7px;font-size:13px;color:#57534e}
.price-row b{font-size:17px;color:#26221c}
.chg{font-size:12px;font-weight:700;border-radius:6px;padding:1px 7px;white-space:nowrap}
.chg.up{background:#fee2e2;color:#b91c1c}
.chg.down{background:#dbeafe;color:#1d4ed8}
.chg.flat{background:#f5f5f4;color:#78716c}
.ptag{display:inline-block;background:#ede9fe;color:#5b21b6;border-radius:6px;padding:1px 6px;font-size:11px;font-weight:700;white-space:nowrap}
.badge{display:inline-block;border-radius:6px;padding:1px 8px;font-size:12px;font-weight:700;background:#e7e5e4;color:#44403c}
.badge.buy{background:#dcfce7;color:#166534}
.badge.fair{background:#fef9c3;color:#854d0e}
.badge.wait{background:#ffedd5;color:#9a3412}
.badge.high{background:#fee2e2;color:#991b1b}
.rank-badge{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;background:#e7e5e4;color:#44403c;font-weight:800;font-size:13px;margin-right:8px;vertical-align:middle}
.rank-badge.r1{background:#8b5cf6;color:#fff}
.rank-badge.r2{background:#d6d3d1;color:#44403c}
.rank-badge.r3{background:#c4b5fd;color:#4c1d95}
table{border-collapse:collapse;width:100%;background:#fff;font-size:14px;border-radius:12px;overflow:hidden}
@media(max-width:720px){table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}} /* 2026-12-10 文字バグ点検: スマホ幅で表が画面外へはみ出し文字が切れるのを防ぐ */
th,td{border-bottom:1px solid #ede9fe;padding:8px 10px;text-align:left;vertical-align:middle}
th{background:#f5f3ff;font-size:12px;color:#78716c}
.muted{color:#78716c;font-size:13px}
.small{font-size:12px}
.panel{background:#fff;border:1px solid #ede9fe;border-radius:12px;padding:16px}
.controls{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}
.controls input[type=search]{flex:1 1 240px;padding:10px 12px;font-size:16px;border:1px solid #ddd6fe;border-radius:10px;background:#fff}
.controls select{padding:10px;font-size:14px;border:1px solid #ddd6fe;border-radius:10px;background:#fff}
.btn{display:inline-block;background:#8b5cf6;color:#fff;font-weight:700;border:none;border-radius:10px;padding:9px 18px;font-size:14px;cursor:pointer}
.btn:hover{background:#7c3aed;text-decoration:none}
.btn.ghost{background:#fff;color:#7c3aed;border:1px solid #8b5cf6}
.btn.mylist-on{background:#7c3aed;color:#fff}
.price-check-form{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:12px 0}
.price-check-form label{font-weight:700;font-size:14px}
.price-check-form input{flex:1 1 180px;min-width:0;padding:10px 12px;font-size:16px;border:1px solid #ddd6fe;border-radius:10px;background:#fff}
.pc-verdict{font-size:17px;font-weight:800;margin:14px 0 6px}
.pc-verdict .badge{font-size:15px;padding:3px 14px;margin-right:8px}
.pc-row{display:flex;justify-content:space-between;gap:6px 14px;flex-wrap:wrap;margin-top:7px;font-size:13px;color:#57534e}
.pc-row b{color:#26221c;text-align:right}
.big-price{font-size:30px;font-weight:800;line-height:1.2}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
footer{background:#fff;border-top:1px solid #ede9fe;padding:20px 16px 84px;font-size:12px;color:#78716c}
footer .inner{max-width:1080px;margin:0 auto}
footer nav{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px}
.bottom-nav{display:none}
.spark{display:block;margin-top:8px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#57534e;margin:6px 0}
.legend .sw{display:inline-block;width:14px;height:4px;border-radius:2px;vertical-align:middle;margin-right:5px}
@media(max-width:720px){
  .site-title{font-size:16px}
  .hero-panel h1{font-size:22px}
  nav.main{display:none}
  .menu-btn{display:inline-block}
  nav.main.open{display:flex;flex-basis:100%;flex-direction:column;align-items:stretch;gap:2px;padding-top:8px}
  nav.main.open .nav-sep,nav.main.open .nav-subhead{flex-basis:auto}
  nav.main.open a{border-radius:10px;padding:9px 12px}
  footer{padding-bottom:96px}
  .bottom-nav{display:flex;position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #ede9fe;z-index:60;padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
  .bottom-nav a{flex:1;text-align:center;font-size:11px;font-weight:700;color:#78716c;padding:6px 2px;border-radius:8px}
  .bottom-nav a.active{color:#7c3aed;background:#f5f3ff}
  .bottom-nav a .ico{display:block;font-size:17px;line-height:1.2}
}
`;

const APP_JS = `
// マイリスト（localStorage）共通処理
(function(){
  var KEY = 'aipri-mylist';
  function load(){ try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch(e){ return []; } }
  function save(list){ try { localStorage.setItem(KEY, JSON.stringify(list)); } catch(e){} }
  window.AipriMylist = {
    list: load,
    has: function(code){ return load().indexOf(code) >= 0; },
    toggle: function(code){
      var list = load(); var i = list.indexOf(code);
      if (i >= 0) list.splice(i,1); else list.push(code);
      save(list); return i < 0;
    }
  };
  function paint(btn){
    var on = window.AipriMylist.has(btn.getAttribute('data-mylist'));
    btn.textContent = on ? '★ ポートフォリオ登録済み' : '☆ ポートフォリオに追加';
    btn.classList.toggle('mylist-on', on);
  }
  document.querySelectorAll('[data-mylist]').forEach(function(btn){
    paint(btn);
    btn.addEventListener('click', function(){
      window.AipriMylist.toggle(btn.getAttribute('data-mylist'));
      paint(btn);
    });
  });
})();
// モバイル用メニュー開閉（720px以下でのみボタンが表示される）
(function(){
  var btn = document.getElementById('menu-btn');
  var nav = document.getElementById('main-nav');
  if (!btn || !nav) return;
  btn.addEventListener('click', function(){
    var open = nav.classList.toggle('open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'メニューを閉じる' : 'メニューを開く');
    btn.textContent = open ? '✕' : '☰';
  });
})();
// 価格入力による割高・割安判定（カードページのみ。判定基準は生成時に
// data属性へ埋め込んだフリマ相場中央値で、過去30日の記録平均と
// 買取価格との差は補足行として出す。データが無い項目は表示しない）
(function(){
  var boxes = document.querySelectorAll('[data-price-check]');
  if (!boxes.length) return;
  function yen(n){ return '¥' + Math.round(n).toLocaleString('ja-JP'); }
  function signedYen(n){ return (n > 0 ? '+' : n < 0 ? '-' : '±') + yen(Math.abs(n)).slice(0); }
  function pctText(p){ return (p > 0 ? '+' : '') + p.toFixed(1) + '%'; }
  function dateText(d){ return /^\\d{4}-\\d{2}-\\d{2}$/.test(d || '') ? d : ''; }
  function diffRow(label, base, input, note){
    var diff = input - base;
    var pct = (input - base) / base * 100;
    var word = diff > 0 ? '高い' : diff < 0 ? '安い' : '同額';
    return '<div class="pc-row"><span>' + label + '</span><b>' + yen(base) +
      (note ? '（' + note + '）' : '') + '／入力価格は' +
      (diff === 0 ? '同額' : yen(Math.abs(diff)) + word) +
      '（' + pctText(pct) + '）</b></div>';
  }
  function buyRow(label, buy, input, date){
    var diff = input - buy;
    var ratio = Math.round(input / buy * 100);
    var note = dateText(date) ? dateText(date) + '記録' : '';
    var tail = diff < 0
      ? '入力価格は買取価格を' + yen(-diff) + '下回っています'
      : '入力価格との差 ' + signedYen(diff) + '（買取価格の約' + ratio + '%）';
    return '<div class="pc-row"><span>' + label + '</span><b>' + yen(buy) +
      (note ? '（' + note + '）' : '') + '／' + tail + '</b></div>';
  }
  boxes.forEach(function(box){
    var form = box.querySelector('.price-check-form');
    var input = box.querySelector('#pc-input');
    var result = box.querySelector('.pc-result');
    if (!form || !input || !result) return;
    var d = box.dataset;
    form.addEventListener('submit', function(ev){
      ev.preventDefault();
      var price = Number(String(input.value).replace(/[,，¥円\\s]/g, ''));
      if (!isFinite(price) || price < 1) {
        result.innerHTML = '<p class="muted">1円以上の価格を数字で入力してください。</p>';
        input.focus();
        return;
      }
      price = Math.round(price);
      var rows = '';
      var head = '';
      var median = Number(d.furimaMedian) || 0;
      if (median > 0) {
        var pct = (price - median) / median * 100;
        var cls, label, word;
        if (pct <= -20) { cls = 'buy'; label = 'かなり割安'; }
        else if (pct <= -5) { cls = 'buy'; label = '割安'; }
        else if (pct < 5) { cls = 'fair'; label = '相場並み'; }
        else if (pct < 20) { cls = 'wait'; label = 'やや割高'; }
        else { cls = 'high'; label = '割高'; }
        word = pct > 0.05 ? '約' + Math.abs(pct).toFixed(1) + '%高い'
          : pct < -0.05 ? '約' + Math.abs(pct).toFixed(1) + '%安い' : 'ほぼ同額';
        head = '<div class="pc-verdict"><span class="badge ' + cls + '">' +
          label + '</span>' + yen(price) + 'はフリマ相場中央値より' +
          word + '価格です</div>';
        var note = [dateText(d.furimaDate) ? dateText(d.furimaDate) + '記録' : '',
          Number(d.furimaCount) > 0 ? '出品' + Number(d.furimaCount) + '件' : '']
          .filter(Boolean).join('・');
        rows += diffRow('フリマ相場中央値（販売相当）', median, price, note);
      } else {
        head = '<div class="pc-verdict">判定できません' +
          '<span class="muted small">（現在の相場記録がないため）</span></div>';
      }
      var avg30 = Number(d.avg30) || 0;
      if (avg30 > 0) {
        var avgNote = [dateText(d.avg30From) && dateText(d.avg30To)
            ? dateText(d.avg30From) + '〜' + dateText(d.avg30To) : '',
          Number(d.avg30N) > 0 ? Number(d.avg30N) + '件の記録' : '']
          .filter(Boolean).join('・');
        rows += diffRow('過去30日のフリマ相場平均', avg30, price, avgNote);
      }
      var buyFa = Number(d.buyFa) || 0;
      if (buyFa > 0) rows += buyRow('買取価格（フルアヘッド）', buyFa, price, d.buyFaDate);
      var buyGh = Number(d.buyGh) || 0;
      if (buyGh > 0) rows += buyRow('買取価格（ゴールデンホビー）', buyGh, price, d.buyGhDate);
      result.innerHTML = head + rows;
    });
  });
})();
`;

function navHtml(active) {
  const items = [
    ["home", "/", "ホーム"],
    ["all", "/all-card/", "カード一覧"],
    ["index", "/chart-index/", "指数"],
    ["mylist", "/mylist/", "ポートフォリオ"],
  ];
  // ユーティリティ/法務系はメニュー（サイドバー相当）に集約し、
  // トップページ本体には出さない（2026-12-06 社長指示）。
  // 2026-12-08 追加（社長指示）：姉妹サイトと案内もメニューへ集約する。
  // 既存メニュー項目の配置は変えず、追加分はポケカ相場方式のグループ
  // （区切り線＋小見出し＋テキスト行）で足す。姉妹サイトは今後増えて
  // いく前提で、1サイト1リンクの行を足すだけの形にする。
  const sisterGroup = `<div class="nav-sep"></div><div class="nav-subhead">姉妹サイト</div>`
    + SISTER_SITES.filter((s) => s.key !== "aipri")
        .map((s) => `<a class="nav-text" href="${s.url}">${s.name}</a>`).join("");
  const infoItems = [
    ["/about/", "このサイトについて"],
    ["/chart-index/about/", "指数の説明"],
    ["/pr/", "PR表記"],
    ["/privacy/", "プライバシーポリシー"],
    ["/contact/", "お問い合わせ"],
  ];
  const infoGroup = `<div class="nav-sep"></div>`
    + infoItems.map(([href, label]) =>
        `<a class="nav-text" href="${href}">${label}</a>`).join("");
  const main = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}>${label}</a>`
  ).join("") + sisterGroup + infoGroup;
  const icons = { home: "⌂", all: "▦", index: "↗", mylist: "★" };
  const bottom = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}><span class="ico">${icons[k]}</span>${label}</a>`
  ).join("");
  return { main, bottom };
}

// ---------- アセット版数（キャッシュバスター） ----------
// 版数は「ビルド日＋内容の SHA-256 先頭8桁」で機械生成する。
// 手書き版数（?v=20261206-2 等）は、修正時に上げ忘れると端末キャッシュの
// 古い app.js が残り続け、直したはずの不具合が「直っていない」ように
// 見える事故になる（2026-12-07 マイリスト★: CSS の版数だけ上げて
// app.js を上げ忘れた）。内容が変われば URL が必ず変わり、日次ビルド
// でもビルド日成分で毎日 URL が更新される。
const assetVer = (s) =>
  createHash("sha256").update(s).digest("hex").slice(0, 8);
const CSS_V = assetVer(CSS);
const APP_V = assetVer(APP_JS);
const ICON_DIR_V = path.join(BASE, "assets", "icon");
const ICON_SRC_TEXT = fs.existsSync(ICON_DIR_V)
  ? fs.readdirSync(ICON_DIR_V).filter((f) => f.endsWith(".b64")).sort()
      .map((f) => fs.readFileSync(path.join(ICON_DIR_V, f), "utf8")).join("")
  : "";
const ICON_V = assetVer(ICON_SRC_TEXT);
// ヘッダー画像も内容ハッシュで版数を付ける（2026-12-21）。
// 同一URLのまま画像を差し替えると、max-age=604800（7日）の
// ブラウザキャッシュが旧画像を持ち続け、差し替えが端末に届かない
// （ホロカ新ヘッダーが2日経っても社長スマホで旧版表示だった）。
const HEADER_SRC_TEXT = ["header.webp.b64", "header-800.webp.b64",
  "header-1200.webp.b64", "header-1600.webp.b64"]
  .map((f) => { const fp = path.join(BASE, "assets", f);
    return fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : ""; }).join("");
const HEADER_V = assetVer(HEADER_SRC_TEXT);

function layout({ title, desc, path: p, body, active = "",
                  extraHead = "", topPage = false }) {
  const fullTitle = title ? `${title} | ${SITE}` : SITE;
  const nav = navHtml(active);
  // フッターには案内リンク・出典/免責文を置かない（2026-12-08 社長指示）。
  // 案内リンクはメニュー（navHtml）へ移設し、出典・免責の文章は
  // /about/ ページに集約した。フッター要素自体は下部ナビとの
  // クリアランス（padding）のため残す。
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${ORIGIN}${p}">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"${SITE}","url":"${ORIGIN}/"}</script>
<link rel="preconnect" href="https://pagead2.googlesyndication.com" crossorigin>
<link rel="preload" as="image" href="/assets/header.webp?v=${HEADER_V}" imagesrcset="/assets/header-800.webp?v=${HEADER_V} 800w, /assets/header-1200.webp?v=${HEADER_V} 1200w, /assets/header-1600.webp?v=${HEADER_V} 1600w, /assets/header.webp?v=${HEADER_V} 2736w" imagesizes="(max-width: 1600px) 100vw, 1600px" fetchpriority="high">
<link rel="stylesheet" href="/style.css?v=${CSS_V}">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="icon" type="image/png" href="/favicon.png?v=${ICON_V}">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<link rel="manifest" href="/site.webmanifest?v=${ICON_V}">
<meta name="theme-color" content="#8b5cf6">
${extraHead}${ADSENSE_CODE ? ADSENSE_CODE + "\n" : ""}</head>
<body>
<header><div class="hero"><a href="/"><img src="/assets/header.webp?v=${HEADER_V}" srcset="/assets/header-800.webp?v=${HEADER_V} 800w, /assets/header-1200.webp?v=${HEADER_V} 1200w, /assets/header-1600.webp?v=${HEADER_V} 1600w, /assets/header.webp?v=${HEADER_V} 2736w" sizes="(max-width: 1600px) 100vw, 1600px" width="2736" height="912" alt="${SITE}" fetchpriority="high" decoding="async"></a></div><div class="header-inner">
<div class="site-title"><a href="/">アイプリカード<span class="accent">買取＆相場</span>観測所</a></div>
<button class="menu-btn" id="menu-btn" type="button" aria-label="メニューを開く" aria-expanded="false" aria-controls="main-nav">☰</button>
<nav class="main" id="main-nav">${nav.main}</nav>
</div></header>
<main>
${adSlotDiv("top")}${withMidAds(body)}${adSlotDiv("bottom")}
</main>
<footer><div class="inner">
${p === "/" ? `<section style="margin:8px 0 4px;text-align:left"><h2 style="font-size:22px;font-weight:700;color:#1c1917;margin:0 0 10px">運営者のブログ</h2><p style="margin:0 0 8px"><a href="https://kurousagi-investor.com/" style="font-size:20px;color:#1a73e8;text-decoration:none">黒うさぎの秘密のアトリエ</a></p><p style="font-size:16px;color:#6b7280;line-height:1.6;margin:0">31歳で資産6,000万円を突破したとある投資家のブログ。海外旅行、トレカ投資、子育てなどセミリタイア生活のリアルを記録しています</p></section>` : ""}
</div></footer>
<nav class="bottom-nav">${nav.bottom}</nav>
<script src="/assets/app.js?v=${APP_V}"></script>
</body>
</html>`;
}

// ---------- 表示ヘルパー ----------
function chgBadge(pct, label = "") {
  if (pct == null) return "";
  const cls = pct > 0.05 ? "up" : pct < -0.05 ? "down" : "flat";
  const arrow = pct > 0.05 ? "▲" : pct < -0.05 ? "▼" : "―";
  const sign = pct > 0 ? "+" : "";
  return `<span class="chg ${cls}">${label}${arrow}${sign}${pct.toFixed(1)}%</span>`;
}
function sparkline(hist, w = 200, h = 40, color = "#8b5cf6") {
  if (!hist.length) return "";
  const dates = dateRange(hist[0].date, today);
  const vals = dates.map((d) => valueAt(hist, d)).filter((v) => v != null);
  if (vals.length < 2) {
    return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="2" y1="${h / 2}" x2="${w - 2}" y2="${h / 2}" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>`;
  }
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) =>
    `${(2 + i / (vals.length - 1) * (w - 4)).toFixed(1)},${(h - 3 - (v - min) / span * (h - 6)).toFixed(1)}`);
  const up = vals[vals.length - 1] >= vals[0];
  const stroke = color || (up ? "#dc2626" : "#2563eb");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="2"/></svg>`;
}
// サムネイルの表示サイズ（クラス→[幅, 高さ] px）。他観測所と
// 同じ理由（端末側の古いCSSキャッシュ対策）で、width/height 属性＋
// インライン style でも img に直接持たせる。
const THUMB_SIZE = {
  thumb: [54, 76], "thumb-l": [80, 113],
  "thumb-s": [32, 45], "thumb-xs": [20, 28],
};
function thumbHtml(item, cls = "thumb") {
  const s = THUMB_SIZE[cls];
  const isMain = cls === "card-photo";
  const sizeAttr = s
    ? ` width="${s[0]}" height="${s[1]}" style="width:${s[0]}px;height:${s[1]}px;object-fit:cover"`
    : isMain ? ` width="190" height="268"` : "";
  const phStyle = s
    ? ` style="width:${s[0]}px;height:${s[1]}px;display:inline-flex;align-items:center;justify-content:center"`
    : "";
  if (item.image_url) {
    return `<img class="${cls}" src="${esc(item.image_url)}" alt="${esc([item.name, item.card_code || item.code, item.rarity, item.parallel ? "パラレル" : "", item.variant].filter(Boolean).join(" ") + " カード画像")}" ${isMain ? `fetchpriority="high"` : `loading="lazy"`} decoding="async"${sizeAttr}>`;
  }
  return `<span class="${cls} ph"${phStyle}>画像なし</span>`;
}
function chipsHtml(c) {
  return `<span class="chip rarity">${esc(c.rarity || "—")}</span>` +
    `<span class="chip">${esc(c.series_name)}</span>` +
    (c.parallel ? `<span class="chip">パラレル</span>` : "") +
    (c.variant ? `<span class="chip">${esc(c.variant)}</span>` : "");
}
// 判定バッジの描画。key="none"（価格未取得）は描画しない（2026-12-08
// 社長指示：在庫が無いだけなのに当サイトのエラーのように見えるため）。
// 判定そのもの（judge() の key/label の計算）は従来どおりで、変えるのは
// 描画だけ。
function judgeBadge(j, extra = "") {
  return j.key === "none" ? ""
    : `<span class="badge ${j.key}"${extra}>${esc(j.label)}</span>`;
}
// 品質ガード（PDCA 2026-12-13、全観測所共通）: 変動率バッジは
// カード行に表示する価格（表示価格）の横に出る。表示価格が無い
// （「—」）のに、別系列（買取等）の変動率だけが出ると「価格が
// 無いのに高騰」表示になる（アイカツ E1-79 社長指摘。原因は
// baseHist のフォールバック系列で chg を計算し、表示価格の有無を
// 選定・描画のどちらでも見ていなかったこと）。
// 対策は二重: (1) トレンド選定は表示価格があるカードだけ、
// (2) バッジ描画も表示価格が無ければ出さない。
function hasDispPrice(c) { return latest(baseHist(c))?.price > 0; }
function cardHtml(c, rank = null, thumbCls = "thumb", trend = null) {
  const bh = baseHist(c);
  // トレンド欄から呼ばれた場合のバッジ: 選定に使った期間（前日比 or
  // 週間比）の変動率を表示し、週間比のカードには「週間」タグ、
  // フリマ相場ベースのカードには「フリマ」タグを付ける。
  // 通常表示は従来どおり前日比（chg1）。
  const trendBadge = !hasDispPrice(c) ? "" : trend
    ? chgBadge(trend.pct) + (trend.weekly ? ` <span class="ptag">週間</span>` : "") + (trend.furima ? ` <span class="ptag">フリマ</span>` : "")
    : (hasDispPrice(c) ? chgBadge(c.chg1) : "");
  const src = baseSrc(c);
  return `<div class="card">
<div class="card-top">${thumbHtml(c, thumbCls)}<div class="card-main">
<div class="name">${rank != null ? `<span class="rank-badge${rank <= 3 ? " r" + rank : ""}">${rank}</span>` : ""}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a></div>
<div class="code">${esc(c.card_code)}${c.variant ? "（" + esc(c.variant) + "）" : ""}</div>
${chipsHtml(c)}
</div></div>
<div class="price-row"><span>${esc(SRC_LABEL[src])}</span><span><b>${yen(latest(bh)?.price)}</b> ${trendBadge}</span></div>
${c.furima ? `<div class="price-row"><span>フリマ相場</span><span><b>${yen(c.furima.price)}</b> ${chgBadge(changePct(c.hist.furima, 1))}</span></div>
<div class="price-row"><span>出品数</span><b>${c.fstat ? c.fstat.count + "件" : "—"}</b></div>` : ""}
<div class="price-row"><span>買取（フルアヘッド）</span><b>${c.buyFa ? yen(c.buyFa.price) : "—"}</b></div>
<div class="price-row"><span>買取（ゴールデンホビー）</span><b>${c.buyGh ? yen(c.buyGh.price) : "—"}</b></div>
${sparkline(bh)}
${c.judge.key === "none" ? "" : `<div style="margin-top:8px">${judgeBadge(c.judge)}</div>`}
</div>`;
}
// 価格チャート（軸ラベル付き）。series: [{label,color,hist}]
function priceChart(series, { height = 220 } = {}) {
  const all = series.flatMap((s) => s.hist);
  if (!all.length) return "";
  const W = 880, H = height, PL = 74, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  // 記録が当日分しかない系列でも繰り越しの線が引けるよう、その
  // 場合のみ右端を1日分広げる（2026-12-07 アイプリで発生）。
  const needsPad = series.some((s) => {
    const r = s.hist.filter((h) => h.price != null && h.price > 0);
    return r.length && r[0].date >= today;
  });
  const t1 = Math.max(Date.parse(today), t0 + 86400000) + (needsPad ? 86400000 : 0);
  const prices = all.map((h) => h.price).filter((v) => v != null && v > 0);
  if (!prices.length) return "";
  let min = Math.min(...prices), max = Math.max(...prices);
  if (min === max) { min = Math.floor(min * 0.9); max = Math.ceil(max * 1.1) || 1; }
  const pad = (max - min) * 0.08;
  min = Math.max(0, min - pad); max = max + pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (p) => PT + (1 - (p - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#ede9fe"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${yen(Math.round(v))}</text>`;
  }).join("");
  // 描画は「最後に価格が付いた記録を当日まで繰り越し」で行う。
  // 変化日だけ記録する方式では記録1件の系列が1点ポリラインになり
  // 線が見えなくなる事故があった（2026-12-07 社長指摘・比較ページ）。
  // NULL 行は価格なしへの状態変化マーカーで価格の「記録」ではない
  // ため読み飛ばし、実記録点にはドットを打って判読可能にする。
  const lines = series.map((s) => {
    const recs = s.hist.filter((h) => h.price != null && h.price > 0);
    if (!recs.length) return "";
    const chartVal = (d) => {
      let v = null;
      for (const h of s.hist) {
        if (h.date > d) break;
        if (h.price != null) v = h.price;
      }
      return v;
    };
    const dates = dateRange(recs[0].date, recs[0].date >= today ? addDays(today, 1) : today);
    const pts = dates.map((d) => `${x(d).toFixed(1)},${y(chartVal(d)).toFixed(1)}`);
    const dots = recs.map((h) =>
      `<circle cx="${x(h.date).toFixed(1)}" cy="${y(h.price).toFixed(1)}" r="4" fill="${s.color}" stroke="#fff" stroke-width="1.5"/>`);
    return `<polyline points="${pts.join(" ")}" fill="none" stroke="${s.color}" stroke-width="2.5"/>${dots.join("")}`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="価格推移グラフ">
${grid}${lines}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${x(today)}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>
<div class="legend">${series.filter((s) => s.hist.length).map((s) =>
  `<span><span class="sw" style="background:${s.color}"></span>${esc(s.label)}</span>`).join("")}</div>`;
}
// 指数チャート。series: [{date, value}]
function indexChart(series, color = "#7c3aed") {
  const pts0 = series.filter((s) => s.value != null);
  if (!pts0.length) return "";
  const W = 880, H = 240, PL = 56, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  const t1 = Math.max(Date.parse(today), t0 + 86400000);
  let min = Math.min(...pts0.map((s) => s.value));
  let max = Math.max(...pts0.map((s) => s.value));
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.15;
  min -= pad; max += pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (v) => PT + (1 - (v - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#ede9fe"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${v.toFixed(1)}</text>`;
  }).join("");
  const pts = pts0.map((s) => `${x(s.date).toFixed(1)},${y(s.value).toFixed(1)}`);
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="指数推移グラフ">
${grid}
<line x1="${PL}" y1="${y(100)}" x2="${W - PR}" y2="${y(100)}" stroke="#d6d3d1" stroke-dasharray="4 4"/>
<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="2.5"/>
${pts0.map((s) => `<circle cx="${x(s.date).toFixed(1)}" cy="${y(s.value).toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="1.5"/>`).join("")}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${W - PR}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>`;
}

function writePage(relPath, html) {
  const full = path.join(DIST, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, html);
}
const sitemapUrls = [];
function page(relPath, urlPath, title, desc, body, opts = {}) {
  writePage(relPath, layout({ title, desc, path: urlPath, body, ...opts }));
  sitemapUrls.push(urlPath);
}

// ---------- トップ ----------
const byBaseDesc = [...pubs].sort((a, b) =>
  (b.basePrice ?? 0) - (a.basePrice ?? 0));
const byBuyFaDesc = [...pubs].sort((a, b) =>
  (b.buyFa?.price ?? 0) - (a.buyFa?.price ?? 0));
const byBuyGhDesc = [...pubs].sort((a, b) =>
  (b.buyGh?.price ?? 0) - (a.buyGh?.price ?? 0));
// 高騰/下落は符号で分けてから並べる。混在プールの両端を切ると、片方向の
// 該当が8件未満（0件の日は特に）の日に反対向きのカードが混入する
// （2026-12-08 ラブカで社長発見：下落トレンド1位に +20.0% の上昇カード）。
// バッジ（chg1 の符号）と欄の向きが常に一致するよう、選定時点で分離する。
// 週間比での補充（2026-12-08 社長決定）: 前日比だけでは片方向が 0 件に
// なる日があり欄が空くため、前日比で 8 件に足りない分は週間比（chg7）
// から同符号のカードを変動幅順に補充する。chg7 は changePct(hist, 7) で
// 「7日前以前で最も新しい記録価格」と最新価格の比較（履歴が7日に満た
// ないカードは null で対象外）。前日比で載ったカードは重複させない。
// 補充カードはバッジ％を週間比に合わせ、「週間」タグで区別する
// （cardHtml の trend 引数）。選定結果は {c, pct, weekly} の配列。
const TREND_MAX = 8;
// 選定プールは優先順に4つ（2026-12-10 PDCA）: 買取の前日比 → フリマの
// 前日比 → 買取の週間比 → フリマの週間比。「前日比」を系列横断で先に
// 揃え、週間比はその後で補う。フリマ系列のカードには「フリマ」タグを
// 付け（cardHtml の trend 引数）、変動率の出典を明示する。
// 選定結果は {c, pct, weekly, furima} の配列。
function trendPicks(sign) {
  const inSign = (v) => v != null && (sign > 0 ? v > 0.05 : v < -0.05);
  const picks = [];
  const used = new Set();
  const takeFrom = (key, weekly, furima) => {
    const pool = pubs.filter((c) =>
      c.hasImage && hasDispPrice(c) && !used.has(c.code) && inSign(c[key]))
      .sort((a, b) => Math.abs(b[key]) - Math.abs(a[key]));
    for (const c of pool) {
      if (picks.length >= TREND_MAX) break;
      picks.push({ c, pct: c[key], weekly, furima });
      used.add(c.code);
    }
  };
  takeFrom("chg1", false, false);
  takeFrom("fchg1", false, true);
  takeFrom("chg7f", true, false);
  takeFrom("fchg7f", true, true);
  return picks;
}
const risers = trendPicks(1);
const fallers = trendPicks(-1);
// 再発防止ガード: 表示価格の無いカードがトレンドに混入したら警告
// （hasDispPrice フィルタが外れた場合に当日気づくため）。
for (const p of [...risers, ...fallers]) {
  if (!hasDispPrice(p.c)) {
    console.warn(`⚠⚠⚠ [品質ガード] 表示価格なしカードがトレンドに混入: ${p.c.code} ${p.c.name}`);
  }
}
// 空欄パネルの出し分け: 前日比・週間比のどちらかで変動が記録されて
// いれば「ありませんでした」、どちらの変動も無い観測初期だけ案内文。
// フリマ系列の変動も含める（買取だけ見るとアイプリでは常に空になる）。
const anyTrendMove = pubs.some((c) => c.hasImage &&
  ((c.chg1 != null && Math.abs(c.chg1) > 0.05) ||
   (c.chg7f != null && Math.abs(c.chg7f) > 0.05) ||
   (c.fchg1 != null && Math.abs(c.fchg1) > 0.05) ||
   (c.fchg7f != null && Math.abs(c.fchg7f) > 0.05)));
// 価格変化が一度でも記録されたか（プレースホルダ文の出し分け用）。
// 変化の記録があるのに「記録され次第表示します」と出すのは誤り
// （2026-12-10 社長指摘）。anyTrendMove が false でも、記録自体は
// 存在するケース（変動が相殺されて現在値が開始時点と同水準等）を
// 拾うため、履歴そのものを見る。フリマ履歴も対象にする。
const anyRecordedChange = pubs.some((c) => {
  const varied = (hist) => {
    const prices = hist.filter((h) => h.price != null && h.price > 0)
      .map((h) => h.price);
    return prices.length > 1 &&
      Math.min(...prices) !== Math.max(...prices);
  };
  return varied(baseHist(c)) || varied(c.hist.furima);
});
// 再発防止ガード: 履歴が2日以上あり価格変化の記録も存在するのに、
// トレンドが両方向とも空なら生成ロジック側の異常として警告する。
if (recordDays >= 2 && anyRecordedChange &&
    risers.length === 0 && fallers.length === 0) {
  console.warn("⚠⚠⚠ [品質ガード] 価格変化の記録があるのに高騰・下落トレンドが両方とも空です（トレンド生成ロジックの異常の可能性）");
}

const newest = [...pubs].filter((c) => c.hasImage).sort((a, b) =>
  b.first_seen.localeCompare(a.first_seen) ||
  (b.basePrice ?? 0) - (a.basePrice ?? 0)).slice(0, 8);
const faCovered = pubs.filter((c) => c.buyFa).length;
const furimaCovered = pubs.filter((c) => c.furima).length;
const indexChg = indexNow && indexPrev?.value
  ? (indexNow.value - indexPrev.value) / indexPrev.value * 100 : null;

// ---------- 姉妹サイト相互リンク（2026-12-08 社長指示で新設） ----------
// リンクはメニュー（navHtml）にのみ置く（2026-12-08 社長指示で本文の
// カード枠は廃止。姉妹サイトが今後増えていくため）。
// 姉妹観測所＋本家ブログ「黒うさぎの秘密のアトリエ」＋「ポイ活ラボ」。AIブログは対象外。
const SISTER_SITES = [
  { key: "rabuka", name: "ラブカ買取＆販売価格観測所", url: "https://rabuka.kurousagi-investor.com/", desc: "ラブライブ！カードゲーム（ラブカ）の販売価格・買取目安を毎日記録" },
  { key: "horoka", name: "ホロカ買取＆販売価格観測所", url: "https://horoka.kurousagi-investor.com/", desc: "ホロライブ オフィシャルカードゲーム（ホロカ）の販売価格・買取目安を毎日記録" },
  { key: "aikatsu", name: "アイカツカード買取＆相場観測所", url: "https://aikatsu.kurousagi-investor.com/", desc: "アイカツカードのフリマ相場・買取価格を毎日記録" },
  { key: "aipri", name: "アイプリ買取＆販売価格観測所", url: "https://aipri.kurousagi-investor.com/", desc: "アイプリカードの買取価格・フリマ相場を毎日記録" },
  { key: "honke", name: "黒うさぎの秘密のアトリエ", url: "https://kurousagi-investor.com/", desc: "運営者の本家ブログ。資産運用とセミリタイアの記録" },
  { key: "poikatsu", name: "ポイ活ラボ", url: "https://poikatsu-lab.blog/", desc: "ポイ活のお得な紹介プログラムを横断比較するサイト" },
];


// ---------- クライアント用データ ----------
const clientData = {
  generated: today,
  cards: pubs.map((c) => ({
    code: c.code, name: c.name, rarity: c.rarity || "—",
    cardCode: c.card_code,
    parallel: c.parallel ? 1 : 0, variant: c.variant || "",
    img: c.image_url ?? null,
    series: c.series_name, seriesKey: c.series,
    base: c.basePrice || null,
    baseLabel: SRC_LABEL[baseSrc(c)],
    buyFa: c.buyFa?.price ?? null, buyGh: c.buyGh?.price ?? null,
    furima: c.furima?.price ?? null,
    chg1: c.chg1, chg7: c.chg7, chg30: c.chg30,
    // key="none"（価格未取得）のラベルはクライアントへも渡さない
    judgeKey: c.judge.key, judgeLabel: c.judge.key === "none" ? "" : c.judge.label,
    url: `/card/${slug(c.code)}/`,
    hist: baseHist(c).map((h) => [h.date, h.price]),
  })),
};
const CARDS_DATA_JS =
  "window.AIPRI_DATA = " + JSON.stringify(clientData) + ";\n";
const DATA_V = assetVer(CARDS_DATA_JS);

page("index.html", "/", "",
  `アイプリカード（ひみつのアイプリ）の買取価格・相場を毎日記録。収録${pubs.length}種、価格指数・高騰下落ランキング・買い時判定。`,
  `<div class="hero-panel">
<h1>アイプリカードの相場を、ひと目でチェック</h1>
<p>『ひみつのアイプリ』のカードについて、ショップの買取価格を毎日記録し、価格の推移・高騰下落トレンド・買い時をカード別に確認できます。記録は${firstDate}開始、現在${recordDays}日分です。</p>
<div class="stats">
<div class="stat"><div class="num">${pubs.length.toLocaleString()}</div><div class="label">収録カード（種）</div></div>
<div class="stat"><div class="num">${faCovered.toLocaleString()}</div><div class="label">フルアヘッド買取が立ったカード（種）</div></div>
<div class="stat"><div class="num">${furimaCovered.toLocaleString()}</div><div class="label">フリマ相場が立ったカード（種）</div></div>
<div class="stat"><div class="num">${todayStored.toLocaleString()}</div><div class="label">本日の変動記録（件）</div></div>
<div class="stat"><div class="num">${indexNow ? indexNow.value.toFixed(2) : "—"}</div><div class="label">アイプリ指数 ${chgBadge(indexChg)}</div></div>
<div class="stat"><div class="num">${recordDays}日</div><div class="label">観測日数（更新中）</div></div>
</div>
</div>

<h2>高額ランキング（買取価格）</h2>
<div class="cards">${byBaseDesc.filter((c) => c.hasImage).slice(0, 12).map((c, i) => cardHtml(c, i + 1, "thumb-l")).join("")}</div>
<p><a href="/ranking/">高額ランキングをもっと見る →</a>　<a href="/all-card/">カード一覧で探す →</a></p>

<h2>高騰トレンド（${risers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${risers.length
    ? `<div class="cards">${risers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が上昇したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します（高騰・下落は履歴2日目以降に有効化）。`}</div>`}

<h2>下落トレンド（${fallers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${fallers.length
    ? `<div class="cards">${fallers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が下落したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します。`}</div>`}

<h2>新着収録カード<a class="more-link" href="/all-card/">もっと見る</a></h2>
<div class="hscroll hscroll-cards">${newest.map((c) => cardHtml(c)).join("")}</div>

<h2>シリーズから探す<a class="more-link" href="/series/">もっと見る</a></h2>
<div class="hscroll hscroll-packs">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>

<h2>レアリティから探す<a class="more-link" href="/rarity/">もっと見る</a></h2>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>
${(RAKUTEN_GOODS.items || []).length ? `<h2>アイプリ関連商品</h2>
<div class="hscroll hscroll-goods">${(RAKUTEN_GOODS.items || []).map((g) => goodsHtml(g)).join("")}</div>` : ""}`,
  { active: "home", topPage: true });

// ---------- カード一覧 ----------
page("all-card/index.html", "/all-card/", "アイプリカード一覧｜カードの値段・買取価格・相場",
  `アイプリカード収録${pubs.length}種の買取価格一覧。検索・シリーズ/レアリティ絞り込み・価格/変動率ソート。`,
  `<h1>カード一覧</h1>
<p class="muted">買取表に載る${pubs.length}種を収録。価格は${today}時点の記録です。</p>
<div class="controls">
<input type="search" id="q" placeholder="カード名・型番で検索（例：ポッピンハートバズリウム / AP1-001）" aria-label="カード検索">
<select id="pack" aria-label="シリーズで絞り込み"><option value="">すべてのシリーズ</option>${seriesList.map((p) =>
  `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join("")}</select>
<select id="rarity" aria-label="レアリティで絞り込み"><option value="">すべてのレアリティ</option>${rarityList.map(([r]) =>
  `<option value="${esc(r)}">${esc(r)}</option>`).join("")}</select>
<select id="sort" aria-label="並び替え">
<option value="base-desc">基準価格が高い順</option>
<option value="base-asc">基準価格が安い順</option>
<option value="fa-desc">買取（フルアヘッド）が高い順</option>
<option value="gh-desc">買取（ゴールデンホビー）が高い順</option>
<option value="chg-desc">変動率（前日比）が高い順</option>
<option value="chg-asc">変動率（前日比）が低い順</option>
<option value="name">名前順</option>
</select>
</div>
<p class="muted" id="count"></p>
<div class="cards" id="results"></div>
<p style="text-align:center;margin-top:18px"><button class="btn ghost" id="more" type="button">もっと見る</button></p>
<details style="margin-top:24px"><summary>収録カード全${pubs.length}種のリンク一覧</summary>
<ul>${[...pubs].sort((a, b) => a.name.localeCompare(b.name, "ja")).map((c) =>
  `<li><a href="/card/${slug(c.code)}/">${esc(c.name)}（${esc(c.card_code)}）の値段・買取価格</a></li>`).join("")}</ul>
</details>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
  var DATA = window.AIPRI_DATA.cards;
  var q = document.getElementById('q'), pack = document.getElementById('pack'),
      rarity = document.getElementById('rarity'), sort = document.getElementById('sort'),
      results = document.getElementById('results'), count = document.getElementById('count'),
      more = document.getElementById('more');
  var shown = 60, current = DATA;
  function yen(n){ return n==null ? '—' : '¥' + n.toLocaleString('ja-JP'); }
  function chg(p){
    if (p==null) return '';
    var cls = p>0.05?'up':p<-0.05?'down':'flat';
    var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
    return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
  }
  function spark(hist){
    if (!hist || hist.length<2) return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><line x1="2" y1="20" x2="198" y2="20" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>';
    var vals = hist.map(function(h){return h[1];});
    var min = Math.min.apply(null,vals), max = Math.max.apply(null,vals), span = (max-min)||1;
    var pts = vals.map(function(v,i){ return (2+i/(vals.length-1)*196).toFixed(1)+','+(37-(v-min)/span*34).toFixed(1); }).join(' ');
    return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><polyline points="'+pts+'" fill="none" stroke="#8b5cf6" stroke-width="2"/></svg>';
  }
  function thumb(c){
    return c.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+c.img+'" alt="'+String((c.name||'')+' '+(c.cardCode||c.code||'')+' '+(c.rarity||'')+(c.parallel?' パラレル':'')+(c.variant?' '+c.variant:'')+' カード画像').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" loading="lazy" decoding="async">'
                 : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
  }
  function render(){
    count.textContent = current.length + '件';
    results.innerHTML = current.slice(0, shown).map(function(c){
      return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
      '<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
      '<div class="code">'+c.cardCode+'</div>' +
      '<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.series+'</span></div></div>' +
      '<div class="price-row"><span>'+c.baseLabel+'</span><span><b>'+yen(c.base)+'</b> '+(c.base==null?'':chg(c.chg1))+'</span></div>' +
      '<div class="price-row"><span>買取（フルアヘッド）</span><b>'+yen(c.buyFa)+'</b></div>' +
      '<div class="price-row"><span>買取（ゴールデンホビー）</span><b>'+yen(c.buyGh)+'</b></div>' +
      spark(c.hist) +
      (c.judgeKey==='none' ? '' : '<div style="margin-top:8px"><span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span></div>')+'</div>';
    }).join('');
    more.style.display = current.length > shown ? '' : 'none';
  }
  function apply(){
    function norm(v){ return String(v||'').toLowerCase().replace(/[\\s\u3000]+/g,''); }
    var s = norm(q.value);
    current = DATA.filter(function(c){
      if (pack.value && c.seriesKey !== pack.value) return false;
      if (rarity.value && c.rarity !== rarity.value) return false;
      if (s && norm(c.name).indexOf(s)<0 && norm(c.cardCode).indexOf(s)<0 &&
          norm(c.rarity)!==s && norm(c.series).indexOf(s)<0) return false;
      return true;
    });
    var key = sort.value;
    current.sort(function(a,b){
      if (key==='base-desc') return (b.base??-1)-(a.base??-1);
      if (key==='base-asc') return (a.base??1e12)-(b.base??1e12);
      if (key==='fa-desc') return (b.buyFa??-1)-(a.buyFa??-1);
      if (key==='gh-desc') return (b.buyGh??-1)-(a.buyGh??-1);
      if (key==='chg-desc') return (b.chg1??-1e9)-(a.chg1??-1e9);
      if (key==='chg-asc') return (a.chg1??1e9)-(b.chg1??1e9);
      return a.name.localeCompare(b.name,'ja');
    });
    shown = 60;
    render();
  }
  [q,pack,rarity,sort].forEach(function(el){ el.addEventListener('input', apply); el.addEventListener('change', apply); });
  more.addEventListener('click', function(){ shown += 60; render(); });
  apply();
})();
</script>`,
  { active: "all" });

// ---------- 指数 ----------

// 入れ替え履歴・市況解説（データから自動生成）:
// 組み入れ日ごとに指数値・変化・1位交代・新規組み入れ上位・除外を出す。
function indexHistoryHtml(priceLabel) {
  const fmtChg = (cur, past) => {
    if (cur == null || past == null || past === 0) return "—";
    const pt = cur - past;
    const pct = pt / past * 100;
    const sign = pt > 0 ? "+" : "";
    return `${sign}${pt.toFixed(2)}（${sign}${pct.toFixed(1)}%）`;
  };
  const cardLink = (m) => `<a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a>（${yen(m.basePrice)}）`;
  const entries = indexSegments.map((seg, i) => {
    const prev = i > 0 ? indexSegments[i - 1] : null;
    const total = seg.members.reduce((sum, m) => sum + m.basePrice, 0);
    const value = indexDivisor > 0 ? Math.round(total / indexDivisor * 10000) / 100 : null;
    const seriesIdx = indexSeries.findIndex((s) => s.date === seg.start);
    const prevDayValue = seriesIdx > 0 ? indexSeries[seriesIdx - 1].value : null;
    const prevTotal = prev ? prev.members.reduce((sum, m) => sum + m.basePrice, 0) : null;
    const prevValue = prev && indexDivisor > 0 ? Math.round(prevTotal / indexDivisor * 10000) / 100 : null;
    const top = seg.members[0] || null;
    const prevTop = prev ? (prev.members[0] || null) : null;
    const prevCodes = new Set(prev ? prev.members.map((m) => m.card.code) : []);
    const codes = new Set(seg.members.map((m) => m.card.code));
    const entrants = prev ? seg.members.filter((m) => !prevCodes.has(m.card.code)) : seg.members.slice();
    const excluded = prev ? prev.members.filter((m) => !codes.has(m.card.code)) : [];
    let commentary;
    if (!prev) {
      commentary = `初回組み入れ。基準日の上位${seg.members.length}枚の総額${yen(total)}を除数として固定した。1位は${top ? esc(top.card.name) : "—"}（${top ? yen(top.basePrice) : "—"}）。`;
    } else {
      const parts = [];
      if (top && prevTop && top.card.code !== prevTop.card.code) {
        let tenure = 0;
        for (let j = i - 1; j >= 0; j--) {
          const t = indexSegments[j].members[0];
          if (t && t.card.code === prevTop.card.code) tenure++;
          else break;
        }
        parts.push(tenure >= 2
          ? `今回は長らく1位だった${esc(prevTop.card.name)}を${esc(top.card.name)}が超えた。`
          : `今回は前回1位だった${esc(prevTop.card.name)}を${esc(top.card.name)}が超えた。`);
      } else if (top) {
        parts.push(`1位は${esc(top.card.name)}が維持した。`);
      }
      if (prevDayValue != null && value != null) {
        parts.push(`入れ替え前日の指数${prevDayValue.toFixed(2)}から${value.toFixed(2)}へ${fmtChg(value, prevDayValue)}動いた。組み入れ総額は${yen(total)}で、除数は基準日の総額${yen(indexDivisor)}のまま固定しているため、総額の増減がそのまま指数に表れる。`);
      }
      parts.push(`新規組み入れ${entrants.length}種、除外${excluded.length}種。`);
      commentary = parts.join("");
    }
    return { seg, prev, total, value, prevDayValue, prevValue, entrants, excluded, commentary };
  });
  const rows = entries.slice().reverse().map((e) => `<div class="panel" style="margin-top:12px">
<h3>${e.seg.start}組み入れ</h3>
<p>指数値 <b>${e.value != null ? e.value.toFixed(2) : "—"}</b>（入れ替え前日比 ${fmtChg(e.value, e.prevDayValue)}／前回組み入れ時比 ${fmtChg(e.value, e.prevValue)}）</p>
<p>${e.commentary}</p>
<p><b>新規組み入れ上位：</b>${e.entrants.length ? e.entrants.slice(0, 5).map(cardLink).join("、") : "なし"}</p>
<p><b>除外されたカード：</b>${e.excluded.length ? e.excluded.slice(0, 5).map(cardLink).join("、") : "なし"}</p>
</div>`).join("\n");
  return `<h2>入れ替え履歴・市況解説</h2>
<p class="muted">組み入れのたびに、指数が跳ねた理由が分かるよう、組み入れ日・指数値・前回からの変化・1位の交代・新規組み入れ上位・除外されたカードを価格データから自動生成しています（${priceLabel}基準）。</p>
${rows}`;
}

function indexStats(series) {
  const vals = series.filter((s) => s.value != null);
  if (!vals.length) return "";
  const cur = vals[vals.length - 1].value;
  const chg = (days) => {
    const past = vals.filter((s) => s.date <= addDays(today, -days)).pop();
    if (!past || vals[0].date > addDays(today, -days)) return null;
    return (cur - past.value) / past.value * 100;
  };
  return `<div class="stats">
<div class="stat"><div class="num">${cur.toFixed(2)}</div><div class="label">現在値（${today}）</div></div>
<div class="stat"><div class="num">${chgBadge(chg(1)) || "—"}</div><div class="label">前日比</div></div>
<div class="stat"><div class="num">${chgBadge(chg(7)) || "—"}</div><div class="label">7日変動</div></div>
<div class="stat"><div class="num">${chgBadge(chg(30)) || "—"}</div><div class="label">30日変動</div></div>
</div>`;
}

page("chart-index/index.html", "/chart-index/", "アイプリカード指数｜カード価格指数・相場の動き",
  `アイプリカードの買取価格上位${INDEX_SIZE}種の価格指数。組み入れは毎週月曜、指数は毎日更新。除数は基準日の総額で固定。基準日${firstDate}=100。`,
  `<h1>アイプリ指数</h1>
<p class="muted">除数は基準日の総額で固定、組み入れは毎週更新、指数は毎日更新します。在庫切れで当日価格が取れないカードも、直近価格で組み入れ判定と総額計算に入れます（価格が一度も取れていないカードだけ除外）。組み入れ（構成銘柄の入れ替え）は毎週月曜にその時点の買取価格上位${indexMembers.length}種へ更新し、指数値は「現在の組み入れ${indexMembers.length}枚の総額 ÷ 基準日（${firstDate}）の上位${INDEX_SIZE}枚の総額 × 100」で計算します。基準日＝100、除数（基準日の総額）は${yen(indexDivisor)}で固定し、現在は${indexSegmentStart}組み入れ分です。<a href="/chart-index/about/">指数の定義・計算方法 →</a></p>
${indexStats(indexSeries)}
<div class="panel" style="margin-top:16px">${indexChart(indexSeries)}</div>
${indexHistoryHtml("買取価格")}
<h2>構成銘柄（${indexSegmentStart}組み入れ・買取価格上位${indexMembers.length}種）</h2>
<table><tr><th>カード</th><th>レアリティ</th><th>組み入れ日価格</th><th>現在価格</th><th>価格比</th></tr>
${indexMembers.map((m) => {
    const cur = valueAt(m.hist, today);
    const ratio = cur != null && cur > 0 ? cur / m.basePrice : null;
    return `<tr><td><a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a><div class="code small muted">${esc(m.card.card_code)}</div></td><td>${esc(m.card.rarity || "—")}</td><td>${yen(m.basePrice)}</td><td>${yen(cur)}</td><td>${ratio != null ? (ratio * 100).toFixed(1) : "—"}</td></tr>`;
  }).join("")}
</table>`,
  { active: "index" });

page("chart-index/about/index.html", "/chart-index/about/", "指数の説明",
  "アイプリ指数の定義・計算方法・構成銘柄の選定基準。",
  `<h1>指数の説明</h1>
<h2>アイプリ指数とは</h2>
<p>アイプリ指数は、アイプリカードの高額カード全体の相場の動きをひとつの数字で表すための価格指数です。基準日（観測開始日の${firstDate}）を100とし、その後の価格変動を表します。</p>
<h2>計算方法</h2>
<ul>
<li><b>構成銘柄</b>：毎週月曜に、その時点で買取価格が記録されたカードのうち、価格上位${INDEX_SIZE}種へ入れ替えます。組み入れ日に価格が無いカードは構成に入れません。</li>
<li><b>指数値</b>：現在の組み入れ${INDEX_SIZE}枚の総額 ÷ 基準日の上位${INDEX_SIZE}枚の総額 × 100 です。除数は基準日の総額で固定、組み入れは毎週更新、指数は毎日更新します。在庫切れで当日価格が取れないカードも、直近価格で組み入れ判定と総額計算に入れます（価格が一度も取れていないカードだけ除外）。基準日（${firstDate}）の総額${yen(indexDivisor)}を除数として固定し、銘柄入れ替えの際も除数は調整しません。そのため、入れ替えで組み入れ銘柄の総額が基準日の2倍になれば、指数は200になります。</li>
<li><b>価格の扱い</b>：価格は買取価格（フルアヘッド買取を優先し、無いカードはゴールデンホビー買取）を使います。価格は変化した日だけ記録するため、記録の無い日は前回記録の価格をその日の価格として扱います。</li>
<li><b>更新</b>：組み入れは毎週月曜、指数値は毎日更新します（1日1回、価格記録と同時に再計算）。除数は基準日の総額で固定です。在庫切れでも直近価格で計算します。</li>
</ul>
<h2>注意</h2>
<p>指数は相場の方向感をつかむための目安です。個別カードの売買判断は、各カードページの価格推移と買い時判定をあわせてご覧ください。価格データの出典は<a href="/about/">このサイトについて</a>をご覧ください。</p>`,
  { active: "index" });

// ---------- ポートフォリオ（旧マイリスト。URL /mylist/ と保存キーは互換維持） ----------
page("mylist/index.html", "/mylist/", "ポートフォリオ",
"気になるアイプリカードを登録して価格と合計をまとめてチェック。",
`<h1>ポートフォリオ</h1>
<p class="muted">カードページの「ポートフォリオに追加」で登録したカードをここでまとめて確認できます。登録内容はこの端末のブラウザ内にだけ保存されます。</p>
<div id="totals" class="panel" style="display:none"></div>
<div id="undo" class="panel" style="display:none"></div>
<div id="empty" class="panel muted" style="display:none">まだ登録がありません。<a href="/all-card/">カード一覧</a>から気になるカードを追加してください。</div>
<div id="sortbar" style="display:none;margin:14px 0 10px;align-items:center;gap:8px;flex-wrap:wrap">
<label for="sort-select"><b>並び替え</b></label>
<select id="sort-select" style="padding:8px 10px;font-size:16px;border:1px solid #ddd6c4;border-radius:10px;background:#fff">
<option value="registered">登録順</option>
<option value="sell-desc">販売価格が高い順</option>
<option value="sell-asc">販売価格が低い順</option>
<option value="buy-desc">買取価格が高い順</option>
<option value="buy-asc">買取価格が低い順</option>
</select>
</div>
<div class="cards" id="results"></div>
<div class="panel" style="margin-top:14px">
<p style="margin:0 0 6px"><b>共有・引き継ぎ用URL</b></p>
<p class="muted small" style="margin:0 0 8px">登録リストはこの端末のブラウザ内に保存されます。下のURLをブックマークやメモに残しておくと、ブラウザや端末を変えても、そのURLを開くだけで今のリストを復元できます。</p>
<input type="text" id="share-url" readonly value="" style="width:100%;box-sizing:border-box;padding:8px">
</div>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
var cards = {}; window.AIPRI_DATA.cards.forEach(function(c){ cards[c.code]=c;});
// 引き継ぎURL（?c=コード列）で開かれたら、そのリストを現在のブラウザへ
// 復元する（2026-12-22 社長指示でラブカから横展開。ラブカは2026-12-10実装）。
// 保存キーは app.js の KEY（aipri-mylist）と一致させること。
// 復元後はパラメータを消し、再読み込みで再適用されないようにする。
try {
  if (typeof location !== 'undefined' && location.search) {
    var cm = /[?&]c=([^&]*)/.exec(location.search);
    if (cm) {
      var restored = decodeURIComponent(cm[1]).split(',').filter(function(x){ return cards[x] || boxes[x]; });
      try { localStorage.setItem('aipri-mylist', JSON.stringify(restored)); } catch(e) {}
      if (typeof history !== 'undefined' && history.replaceState) history.replaceState(null, '', location.pathname);
    }
  }
} catch(e) {}
var lastRemoved = null;
var results = document.getElementById('results'), empty = document.getElementById('empty');
// 並び替え（2026-12-20 社長指摘でラブカから横展開。ラブカは2026-12-13実装）：
// 登録順（従来）を残し、販売価格・買取価格の高額順／低額順を選べる。
// 選択は端末内に保存する。価格が無いものは方向によらず最後に置き、
// 同額は登録順を保つ。
var SORT_KEY = 'aipri-mylist-sort';
var sortMode = 'registered';
try { sortMode = localStorage.getItem(SORT_KEY) || 'registered'; } catch(e) {}
if (['registered','sell-desc','sell-asc','buy-desc','buy-asc'].indexOf(sortMode) < 0) sortMode = 'registered';
var sortSelect = document.getElementById('sort-select');
if (sortSelect) {
sortSelect.value = sortMode;
sortSelect.addEventListener('change', function(){
sortMode = sortSelect.value;
try { localStorage.setItem(SORT_KEY, sortMode); } catch(e) {}
render();
});
}
function priceOf(code, kind){
var c = cards[code];
if (!c) return null;
if (kind === 'buy') return c.buyFa != null ? c.buyFa : c.buyGh;
return c.base;
}
function sortedList(list){
if (sortMode === 'registered') return list;
var kind = sortMode.indexOf('buy') === 0 ? 'buy' : 'sell';
var dir = sortMode.slice(-4) === 'desc' ? -1 : 1;
return list.map(function(code, i){ return { code: code, i: i, p: priceOf(code, kind) }; })
.sort(function(a, b){
if (a.p == null && b.p == null) return a.i - b.i;
if (a.p == null) return 1;
if (b.p == null) return -1;
return a.p !== b.p ? (a.p - b.p) * dir : a.i - b.i;
}).map(function(x){ return x.code; });
}
function yen(n){ return n==null? '—': '¥' + n.toLocaleString('ja-JP');}
function chg(p){
if (p==null) return '';
var cls = p>0.05?'up':p<-0.05?'down':'flat';
var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
}
function thumb(x){
return x.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+x.img+'" alt="'+String((x.name||'')+' '+(x.cardCode||x.code||'')+' '+(x.rarity||'')+(x.parallel?' パラレル':'')+(x.variant?' '+x.variant:'')+' カード画像').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" loading="lazy" decoding="async">'
             : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
}
function render(){
var list = window.AipriMylist.list();
empty.style.display = list.length? 'none': '';
// 合計表示（2026-12-08 社長指示）：販売価格は当サイトの販売側表示である
// フリマ相場、買取価格は基準価格と同じ優先順位（フルアヘッド買取
// → ゴールデンホビー買取）。価格が無いカードは合計に含めず件数を注記。
var totals = document.getElementById('totals');
if (totals) {
var sellSum = 0, buySum = 0, sellMiss = 0, buyMiss = 0;
list.forEach(function(code){
var c = cards[code];
if (!c) return;
if (c.furima != null) sellSum += c.furima; else sellMiss++;
var buy = c.buyFa != null ? c.buyFa : c.buyGh;
if (buy != null) buySum += buy; else buyMiss++;
});
totals.style.display = list.length? '': 'none';
var note = '登録 ' + list.length + ' 件の合計です。';
var miss = [];
if (sellMiss) miss.push('販売価格なし ' + sellMiss + ' 件');
if (buyMiss) miss.push('買取価格なし ' + buyMiss + ' 件');
if (miss.length) note += '（' + miss.join('・') + ' は合計に含めていません）';
totals.innerHTML = '<div class="price-row"><span>販売価格の合計（フリマ相場）</span><b>' + yen(sellSum) + '</b></div>' +
'<div class="price-row"><span>買取価格の合計</span><b>' + yen(buySum) + '</b></div>' +
'<p class="muted small" style="margin:6px 0 0">' + note + '</p>';
}
// 引き継ぎURLは現在のリスト内容で常に更新する
var shareInput = document.getElementById('share-url');
if (shareInput && typeof location !== 'undefined') {
shareInput.value = location.origin + '/mylist/?c=' + list.map(function(x){ return encodeURIComponent(x); }).join(',');
}
// 「外す」の誤操作対策：削除直後は「元に戻す」を出す（確認ダイアログで
// 作業を止めない形。2026-12-22 社長指示でラブカから横展開）
var undo = document.getElementById('undo');
if (undo) {
if (lastRemoved && list.indexOf(lastRemoved) < 0) {
var removedName = (cards[lastRemoved] && cards[lastRemoved].name) || (boxes[lastRemoved] && boxes[lastRemoved].name) || lastRemoved;
undo.style.display = '';
undo.innerHTML = '「' + removedName + '」を外しました。<button class="btn ghost" type="button" data-undo="1" style="padding:4px 12px;font-size:12px;margin-left:8px">元に戻す</button>';
var undoBtns = undo.querySelectorAll('[data-undo]');
if (undoBtns.length) undoBtns[0].addEventListener('click', function(){
window.AipriMylist.toggle(lastRemoved);
lastRemoved = null;
render();
});
} else {
undo.style.display = 'none';
undo.innerHTML = '';
}
}
var sortbar = document.getElementById('sortbar');
if (sortbar) sortbar.style.display = list.length > 1 ? 'flex' : 'none';
results.innerHTML = sortedList(list).map(function(code){
var c = cards[code];
if (!c) return '';
return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
'<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
'<div class="code">'+c.cardCode+'</div>' +
'<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.series+'</span></div></div>' +
'<div class="price-row"><span>'+c.baseLabel+'</span><span><b>'+yen(c.base)+'</b> '+(c.base==null?'':chg(c.chg1))+'</span></div>' +
'<div class="price-row"><span>買取（フルアヘッド）</span><b>'+yen(c.buyFa)+'</b></div>' +
'<div class="price-row"><span>買取（ゴールデンホビー）</span><b>'+yen(c.buyGh)+'</b></div>' +
'<div style="margin-top:8px">'+(c.judgeKey==='none'?'':'<span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span> ') +
'<button class="btn ghost" type="button" data-remove="'+code+'" style="padding:4px 12px;font-size:12px">外す</button></div></div>';
}).join('');
results.querySelectorAll('[data-remove]').forEach(function(btn){
btn.addEventListener('click', function(){
lastRemoved = btn.getAttribute('data-remove');
window.AipriMylist.toggle(lastRemoved);
render();
});
});
}
// app.js（AipriMylist の定義）はレイアウト末尾で読み込まれるため、
// 初回描画は DOMContentLoaded まで遅延させる（実行順バグ修正 2026-12-07）。
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
else render();
})();
</script>`,
{ active: "mylist"});

// 関連カード内部リンク（2026-12-12 社長指示）: カード詳細ページから
// 同じキャラクター名・同じカード名のカード、同じ型番系（パラレル等の
// 仕様違い）、名前包含（例: グレイモン⊂メタルグレイモン）、同じ弾・
// 同じレアリティのカードへ内部リンクを張り、クロールとインデックスを
// 助ける。リンク先は公開カード（pubs）のみで、実在するページだけを指す。
// 同弾・同レアリティ枠は型番順の近傍を選ぶことで、人気カードへの集中
// ではなく全カードページへ被リンクが分散する形にする。
let relatedIndex = null;
function relatedCardsHtml(c) {
  const coreName = (name) => String(name ?? "").normalize("NFKC")
    .replace(/[（(][^）)]*[）)]/g, "").replace(/【[^】]*】/g, "")
    .replace(/\s+/g, "").trim();
  const PAREN_STOP = new Set(["サイン", "パラレル", "EX", "通常", "特典"]);
  const parenName = (name) => {
    const m = String(name ?? "").normalize("NFKC").match(/[（(]([^）)]+)[）)]/);
    const v = m ? m[1].replace(/\s+/g, "") : "";
    return PAREN_STOP.has(v) ? "" : v;
  };
  const setKey = (x) => x.pack_key ?? x.series ?? x.set_code ?? x.product ?? "";
  const variantKey = (x) => x.base_code ?? x.card_code ?? "";
  if (!relatedIndex) {
    const byCore = new Map(), byParen = new Map(), byVariant = new Map(),
      bySetRarity = new Map(), bySet = new Map(), coreSet = new Set();
    const push = (map, key, x) => {
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(x);
    };
    for (const x of pubs) {
      x._core = coreName(x.name);
      x._paren = parenName(x.name);
      push(byCore, x._core, x);
      push(byParen, x._paren, x);
      push(byVariant, variantKey(x), x);
      push(bySetRarity, `${setKey(x)}|${x.rarity ?? ""}`, x);
      push(bySet, setKey(x), x);
      if (x._core.length >= 3) coreSet.add(x._core);
    }
    const byCodeSort = (a, b) => String(a.code).localeCompare(String(b.code));
    for (const map of [byCore, byParen, byVariant, bySetRarity, bySet])
      for (const list of map.values()) list.sort(byCodeSort);
    const contains = new Map();
    const coreList = [...coreSet];
    for (const core of coreList) {
      const hits = coreList
        .filter((o) => o !== core && (o.includes(core) || core.includes(o)))
        .sort((a, b) => Math.abs(a.length - core.length) -
          Math.abs(b.length - core.length));
      if (hits.length) contains.set(core, hits.slice(0, 12));
    }
    relatedIndex = { byCore, byParen, byVariant, bySetRarity, bySet, contains };
  }
  const idx = relatedIndex;
  const picked = [], seen = new Set([c.code]);
  const takeNeighbors = (list, max) => {
    if (!list || list.length < 2) return;
    const pos = list.findIndex((x) => x.code === c.code);
    const order = [];
    if (pos < 0) order.push(...list);
    else for (let d = 1; d < list.length; d++) {
      order.push(list[(pos + d) % list.length]);
      if (d < list.length - d)
        order.push(list[(pos - d + list.length) % list.length]);
    }
    let added = 0;
    for (const x of order) {
      if (added >= max || picked.length >= 8) break;
      if (seen.has(x.code)) continue;
      seen.add(x.code);
      picked.push(x);
      added++;
    }
  };
  takeNeighbors(idx.byVariant.get(variantKey(c)), 4);
  takeNeighbors(idx.byCore.get(c._core), 6);
  if (c._paren && c._paren.length >= 2)
    takeNeighbors(idx.byParen.get(c._paren), 4);
  for (const other of idx.contains.get(c._core) ?? []) {
    if (picked.length >= 8) break;
    takeNeighbors(idx.byCore.get(other), 2);
  }
  takeNeighbors(idx.bySetRarity.get(`${setKey(c)}|${c.rarity ?? ""}`), 8);
  takeNeighbors(idx.bySet.get(setKey(c)), 8);
  if (!picked.length) return "";
  const sameName = c._core && (idx.byCore.get(c._core)?.length ?? 0) > 1;
  const label = sameName ? `${esc(c._core)}の関連カード` : "関連カード";
  return `<h2>${label}</h2>\n<div class="cards">${picked.map((x) =>
    cardHtml(x)).join("")}</div>\n`;
}

// ---------- カード個別 ----------
for (const c of pubs) {
const j = c.judge;
const bh = baseHist(c);
const prices = bh.map((h) => h.price).filter((p) => p != null && p > 0); // ¥0/価格なし記録を統計に入れない
const metaParts = [];
if (c.hasFurima && c.furima?.price > 0 && c.fstat?.count > 0) metaParts.push(`フリマ相場は${yen(c.furima.price)}（${c.furima.date}記録）`);
const metaBuy = [c.buyFa, c.buyGh].filter((r) => r?.price > 0).sort((a, b) => b.price - a.price)[0] ?? null;
if (metaBuy) metaParts.push(`買取価格は${yen(metaBuy.price)}（${metaBuy.date}記録）`);
const metaDesc = metaParts.length
  ? `${c.name}（${c.card_code}）の値段・相場。${metaParts.join("、")}。価格推移と買い時判定、関連カードも掲載。`
  : `${c.name}（${c.card_code}）の${c.hasFurima ? "フリマ相場・" : ""}買取価格と価格推移、買い時判定。`;
page(`card/${slug(c.code)}/index.html`, `/card/${slug(c.code)}/`,
`${c.name}（${c.card_code}）の買取価格・フリマ相場`,
metaDesc,
`<h1>${esc(c.name)}</h1>
<p>${chipsHtml(c)}
<span class="chip">${esc(c.card_code)}</span>${c.part ? `<span class="chip">${esc(c.part)}</span>` : ""}</p>
<p>${thumbHtml(c, "card-photo")}</p>
<div class="grid2">
${c.hasFurima ? `<div class="card"><div class="muted">フリマ相場（Yahoo!フリマ中央値）</div>
<div class="big-price">${c.furima ? yen(c.furima.price) : "—"}</div>
<div class="muted small">${c.fstat ? `平均 ${yen(c.fstat.mean)}／出品 ${c.fstat.count}件／${c.fstat.date}記録` : "出品なし"} ${chgBadge(changePct(c.hist.furima, 1), "前日比 ")}</div></div>` : ""}
<div class="card"><div class="muted">買取価格（フルアヘッド）</div>
<div class="big-price">${c.buyFa ? yen(c.buyFa.price) : "—"}</div>
<div class="muted small">${c.buyFa ? `${c.buyFa.date}記録` : ""} ${chgBadge(changePct(c.hist.fullahead_buy, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買取価格（ゴールデンホビー）</div>
<div class="big-price">${c.buyGh ? yen(c.buyGh.price) : "—"}</div>
<div class="muted small">${c.buyGh ? `${c.buyGh.date}記録` : ""} ${chgBadge(changePct(c.hist.golden, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買い時判定（${esc(SRC_LABEL[j.src])}ベース）</div>
${j.key === "none" ? "" : `<div style="margin:8px 0">${judgeBadge(j, ' style="font-size:16px;padding:3px 14px"')}</div>`}
<div class="muted small">${esc(j.reason || "")}</div></div>
<div class="card"><div class="muted">統計（${esc(SRC_LABEL[j.src])}）</div>
<div class="price-row"><span>最安</span><b>${prices.length ? yen(Math.min(...prices)) : "—"}</b></div>
<div class="price-row"><span>最高</span><b>${prices.length ? yen(Math.max(...prices)) : "—"}</b></div>
<div class="price-row"><span>日数加重平均</span><b>${yen(weightedAvg(bh))}</b></div>
<div class="price-row"><span>7日変動</span><span>${chgBadge(c.chg7) || "—"}</span></div>
<div class="price-row"><span>30日変動</span><span>${chgBadge(c.chg30) || "—"}</span></div></div>
</div>
<p class="muted small" style="margin-top:10px">${c.hasFurima ? "フリマ相場はYahoo!フリマに出品中の価格（検索1ページ目、最大100件）の統計です。通常版とパラレル版・サイン版は分けて集計し、同名の再録カードはまとめて集計しています。" : ""}買取価格は出典ごとに併記しており、店舗によって性質が異なるため単純比較はできません。</p>
<p style="margin-top:14px"><button class="btn ghost" type="button" data-mylist="${esc(c.code)}">☆ ポートフォリオに追加</button></p>
${priceCheckHtml(c)}${marketCommentary(c)}${relatedCardsHtml(c)}<h2>価格推移</h2>
<div class="panel">${priceChart([
{ label: "フリマ相場（中央値）", color: "#db2777", hist: c.hist.furima },
{ label: "買取価格（フルアヘッド）", color: "#7c3aed", hist: c.hist.fullahead_buy },
{ label: "買取価格（ゴールデンホビー）", color: "#2563eb", hist: c.hist.golden },
])}</div>
${c.fstats.some((f) => f.count > 0) ? `<h2>フリマ相場の記録（Yahoo!フリマ）</h2>
<table><tr><th>記録日</th><th>平均</th><th>中央値</th><th>出品数</th></tr>
${[...c.fstats].filter((f) => f.count > 0).reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.mean)}</td><td>${yen(h.median)}</td><td>${h.count}件</td></tr>`).join("")}
</table>` : ""}
${c.hist.fullahead_buy.length ? `<h2>買取価格の記録（フルアヘッド）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.fullahead_buy].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
${c.hist.golden.length ? `<h2>買取価格の記録（ゴールデンホビー）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.golden].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
<p class="muted small">価格は変化した日だけ記録しています。記録の無い日は前回記録と同価格です。観測開始 ${c.first_seen}／最終確認 ${c.last_seen}。出典：${c.hasFurima ? `<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>（フリマ相場）、` : ""}<a href="https://fullahead-buy.com/" rel="nofollow">フルアヘッド</a>（買取価格）、<a href="https://buy-gh.tokyo/" rel="nofollow">ゴールデンホビー</a>（買取価格）。</p>`);
}

// ---------- ランキング ----------
// 検索意図FAQ（2026-12-16、観測所アクセス施策）：「一番高いカードは？」
// 「買取価格はどこで確認できる？」等の検索に、実データ（ランキング
// 1位のカード名・価格・出典・記録日）で答えるFAQをページ下部に置き、
// FAQPage JSON-LDをheadへ出す。冒頭の直接回答ボックスは社長却下済み
// のため、装飾なしの見出し＋段落で下部に控えめに置く。価格が正の
// 記録が無い場合はFAQ自体を出さない（¥0・価格なしを答えにしない）。
function rankingFaq() {
  const top = byBaseDesc.find((c) => c.basePrice > 0);
  if (!top) return { html: "", head: "" };
  const topSrc = top.buyFa?.price > 0
    ? { label: "フルアヘッド買取価格", date: top.buyFa.date }
    : { label: "ゴールデンホビー買取価格", date: top.buyGh.date };
  const faqs = [{
    q: "アイプリカードで一番高いカードは？",
    a: `基準価格（買取価格）で最も高いのは「${top.name}（${top.card_code}）」で、${yen(top.basePrice)}（${topSrc.label}・${topSrc.date}記録）です。高額ランキングの上位はこのページの「基準価格（買取価格）」表で確認できます。`,
    card: top,
  }, {
    q: "アイプリカードの買取価格はどこで確認できますか？",
    a: "このページのランキング表と各カードの詳細ページで、フルアヘッドとゴールデンホビーの2店舗の買取価格を記録日つきで確認できます。価格は毎日記録し、変化した日だけ新しい記録を追加しています。",
  }];
  const topFurima = [...pubs]
    .filter((c) => c.furima?.price > 0 && c.fstat?.count > 0)
    .sort((a, b) => b.furima.price - a.furima.price)[0];
  if (topFurima) faqs.push({
    q: "フリマ相場で一番高いアイプリカードは？",
    a: `Yahoo!フリマ相場（出品価格の中央値）で最も高いのは「${topFurima.name}（${topFurima.card_code}）」で、${yen(topFurima.furima.price)}（${topFurima.furima.date}記録・出品${topFurima.fstat.count}件）です。`,
    card: topFurima,
  });
  const html = `\n<h2>よくある質問</h2>\n` + faqs.map((f) =>
    `<h3>${esc(f.q)}</h3>\n<p>${esc(f.a)}${f.card
      ? ` <a href="/card/${slug(f.card.code)}/">${esc(f.card.name)}の価格推移を見る</a>` : ""}</p>`).join("\n");
  const ld = {
    "@context": "https://schema.org", "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({
      "@type": "Question", name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
  const head = `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>\n`;
  return { html, head };
}
const rankingFaqData = rankingFaq();
page("ranking/index.html", "/ranking/", "アイプリカードで一番高いカード｜高額ランキング・買取価格・相場",
"アイプリカードで一番高いカードは？買取価格・フリマ相場の高額ランキング。値段の高い順に毎日記録。",
`<h1>高額ランキング</h1>
<h2>基準価格（買取価格）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>基準価格</th><th>前日比</th><th>判定</th></tr>
${byBaseDesc.slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}</div></td><td>${esc(c.rarity || "—")}</td><td><b>${yen(c.basePrice)}</b></td><td>${chgBadge(c.chg1) || "—"}</td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取価格（フルアヘッド）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取価格</th><th>判定</th></tr>
${byBuyFaDesc.filter((c) => c.buyFa).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}</div></td><td>${esc(c.rarity || "—")}</td><td><b>${yen(c.buyFa.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取価格（ゴールデンホビー）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取価格</th><th>判定</th></tr>
${byBuyGhDesc.filter((c) => c.buyGh).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}</div></td><td>${esc(c.rarity || "—")}</td><td><b>${yen(c.buyGh.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>${rankingFaqData.html}`, { extraHead: rankingFaqData.head });

// ---------- シリーズ・レアリティの一覧ハブ ----------
// /series/ と /rarity/ に index が無いとサーバが403を返し、ハブURLが死ぬため一覧ページを置く（2026-12-07 SEO診断）。
page("series/index.html", "/series/", "アイプリカード 弾・シリーズ別一覧｜買取価格・相場",
`アイプリカードのシリーズ一覧。全${seriesList.length}シリーズ、各シリーズの収録カードの買取価格を観測中。`,
`<h1>シリーズ一覧</h1>
<p class="muted">収録カードをシリーズごとに見る。</p>
<div class="cards">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>`);
page("rarity/index.html", "/rarity/", "アイプリカード レアリティ別一覧｜買取価格・相場",
`アイプリカードのレアリティ一覧。全${rarityList.length}種、各レアリティの収録カードの買取価格を観測中。`,
`<h1>レアリティ一覧</h1>
<p class="muted">収録カードをレアリティごとに見る。</p>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>`);

// ---------- シリーズ別・レアリティ別 ----------
for (const p of seriesList) {
const members = [...p.members].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
page(`series/${p.key}/index.html`, `/series/${p.key}/`, `${p.name}｜アイプリカードの値段・買取価格一覧`,
`${p.name}のアイプリカード${members.length}種の値段一覧。買取価格・フリマ相場を高い順に毎日記録。一番高いカードと価格推移も掲載。`,
`<h1>${esc(p.name)}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}
for (const [r, members0] of rarityList) {
const members = [...members0].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
const rslug = raritySlug(r);
page(`rarity/${rslug}/index.html`, `/rarity/${rslug}/`,
`アイプリカード ${r} レアリティ｜値段・買取価格一覧`,
`アイプリカードのレアリティ${r}全${members.length}種の値段一覧。買取価格・フリマ相場を高い順に毎日記録。一番高い${r}カードも掲載。`,
`<h1>レアリティ ${esc(r)}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}

// ---------- 旧検索URLはカード一覧へ ----------
writePage("search/index.html", `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>カード一覧 | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}/all-card/">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<meta http-equiv="refresh" content="0; url=/all-card/">
</head><body><p><a href="/all-card/">カード一覧へ移動します</a></p></body></html>`);

// ---------- about / privacy / contact ----------
page("about/index.html", "/about/", "このサイトについて",
  `${SITE}の観測方法、価格データの出典、買い時判定の仕組み。`,
  `<h1>このサイトについて</h1>
<h2>${SITE}とは</h2>
<p>${SITE}は、『ひみつのアイプリ』のカード価格を毎日記録し、価格の推移・高騰下落トレンド・買い時を判定する個人運営の非公式観測サイトです。記録は${firstDate}に開始し、現在${recordDays}日分、収録は${pubs.length}種です。</p>
<h2>できること</h2>
<ul>
<li><a href="/all-card/">カード一覧</a>：検索・シリーズ/レアリティ絞り込み・価格/変動率ソート</li>
<li><a href="/chart-index/">アイプリ指数</a>：高額カード全体の相場の動きを指数で表示（<a href="/chart-index/about/">定義</a>）</li>
<li><a href="/mylist/">ポートフォリオ</a>：気になるカードを登録して、価格と合計をまとめて確認（端末内保存）</li>
</ul>
<h2>価格データの出典</h2>
<ul>
<li><b>フリマ相場</b>：<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>に出品中の価格の統計（平均・中央値・出品数）。カードごとに検索し、通常版とパラレル版・サイン版を分けて集計しています。検索1ページ目（最大100件）が対象です。同名の再録カード（弾違い・プロモ版など）は出品タイトルで区別できないため、まとめて集計します</li>
<li><b>買取価格（フルアヘッド）</b>：<a href="https://fullahead-buy.com/" rel="nofollow">フルアヘッド</a>の買取表（アイプリ）。同店が公表する実際の買取価格です</li>
<li><b>買取価格（ゴールデンホビー）</b>：<a href="https://buy-gh.tokyo/" rel="nofollow">ゴールデンホビー</a>の買取価格一覧。同店が公表する実際の買取価格です</li>
<li><b>カード画像</b>：フルアヘッド／ゴールデンホビーの掲載画像を参照表示しています</li>
</ul>
<p>価格は1日1回記録し、変化した日だけを履歴に残します。表示価格は記録時点のもので、現在の価格・在庫を保証するものではありません。購入・売却の際は各サービスの最新価格をご確認ください。</p>
<h2>収録範囲</h2>
<p>収録対象は、フルアヘッドとゴールデンホビーの買取表に載る『ひみつのアイプリ』のカードです（高レアリティ・サイン版・パラレル版は全て収録し、その他は価格帯に応じて収録）。『アイプリバース』のカードは対象外です。</p>
<h2>買い時判定</h2>
<ul>
<li>観測14日未満のカードは「観測中」と表示し、判定は出しません。記録の短いカードは常に最安値になってしまうためです。</li>
<li>判定は史上最安値との距離で決めます：最安から5%以内＝<b>買い時（最安圏）</b>／6〜15%＝<b>まずまず</b>／16〜30%＝<b>様子見</b>／31%以上＝<b>高値圏</b>。</li>
<li>判定のベースは買取価格（フルアヘッドを優先し、無いカードはゴールデンホビー）です（カードページに明記）。</li>
</ul>
<h2>免責</h2>
<p>当サイトの情報は価格観測を目的としたもので、投資・売買の助言ではありません。『ひみつのアイプリ』の権利者とは関係のない非公式サイトです。</p>`);

page("privacy/index.html", "/privacy/", "プライバシーポリシー",
  `${SITE}のプライバシーポリシー。`,
  `<h1>プライバシーポリシー</h1>
<h2>取得する情報</h2>
<p>当サイトは、氏名・住所・メールアドレスなどの個人情報を取得するフォームを設置していません。ポートフォリオの登録内容は、お使いのブラウザのローカルストレージにのみ保存され、当サイトのサーバーへ送信されることはありません。</p>
<h2>Cookie・広告について</h2>
<p>当サイトでは、将来的に第三者配信の広告サービス（Google AdSense等）を利用する場合があります。その際、広告配信事業者はユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アクセス解析について</h2>
<p>現在、アクセス解析ツールは導入していません。導入する場合は本ページを更新します。</p>
<h2>免責事項</h2>
<p>当サイトに掲載する価格情報は、出典元の公開価格を記録したもので、正確性・最新性を保証するものではありません。当サイトの情報を利用して生じた損害について、運営者は責任を負いかねます。</p>
<h2>著作権について</h2>
<p>当サイトは非公式サイトであり、『ひみつのアイプリ』の権利者とは関係ありません。カード名・商品名などの権利は各権利者に帰属します。カード画像は出典元の掲載画像を参照表示しており、画像の権利も各権利者に帰属します。</p>`);

page("contact/index.html", "/contact/", "お問い合わせ",
  `${SITE}へのお問い合わせ。`,
  `<h1>お問い合わせ</h1>
<p>お問い合わせ：<a href="mailto:a84@muse.ai">a84@muse.ai</a></p>
<p>価格データの誤り・掲載内容に関するご指摘は、出典元の価格と照合のうえ、次回以降の記録で修正します。価格は1日1回の記録のため、現在の価格と異なる場合があります。あらかじめご了承ください。</p>
<p>権利者様からの掲載に関するご連絡がありましたら、内容を確認のうえ速やかに対応いたします。</p>
<p><a href="/about/">このサイトについて</a>／<a href="/">トップへ戻る</a></p>`);

page("pr/index.html", "/pr/", "PR表記",
  `${SITE}の広告・アフィリエイトプログラムに関する表記。`,
  `<h1>PR表記</h1>
<h2>広告について</h2>
<p>当サイトでは、第三者配信の広告サービス（Google AdSense）を利用しています。広告配信事業者は、ユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アフィリエイトプログラムについて</h2>
<p>当サイトの「関連商品」などの一部リンクには、楽天アフィリエイトのアフィリエイトリンクが含まれています。リンク先の商品価格・在庫状況は変動しますので、最新の情報は各販売ページでご確認ください。関連商品の価格は${RAKUTEN_GOODS.checked_date || ""}時点の表示価格です。</p>
<h2>価格データとの関係</h2>
<p>広告の掲載やアフィリエイトによる収益・手数料の有無が、当サイトが記録する価格データ・指数・買い時判定に影響することはありません。価格は出典元の公開価格をそのまま記録しています。</p>`);


// ---------- その他ファイル ----------
// サイトアイコンを dist ルートへ配置する。
// アイコンは scripts/make_icon.py で生成する（仮アイコン）。
// リポジトリには base64 形式 (assets/icon/<name>.b64) で同梱し、
// ここで元のファイル名に戻す。
// ヘッダーバナー（やらおん式のキャラ絵ヘッダー、2026-12-09 社長指示）を
// dist/assets/header.webp へ配置する。
const HEADER_B64 = path.join(BASE, "assets", "header.webp.b64");
if (fs.existsSync(HEADER_B64)) {
  const dst = path.join(DIST, "assets");
  fs.mkdirSync(dst, { recursive: true });
  fs.writeFileSync(path.join(dst, "header.webp"),
    Buffer.from(fs.readFileSync(HEADER_B64, "utf8").replace(/\s+/g, ""), "base64"));
  for (const w of [800, 1200, 1600]) {
    const vf = path.join(BASE, "assets", `header-${w}.webp.b64`);
    if (fs.existsSync(vf)) fs.writeFileSync(path.join(dst, `header-${w}.webp`),
      Buffer.from(fs.readFileSync(vf, "utf8").replace(/\s+/g, ""), "base64"));
  }
}
const ICON_SRC = path.join(BASE, "assets", "icon");
if (fs.existsSync(ICON_SRC)) {
  for (const fn of fs.readdirSync(ICON_SRC)) {
    if (fn.endsWith(".b64")) {
      const b64 = fs.readFileSync(path.join(ICON_SRC, fn), "utf8");
      fs.writeFileSync(path.join(DIST, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    }
  }
}
// 自前配信のカード画像を dist へ復元する（他観測所と同方式）。
// リポジトリには base64 形式 (assets/card-img/<slug>.jpg.b64) と
// selfhost_all の WebP 生ファイル (<slug>.webp) で同梱する。
const CARD_IMG_SRC = path.join(BASE, "assets", "card-img");
if (fs.existsSync(CARD_IMG_SRC)) {
  const dst = path.join(DIST, "assets", "card-img");
  fs.mkdirSync(dst, { recursive: true });
  for (const fn of fs.readdirSync(CARD_IMG_SRC)) {
    if (fn.endsWith(".b64")) {
      const b64 = fs.readFileSync(path.join(CARD_IMG_SRC, fn), "utf8");
      fs.writeFileSync(path.join(dst, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    } else if (/\.(jpg|webp|png)$/.test(fn)) {
      // selfhost_all の WebP 生ファイル (2026-12-13)
      fs.copyFileSync(path.join(CARD_IMG_SRC, fn), path.join(dst, fn));
    }
  }
  // カード/BOX画像のブラウザキャッシュ再検証（2026-12-09）:
  // Xserver のブラウザキャッシュ設定が画像に max-age=31536000（1年）を
  // 付けるため、差し替えた画像が訪問者のブラウザに届かない事故が起きた
  // （ホロカ hBP01-004-P）。画像URLは変えず（SEO配慮）、このディレクトリ
  // だけ .htaccess で再検証ありに上書きする（Xserver 公式仕様で
  // .htaccess の Cache-Control/Expires がパネル設定より優先される）。
  // 未変更時は Last-Modified の再検証で 304 になり転送は安い。
  fs.writeFileSync(path.join(dst, ".htaccess"),
    "<IfModule mod_headers.c>\n" +
    "  Header set Cache-Control \"no-cache\"\n" +
    "</IfModule>\n" +
    "<IfModule mod_expires.c>\n" +
    "  ExpiresActive On\n" +
    "  ExpiresDefault \"access plus 0 seconds\"\n" +
    "</IfModule>\n");
}
// IndexNow キーファイルを dist ルートへ配置する（Bing系検索エンジンへの即時通知用）。
writePage(`${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
writePage("site.webmanifest", JSON.stringify({
  name: SITE,
  short_name: "アイプリ観測所",
  start_url: "/",
  display: "standalone",
  background_color: "#f5f3ff",
  theme_color: "#8b5cf6",
  icons: [
    { src: `/icon-192.png?v=${ICON_V}`, sizes: "192x192", type: "image/png" },
    { src: `/icon-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png" },
    { src: `/icon-maskable-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png",
      purpose: "maskable" },
  ],
}, null, 2) + "\n");
writePage("style.css", CSS);
writePage("assets/app.js", APP_JS);
writePage("assets/cards-data.js", CARDS_DATA_JS);
writePage("404.html", layout({
  title: "ページが見つかりません", desc: "お探しのページは見つかりませんでした。",
  path: "/404.html",
  body: `<h1>ページが見つかりません</h1><p><a href="/">トップへ戻る</a>／<a href="/all-card/">カード一覧</a></p>`,
}));
writePage("robots.txt",
  `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`);
writePage("ads.txt",
  "google.com, pub-9549524315892885, DIRECT, f08c47fec0942fa0\n");
// 存在しないURLが500になる問題の修正（2026-12-11品質チェックで発見、全サイト共通）。
// ルートに ErrorDocument が無いと Xserver 側で 500 になるため、生成した
// 404.html を明示的に紐付ける。
// PDCA 2026-12-14 GSC通知対応：親ディレクトリ（/card/等）にindexが無く403になっていた。
// .htaccessの301が本線、index.htmlは301が効かない環境向けフォールバック（サイトマップには入れない）。
for (const [dir, target, label] of [["card","/all-card/","カード一覧"], ["search","/all-card/","カード一覧"]]) {
  writePage(`${dir}/index.html`, `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>${label} | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}${target}">
<meta http-equiv="refresh" content="0; url=${target}">
</head><body><p><a href="${target}">${label}へ移動します</a></p></body></html>`);
}
writePage(".htaccess", "RewriteEngine Off\n" +
  "ErrorDocument 404 /404.html\n" +
  "RedirectMatch 301 ^/card/?$ /all-card/\n" +
  "RedirectMatch 301 ^/search/?$ /all-card/\n" +
  "<IfModule mod_headers.c>\n" +
  "  <FilesMatch \"\\.webp$\">\n" +
  "    Header set Cache-Control \"public, max-age=604800\"\n" +
  "  </FilesMatch>\n" +
  "</IfModule>\n");
writePage("sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  sitemapUrls.map((u) => `<url><loc>${ORIGIN}${u}</loc><lastmod>${today}</lastmod></url>`).join("\n") +
  `\n</urlset>\n`);

console.log(`generated: ${sitemapUrls.length} pages (cards=${pubs.length}, series=${seriesList.length}, rarities=${rarityList.length}, indexMembers=${indexMembers.length}) -> ${DIST}`);

// ---------- リンク整合性ガード（PDCA 2026-12-07、全観測所共通） ----------
// 生成した全 HTML の内部リンク（href="/..."）が、生成物ファイルとして
// 実在するかを生成直後に総点検する。ハブページ欠落や、非公開化で消えた
// カードページへのリンク残りは、社長の実機タップで初めて発覚してきた
// ため、ビルド時に機械検出する。
{
  const htmlFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html")) htmlFiles.push(p);
    }
  };
  walk(DIST);
  const resolveInternal = (raw) => {
    const p = raw.split("#")[0].split("?")[0];
    if (!p) return true;
    if (p === "/") return fs.existsSync(path.join(DIST, "index.html"));
    const rel = p.replace(/^\//, "");
    if (p.endsWith("/")) return fs.existsSync(path.join(DIST, rel, "index.html"));
    if (rel.split("/").pop().includes("."))
      return fs.existsSync(path.join(DIST, rel));
    return fs.existsSync(path.join(DIST, rel, "index.html")) ||
      fs.existsSync(path.join(DIST, rel));
  };
  const deadLinks = new Map(); // href -> 参照元ページ数
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    for (const m of html.matchAll(/href="(\/[^"]*)"/g)) {
      const href = m[1];
      if (href.startsWith("//")) continue;
      if (!resolveInternal(href)) {
        deadLinks.set(href, (deadLinks.get(href) || 0) + 1);
      }
    }
  }
  // ヒーロークラスガード（2026-12-10 文字重なりPDCA）: バナー専用
  // .hero（line-height:0）をテキスト要素が流用すると文字行が潰れて
  // 重なる。全ページで .hero はバナーの1件だけが正常（トップ限定の
  // 検査では詳細ページの価格ボックス流用を見逃したため全ページ検査）。
  let heroBad = 0;
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    const uses = (html.match(/class="hero"/g) || []).length;
    if (uses > 1) { // 0件はリダイレクト専用ページ等で正常
      heroBad++;
      const l = `${path.relative(DIST, f)}: .hero 使用 ${uses} 件（バナーの1件が正常。テキストは .hero-panel 等の別クラスを使うこと）`;
      console.log(`::warning::[ヒーローガード] ${l}`);
      console.warn(`⚠⚠⚠ [ヒーローガード] ${l}`);
    }
  }
  console.log(`[ヒーローガード] 全${htmlFiles.length}ページ検査 / 異常 ${heroBad} ページ`);
  console.log(`[リンクガード] 内部リンク総点検: 対象 ${htmlFiles.length} ページ / リンク切れ ${deadLinks.size} 件`);
  if (deadLinks.size) {
    const list = [...deadLinks.entries()]
      .map(([h, n]) => `${h}（${n}ページから参照）`).join(", ");
    const l = `内部リンク切れ ${deadLinks.size} 件: ${list}`;
    console.log(`::warning::[リンクガード] ${l}`);
    console.warn(`⚠⚠⚠ [リンクガード] ${l}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `\n### ⚠ リンクガード警告\n- ${l}\n`);
      } catch { /* サマリー書き込み失敗はビルドを止めない */ }
    }
  }
}

// ---------- 本番ランキング404ガード（PDCA 2026-12-20） ----------
// アイプリランキング6〜8位のカードリンク3件が本番404だった欠陥の再発防止。
// 生成物内のリンク整合性（上記リンクガード）は正常でも、デプロイ同期漏れや
// slug変更（variant同定キーの変化でハッシュが変わる）で本番だけ404になる。
// 生成後に本番ランキングページのカードリンク上位30件を実測し、404があれば
// 警告する。デプロイ前は旧ランキングを見るため、404検出は「次回デプロイで
// 直るか」を確認する手がかりになる。ネットワーク失敗時は警告のみで止めない。
{
  try {
    const res = await fetch(`${ORIGIN}/ranking/`, { redirect: "follow" });
    if (res.ok) {
      const html = await res.text();
      const hrefs = [...new Set([...html.matchAll(/href="(\/card\/[^"]+)"/g)]
        .map((m) => m[1]))].slice(0, 30);
      const dead = [];
      for (const href of hrefs) {
        try {
          const r = await fetch(`${ORIGIN}${href}`,
            { method: "HEAD", redirect: "manual" });
          if (r.status === 404) dead.push(href);
        } catch { /* 個別失敗は無視 */ }
      }
      console.log(`[本番404ガード] ランキング上位${hrefs.length}件実測 / 404 ${dead.length} 件`);
      if (dead.length) {
        const l = `本番ランキングのカードリンク404 ${dead.length} 件: ${dead.join(", ")}（デプロイ同期漏れかslug変更の疑い。daily-update再実行で直るか確認）`;
        console.log(`::warning::[本番404ガード] ${l}`);
        console.warn(`⚠⚠⚠ [本番404ガード] ${l}`);
        if (process.env.GITHUB_STEP_SUMMARY) {
          try {
            fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
              `\n### ⚠ 本番404ガード警告\n- ${l}\n`);
          } catch { /* サマリー書き込み失敗はビルドを止めない */ }
        }
      }
    }
  } catch { /* 本番到達不可はビルドを止めない */ }
}
