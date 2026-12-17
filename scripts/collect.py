#!/usr/bin/env python3
"""アイプリカード買取＆相場観測所 収集器。

対象は「ひみつのアイプリ」のカードのみ（型番 AP{弾}/APR{弾}/
OA{弾} ほか、レアリティ ★2〜★4・SP・サイン、パラレル＝末尾P）。
アイプリバース（V型番）は対象外。

データ源:
  - fullahead_buy: フルアヘッド買取表（アイドルカード専門店）。
    買取表ページは JS 描画だが、サイト自身の公開 JS が使う裏側
    API (fetchRecords.php) から構造化データを取得する。トークンは
    サイトの JS ファイルに公開されているものをそのまま使う。
    app=38 (商品マスタ)、CATEGORY_PATH_1="アイプリ"、
    PURCHASE_PRICE>0、有効レコードのみ。
  - golden: ゴールデンホビー買取価格一覧 (buy-gh.tokyo、Shopify)。
    collections/buy-himitsu-no-aipri の products.json を全ページ
    取得。タグに 品番・レアリティ・特別カード種別 が入る。
  - furima: Yahoo!フリマ (paypayfleamarket.yahoo.co.jp) の出品中
    価格の統計（平均・中央値・出品数）。社長承認 2026-12-07 で追加。
    対象は買取価格が付いたカード（=マスタ全種）のみ。アイカツ版と
    違い型番は出品タイトルにほぼ現れないため、クエリは
    「アイプリ＋コーデ名（キャラ名括弧を除いた名前）」とし、
    タイトル照合はコーデ名の最長一致＋キャラ名・パラレル・サイン
    の分離で行う（詳細は furima_stats_for のコメント参照）。
  - surugaya: 【対象外】2026-12-07 の社長決定で駿河屋は v1 の
    範囲から外れた（ブラウザ収集のトークンコスト回避のため。
    実測でもデータセンター系 IP には Cloudflare チャレンジで
    遮断される）。collect_surugaya() は将来の復活用に定義だけ
    残し、日次収集 (all) では一切呼び出さない。生成サイトの
    出典表記にも駿河屋は出さない。

同定キー (cards.code): 「シリーズ|表示型番|レアリティ|パラレル|
バリエーション」の複合キー。表示型番 (AP1-017 等) は全源で共通
表記のため突合の主キーになる。サイン版はバリエーション
(金サイン等) で分離する。

価格記録は「変化した日だけ記録」方式。同一 (code, source) で
(price, stock) が前回記録と同一なら新規行を作らない。

カード画像は selfhost ステップで自前配信に切り替えるものがある
(assets/card-img/<slug>.jpg.b64、他観測所と同方式)。
image_url が '/assets/%' のものは store_master の COALESCE により
収集側では絶対に上書きされない。
"""
import argparse
import datetime
import html as html_mod
import json
import os
import re
import sqlite3
import statistics
import sys
import time
import unicodedata
import urllib.request
import urllib.error
import urllib.parse

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE, "data", "kansoku.db")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

# ---------- フルアヘッド買取 ----------
FA_API = ("https://fullahead-buy.com/wp-content/themes/"
          "fullahead_purchasing/include/system/fetchRecords.php")
FA_TOKEN_PRODUCTS = "xqpvNRbbpEDRl3F6XroxSvXrYJS9SRnmm7bsJ8Ad"
FA_APP_PRODUCTS = 38
FA_QUERY = ('(CATEGORY_PATH_1 = "アイプリ") and PURCHASE_PRICE > 0 '
            'and VALID_INVALID in ("有効")')
FA_FIELDS = ["$id", "ORGIN_CODE", "PRODUCT_NAME", "PURCHASE_PRICE",
             "IMAGE_PATH", "CATEGORY_PATH_1", "CATEGORY_PATH_2",
             "CATEGORY_PATH_3", "ORDER"]
FA_IMG_BASE = "https://fullahead-buy.com"

# ---------- ゴールデンホビー ----------
GH_COLLECTION = ("https://buy-gh.tokyo/collections/"
                 "buy-himitsu-no-aipri/products.json?limit=250&page=%d")

# ---------- 駿河屋 ----------
SY_CATEGORY = ("https://www.suruga-ya.jp/search?category=5010800126"
               "&search_word=&page=%d")
SY_PRODUCT = "https://www.suruga-ya.jp/product/detail/%s"
SY_INTERVAL = 2.0  # 商品ページ取得間隔（秒）

# 表示型番のパターン: (接頭辞)(弾)(末尾P=パラレル)。
# APR3M-006 のように弾数の後に M が付くミルフィー版もある。
CODE_RE = re.compile(
    r"^(APR|AP|OASP|OAP|OA|OM|OG|APP|SP|M|G)(\d*M?)-(\d{3}|★+|\d+)(P?)$")

# 型番パースに失敗して捨てた行の記録（PDCA 2026-12-13、ラブカ
# LL! 表記欠落の横展開）。捨てた行は main() で stderr 警告＋
# runs(source='unparsed') に残し、無言で落とさない。
UNPARSED_CODES = []


def _record_unparsed(item):
    item = str(item).strip()
    if item and item not in UNPARSED_CODES:
        UNPARSED_CODES.append(item)


def _flush_unparsed(conn, today):
    if not UNPARSED_CODES:
        return
    note = "unparsed dropped: " + ",".join(UNPARSED_CODES[:50])
    print("WARNING " + note, file=sys.stderr)
    try:
        conn.execute(
            """INSERT OR REPLACE INTO runs
               (date, source, fetched, stored, note)
               VALUES (?, 'unparsed', ?, 0, ?)""",
            (today, len(UNPARSED_CODES), note))
        conn.commit()
    except Exception:
        pass


# 同一型番・同一レアリティのバリアント衝突の記録（PDCA 2026-12-17、
# ホロカ博衣こより hBP04-012-SR イラスト違い上書きの横展開）。
# アイプリの同定キーはシリーズ|型番|レアリティ|パラレル|サイン種別
# まで含むが名前は含まない。同一源の中で同じキーに名前・商品IDの
# 違う行が来たら、別バリアント（イラスト違い・再録等）が1件に
# 潰れている疑いとして集計し、stderr 警告＋runs(source='collision')
# に残す。源間では名前表記が系統的に違う（ゴールデンはキャラ名
# 括弧を省略する）ため、源間の名前差は衝突として扱わない。
# 2026-12-17 実測: フルアヘッド757行・ゴールデン484行とも
# 同一キー重複0件で、現時点で潰れは無い（予防ガード）。
COLLISIONS = []


def _record_collision(item):
    item = str(item).strip()
    if item and item not in COLLISIONS:
        COLLISIONS.append(item)


def _flush_collisions(conn, today):
    if not COLLISIONS:
        return
    note = "key collision: " + " / ".join(COLLISIONS[:20])
    print("WARNING " + note, file=sys.stderr)
    try:
        conn.execute(
            """INSERT OR REPLACE INTO runs
               (date, source, fetched, stored, note)
               VALUES (?, 'collision', ?, 0, ?)""",
            (today, len(COLLISIONS), note[:2000]))
        conn.commit()
    except Exception:
        pass


SERIES_FAMILY = {
    "AP": ("ap", "ひみつのアイプリ"),
    "APR": ("apr", "ひみつのアイプリ リング"),
    "OA": ("oa", "おねがいアイプリ"),
    "OM": ("om", "おねがいアイプリ ミラクル"),
    "OG": ("og", "おねがいアイプリ グミ"),
    "M": ("m", "ひみつのアイプリ ミルフィーカード"),
    "G": ("g", "ひみつのアイプリ グミ"),
    "SP": ("sp", "スペシャル"),
    "APP": ("app", "プロモーション"),
    "OAP": ("oap", "おねがいアイプリ プロモーション"),
    "OASP": ("oasp", "おねがいアイプリ スペシャル"),
}


def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/json",
        "Accept-Language": "ja,en;q=0.9",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", errors="ignore")


def fetch_json(url, timeout=60):
    return json.loads(fetch(url, timeout=timeout))


def norm(s):
    return unicodedata.normalize("NFKC", s or "").strip()


def series_of(code):
    """表示型番から (シリーズキー, シリーズ表示名) を返す。"""
    m = CODE_RE.match(code or "")
    if not m:
        return "other", "その他"
    fam, num, _no, _p = m.groups()
    key0, label0 = SERIES_FAMILY.get(fam, ("other", "その他"))
    if num:
        milfy = num.endswith("M")
        n = int(num.rstrip("M"))
        if milfy:
            return ("%s%dm" % (key0, n),
                    "%s %sだん ミルフィー" % (label0, n))
        return "%s%s" % (key0, n), "%s %sだん" % (label0, n)
    return key0, label0


def make_key(series, card_code, rarity, parallel, variant):
    return "|".join([series, card_code, rarity or "",
                     "P" if parallel else "", variant or ""])


def split_code(raw_code):
    """表示型番を (正規化型番, パラレルか) に分解する。

    'APR6-006P' -> ('APR6-006', True)。APP/OAP/OASP の P は
    接頭辞の一部なのでパラレル扱いしない。
    """
    code = norm(raw_code).upper()
    m = CODE_RE.match(code)
    if not m:
        # 新接頭辞等の可能性。行は series=other で残るが、
        # 無言にせず記録する（新弾の型番表記変更の検知用）。
        _record_unparsed("unknown code format: " + code)
        return code, False
    fam, num, no, p = m.groups()
    if p and fam in ("AP", "APR", "OA", "OM", "OG", "M", "G"):
        return "%s%s-%s" % (fam, num, no), True
    return code, False


def parse_name_field(raw):
    """カード名フィールドから (名前, レアリティ, バリエーション)。

    各源共通の後処理：【金サイン】等の括弧書き、★n、
    先頭の作品名プレフィックスを落とす。バリエーションには
    サイン種別 (金サイン 等) を入れる。
    """
    name = norm(raw)
    name = re.sub(r"^(ひみつのアイプリ|おねがいアイプリ)\s*", "", name)
    variant = ""
    m = re.search(r"【([^】]*サイン[^】]*)】", name)
    if m:
        variant = m.group(1)
        name = (name[:m.start()] + name[m.end():]).strip()
    rarity = None
    m = re.search(r"★(\d)", name)
    if m:
        rarity = "★" + m.group(1)
        name = (name[:m.start()] + name[m.end():]).strip()
    name = re.sub(r"\s+", " ", name).strip()
    return name, rarity, variant


# ---------- フルアヘッド買取 ----------
def fa_fetch_records(app, query, token, fields):
    records = []
    last = -1
    while True:
        params = [("app", app), ("query", query),
                  ("apiToken", token), ("lastRecId", last)]
        for f in fields:
            params.append(("fields[]", f))
        url = FA_API + "?" + urllib.parse.urlencode(params)
        data = fetch_json(url)
        recs = data["json"]["records"]
        records.extend(recs)
        if not recs:
            break
        last = max(int(x["$id"]["value"]) for x in recs)
        if len(recs) < 500:
            break
    return records


def parse_fullahead(records):
    """フルアヘッド買取レコード -> 行リスト。

    PRODUCT_NAME の先頭（作品名プレフィックスの後）が表示型番。
    名前にはキャラ名・★が付く。
    """
    rows = []
    for r in records:
        pname = norm(r["PRODUCT_NAME"]["value"])
        # APR/OA 系は「ひみつのアイプリ APR1-021 …」のように
        # 作品名が型番の前に付く。パラレル版は作品名の後（または
        # 先頭）に【パラレル】が付く（型番末尾Pでも判定できるが
        # 明示する）
        pname = re.sub(r"^(ひみつのアイプリ|おねがいアイプリ)\s*", "",
                       pname)
        force_parallel = pname.startswith("【パラレル】")
        if force_parallel:
            pname = pname[len("【パラレル】"):].strip()
        m = re.match(r"^([A-Za-z]+[0-9]*M?-[0-9★]+P?)\s*(.*)$", pname)
        if not m:
            _record_unparsed(
                "fullahead no-code: "
                + r["PRODUCT_NAME"]["value"][:160])
            continue
        raw_code, rest = m.group(1), m.group(2)
        code, parallel = split_code(raw_code)
        parallel = parallel or force_parallel
        name, rarity, variant = parse_name_field(rest)
        if not rarity:
            fam = CODE_RE.match(code)
            if fam and fam.group(1) in ("SP", "OASP"):
                rarity = "SP"
        series, series_name = series_of(code)
        img = r.get("IMAGE_PATH", {}).get("value") or ""
        price = r["PURCHASE_PRICE"]["value"]
        rows.append({
            "card_code": code, "name": name, "rarity": rarity,
            "parallel": parallel, "variant": variant,
            "series": series, "series_name": series_name,
            "price": int(price) if str(price).isdigit() else None,
            "image_url": (FA_IMG_BASE + img) if img else None,
            "origin_code": r["ORGIN_CODE"]["value"],
        })
    return rows


# ---------- ゴールデンホビー ----------
def parse_golden(products):
    rows = []
    for p in products:
        tags = {}
        for t in p.get("tags", []):
            if ":" in t:
                k, v = t.split(":", 1)
                tags[k.strip()] = v.strip()
            elif "：" in t:
                k, v = t.split("：", 1)
                tags[k.strip()] = v.strip()
        raw_code = tags.get("品番")
        if not raw_code:
            _record_unparsed(
                "golden no-code: " + str(p.get("title", ""))[:160])
            continue
        code, parallel = split_code(raw_code)
        special = tags.get("特別カード種別", "")
        if special == "パラレル":
            parallel = True
        variant = ""
        if "サイン" in special:
            variant = special
        name = norm(p.get("title", ""))
        name = re.sub(r"【[^】]*】", "", name).strip()
        name = re.sub(r"\s+", " ", name)
        rarity = tags.get("レアリティ")
        if rarity == "ミラクル":
            rarity = None  # ミラクルは弾種別であってレアリティでない
        if not rarity:
            fam = CODE_RE.match(code)
            if fam and fam.group(1) in ("SP", "OASP"):
                rarity = "SP"
        series, series_name = series_of(code)
        price = None
        variants = p.get("variants") or []
        if variants:
            pv = str(variants[0].get("price", ""))
            if pv.replace(".", "").isdigit():
                price = int(float(pv))
        imgs = p.get("images") or []
        rows.append({
            "card_code": code, "name": name, "rarity": rarity,
            "parallel": parallel, "variant": variant,
            "series": series, "series_name": series_name,
            "price": price,
            "image_url": imgs[0]["src"] if imgs else None,
            "origin_code": p.get("handle", ""),
        })
    return rows


def collect_golden():
    products = []
    for page in (1, 2, 3, 4):
        data = fetch_json(GH_COLLECTION % page)
        if not data.get("products"):
            break
        products.extend(data["products"])
        if len(data["products"]) < 250:
            break
    rows = parse_golden(products)
    print("golden: products=%d rows=%d" % (len(products), len(rows)),
          flush=True)
    return rows


# ---------- 駿河屋 ----------
def parse_surugaya_product(page_html, gn):
    """商品ページから行を取り出す。取れなければ None。"""
    title_m = re.search(r"<title>([^<]+)</title>", page_html)
    title = html_mod.unescape(title_m.group(1)) if title_m else ""
    # タイトル形式: 駿河屋 -<中古>AP2-009[★4]：名前（…）
    m = re.search(r"([A-Za-z]+[0-9]*-[0-9★]+P?)\[([^\]]*)\]：(.+?)[（(]",
                  title)
    if not m:
        _record_unparsed("surugaya no-code gn=%s title=%s"
                         % (gn, title[:160]))
        return None
    raw_code, rar_raw, name = m.group(1), m.group(2), m.group(3)
    code, parallel = split_code(raw_code)
    rarity = rar_raw if rar_raw.startswith("★") else None
    if not rarity:
        fam = CODE_RE.match(code)
        if fam and fam.group(1) in ("SP", "OASP"):
            rarity = "SP"
    sell = None
    ld = re.search(
        r'"@type"\s*:\s*"Product".*?"offers"\s*:\s*\{[^}]*"price"\s*:\s*"?(\d+)',
        page_html, re.S)
    if ld:
        sell = int(ld.group(1))
    buy = None
    bm = re.search(r"買取価格[:：]\s*([\d,]+)\s*円", page_html)
    if bm:
        buy = int(bm.group(1).replace(",", ""))
    img_m = re.search(
        r"(https://cdn\.suruga-ya\.jp/database/pics_webp/game/"
        + gn.lower() + r"\.jpg\.webp)", page_html)
    series, series_name = series_of(code)
    return {
        "card_code": code, "name": norm(name), "rarity": rarity,
        "parallel": parallel, "variant": "",
        "series": series, "series_name": series_name,
        "sell": sell, "buy": buy,
        "image_url": img_m.group(1) if img_m else None,
        "origin_code": gn,
    }


def collect_surugaya(max_pages=40):
    """カテゴリ検索を辿って商品ページを取得する。

    戻り値: (rows, blocked) — Cloudflare チャレンジ等で
    検索ページ自体が取れなかったら blocked=True。
    """
    gns = []
    seen = set()
    for page in range(1, max_pages + 1):
        try:
            h = fetch(SY_CATEGORY % page)
        except urllib.error.HTTPError as e:
            print("surugaya: search page %d HTTP %s" % (page, e.code),
                  file=sys.stderr, flush=True)
            return [], True
        if "Just a moment" in h or "challenges.cloudflare.com" in h:
            print("surugaya: Cloudflare challenge on page %d" % page,
                  file=sys.stderr, flush=True)
            return [], True
        found = re.findall(r"/product/detail/(GN\d+)", h)
        new = [g for g in found if g not in seen]
        for g in new:
            seen.add(g)
            gns.append(g)
        if not new:
            break
        time.sleep(1.0)
    print("surugaya: %d products listed" % len(gns), flush=True)
    rows = []
    blocked = False
    for i, gn in enumerate(gns):
        try:
            h = fetch(SY_PRODUCT % gn)
        except urllib.error.HTTPError as e:
            print("surugaya: product %s HTTP %s" % (gn, e.code),
                  file=sys.stderr, flush=True)
            if e.code == 403:
                blocked = True
                break
            continue
        if "Just a moment" in h:
            blocked = True
            break
        row = parse_surugaya_product(h, gn)
        if row:
            rows.append(row)
        if (i + 1) % 50 == 0:
            print("surugaya: %d/%d products" % (i + 1, len(gns)),
                  flush=True)
        time.sleep(SY_INTERVAL)
    return rows, blocked


# ---------- キー解決（多源の和集合マスタ） ----------
def resolve_master(source_rows):
    """{source: rows} から canonical key を確定し、マスタと
    ソース別価格を返す。戻り値: ({key: card}, {key: {src: price}})
    """
    cards = {}
    prices = {}
    seen = {}  # (source, key) -> 最初に見た行（衝突検出用）

    def add(row, price_map, source=""):
        series = row["series"]
        key = make_key(series, row["card_code"], row.get("rarity"),
                       row["parallel"], row.get("variant", ""))
        if key not in cards:
            # レアリティ空違いの既存キーがあればそちらへ寄せる
            alts = []
            for k in cards:
                p = k.split("|")
                if (p[0] == series and p[1] == row["card_code"]
                        and p[3] == ("P" if row["parallel"] else "")
                        and p[4] == row.get("variant", "")
                        and (p[2] == "" or not row.get("rarity"))):
                    alts.append(k)
            if len(alts) > 1:
                # レアリティ違いの候補が複数あるのに空レアリティ行を
                # 先頭へ寄せると、別レアリティのバリアントを潰す恐れ
                _record_collision(
                    "%s %s rarity-empty merge candidates=%s name=%s"
                    % (source, key, ",".join(alts), row["name"]))
            if alts:
                key = alts[0]
        if key not in cards:
            cards[key] = {
                "code": key, "name": row["name"],
                "rarity": row.get("rarity"),
                "series": series, "series_name": row["series_name"],
                "card_code": row["card_code"],
                "part": None,
                "parallel": 1 if row["parallel"] else 0,
                "variant": row.get("variant", ""),
                "image_url": row.get("image_url"),
            }
            prices[key] = {}
        else:
            c = cards[key]
            if not c.get("image_url") and row.get("image_url"):
                c["image_url"] = row["image_url"]
            if not c.get("rarity") and row.get("rarity"):
                new_key = make_key(series, row["card_code"],
                                   row["rarity"], row["parallel"],
                                   row.get("variant", ""))
                if new_key != key and new_key not in cards:
                    cards[new_key] = cards.pop(key)
                    cards[new_key]["code"] = new_key
                    cards[new_key]["rarity"] = row["rarity"]
                    prices[new_key] = prices.pop(key)
                    for sk in [s for s in seen if s[1] == key]:
                        seen[(sk[0], new_key)] = seen.pop(sk)
                    key = new_key
        # 同一源・同一キーで名前か商品IDが違う行は、別バリアントが
        # 1件に潰れている疑い。挙動は従来どおり先勝ちのまま、
        # 無言で捨てず衝突として記録する（分離は実例が出てから
        # 名前・仕様マーカーをキーへ足して行う）。
        prev = seen.get((source, key))
        if prev is None:
            seen[(source, key)] = row
        elif (prev["name"] != row["name"]
                or prev.get("origin_code") != row.get("origin_code")):
            _record_collision(
                "%s %s names=%s/%s origin=%s/%s"
                % (source, key, prev["name"], row["name"],
                   prev.get("origin_code"), row.get("origin_code")))
        for src, price in price_map.items():
            if price is not None:
                prices[key].setdefault(src, price)

    # 買取表（フルアヘッド）を先に処理してマスタの土台にする
    for row in source_rows.get("fullahead_buy", []):
        add(row, {"fullahead_buy": row["price"]}, "fullahead_buy")
    for row in source_rows.get("golden", []):
        add(row, {"golden": row["price"]}, "golden")
    for row in source_rows.get("surugaya", []):
        add(row, {"surugaya": row["sell"],
                  "surugaya_buy": row["buy"]}, "surugaya")
    return cards, prices


# ---------- DB ----------
SCHEMA = """
CREATE TABLE IF NOT EXISTS cards (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rarity TEXT,
  series TEXT,
  series_name TEXT,
  card_code TEXT,
  part TEXT,
  parallel INTEGER NOT NULL DEFAULT 0,
  variant TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  image_url TEXT
);
CREATE TABLE IF NOT EXISTS prices (
  code TEXT NOT NULL,
  source TEXT NOT NULL,
  date TEXT NOT NULL,
  price INTEGER,
  stock INTEGER,
  PRIMARY KEY (code, source, date)
);
CREATE TABLE IF NOT EXISTS furima_stats (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  mean INTEGER,
  median INTEGER,
  count INTEGER NOT NULL,
  PRIMARY KEY (code, date)
);
CREATE TABLE IF NOT EXISTS runs (
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched INTEGER NOT NULL,
  stored INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (date, source)
);
"""


def record_run(conn, today, source, fetched, stored, note=""):
    prev = conn.execute(
        "SELECT fetched FROM runs WHERE source = ? AND date < ? "
        "ORDER BY date DESC LIMIT 1", (source, today)).fetchone()
    if prev and prev[0] and fetched < prev[0] * 0.5:
        note = (note + " WARN_FETCHED_DROP prev=%d" % prev[0]).strip()
        print("WARNING: %s fetched dropped sharply: prev=%d now=%d"
              % (source, prev[0], fetched), file=sys.stderr)
    conn.execute(
        """INSERT INTO runs (date, source, fetched, stored, note)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(date, source) DO UPDATE SET
             fetched = excluded.fetched,
             stored = MAX(runs.stored, excluded.stored),
             note = excluded.note""",
        (today, source, fetched, stored, note))
    conn.commit()


def store_master(conn, cards, today):
    for c in cards.values():
        conn.execute(
            """INSERT INTO cards (code, name, rarity, series, series_name,
                                  card_code, part, parallel, variant,
                                  first_seen, last_seen, image_url)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(code) DO UPDATE SET
                 name = excluded.name,
                 rarity = COALESCE(excluded.rarity, cards.rarity),
                 part = COALESCE(excluded.part, cards.part),
                 last_seen = excluded.last_seen,
                 image_url = COALESCE(cards.image_url,
                                      excluded.image_url)""",
            (c["code"], c["name"], c["rarity"], c["series"],
             c["series_name"], c["card_code"], c["part"], c["parallel"],
             c["variant"], today, today, c["image_url"]))
    conn.commit()


def store_price(conn, code, source, today, price, stock=None):
    """変化した日だけ記録。記録したら True。"""
    if price is None:
        return False
    prev = conn.execute(
        """SELECT price, stock FROM prices
           WHERE code = ? AND source = ? ORDER BY date DESC LIMIT 1""",
        (code, source)).fetchone()
    if prev and prev[0] == price and prev[1] == stock:
        return False
    conn.execute(
        """INSERT OR REPLACE INTO prices (code, source, date, price, stock)
           VALUES (?, ?, ?, ?, ?)""",
        (code, source, today, price, stock))
    return True


def collect_all(today, conn):
    """全源を取得し、マスタと価格を保存する。マスタを返す。"""
    raw_dir = os.path.join(BASE, "data", "raw", today)
    os.makedirs(raw_dir, exist_ok=True)
    source_rows = {}

    # フルアヘッド買取
    recs = fa_fetch_records(FA_APP_PRODUCTS, FA_QUERY,
                            FA_TOKEN_PRODUCTS, FA_FIELDS)
    with open(os.path.join(raw_dir, "fullahead.json"), "w",
              encoding="utf-8") as f:
        json.dump(recs, f, ensure_ascii=False)
    fa_rows = parse_fullahead(recs)
    source_rows["fullahead_buy"] = fa_rows
    print("fullahead_buy: records=%d rows=%d" % (len(recs),
                                                 len(fa_rows)),
          flush=True)

    # ゴールデンホビー買取
    source_rows["golden"] = collect_golden()

    # 駿河屋は 2026-12-07 の社長決定で対象外（ブラウザ収集の
    # トークンコスト回避）。日次収集では一切試行しない。
    # collect_surugaya() は将来の復活用に定義だけ残す。

    cards, prices = resolve_master(source_rows)
    store_master(conn, cards, today)
    fetched = {"fullahead_buy": 0, "golden": 0}
    stored = dict.fromkeys(fetched, 0)
    for key, srcs in prices.items():
        for src, price in srcs.items():
            if price is not None:
                fetched[src] += 1
                if store_price(conn, key, src, today, price):
                    stored[src] += 1
    conn.commit()
    record_run(conn, today, "fullahead_buy", fetched["fullahead_buy"],
               stored["fullahead_buy"],
               "records=%d rows=%d" % (len(recs), len(fa_rows)))
    record_run(conn, today, "golden", fetched["golden"],
               stored["golden"],
               "rows=%d" % len(source_rows.get("golden", [])))
    print("master: %d cards" % len(cards), flush=True)
    return cards


# ---------- Yahoo!フリマ ----------
FURIMA_SEARCH = "https://paypayfleamarket.yahoo.co.jp/search/"

# フリマ検索のリクエスト間隔（秒）。取得時間と合わせて実効
# 約5〜6秒/件になる。人間の検索閲覧の範囲に収める設計値
# （アイカツ観測所と同一）。
FURIMA_INTERVAL = 4.0


def furima_search(keyword):
    """検索1ページ目（最大100件）の出品 [(id, title, price)]。

    ヒット0件は HTTP 404 で返るため、出品なしとして [] を返す。
    （アイカツ観測所と同一実装）
    """
    url = FURIMA_SEARCH + urllib.parse.quote(keyword)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept-Language": "ja"})
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            h = r.read().decode("utf-8", errors="ignore")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return []
        raise
    items = {}
    for im in re.finditer(
            r'\{"id":"(z\d+)","title":"((?:[^"\\]|\\.)*)","price":(\d+)', h):
        title = im.group(2)
        if "\\u" in title:
            title = title.encode().decode("unicode_escape", errors="ignore")
        items[im.group(1)] = (title, int(im.group(3)))
    return [(i, t, p) for i, (t, p) in items.items()]


def name_core(name):
    """カード名からキャラ名括弧を除いたコーデ名を返す。

    'ポッピンハートバズリウム(ひまり)【あおい】' →
    'ポッピンハートバズリウム'。括弧は最初の '(' / '（' 以降を
    全て落とす（キャラ名・付記はそこから後ろにしか無い）。
    """
    n = norm(name)
    cut = len(n)
    for ch in ("(", "（"):
        i = n.find(ch)
        if i >= 0:
            cut = min(cut, i)
    return n[:cut].strip()


def name_char(name):
    """カード名のキャラ名（最初の括弧内文字列の先頭トークン）。

    '(ひまり ぷにるんず)' → 'ひまり'、'(つむぎ(プリンセスver.))'
    → 'つむぎ'。括弧が無ければ ''。
    """
    n = norm(name)
    m = re.search(r"[(（]([^()（）]*)", n)
    if not m:
        return ""
    inner = m.group(1).strip()
    if not inner:
        return ""
    return re.split(r"[\s　]", inner)[0]


def _match_norm(s):
    """タイトル照合用の正規化：NFKC＋空白と「！/!」を除去する。

    出品タイトルは『ときせんひよりんコーデ』のように空白を
    落としたり、『ハッピーバースデーえる』のように「！」を
    落としたりするため、そのままでは名前と一致しない。
    """
    t = unicodedata.normalize("NFKC", s or "")
    return re.sub(r"[\s　！!]+", "", t)


# セット売り等のタイトルは単品相場に混ぜない（アイカツと同一）。
SET_WORDS = ("セット", "一式", "コンプリート", "まとめ売り", "まとめ")
# アイプリバースのプリフォト（写真商品）は観測対象外の別商品。
VERSE_WORDS = ("プリフォト",)
# 名前に付く特殊版マーカー。タイトル側と名前側で有無が食い違う
# 出品は別版として扱う。
SPECIAL_MARKERS = ("ぷにるんず", "手つなぎ")


def _furima_context(conn):
    """タイトル照合に使う全体文脈を cards テーブルから作る。

    - cores: 正規化コーデ名 → カード行リスト（最長一致判定用）
    - core_chars: 正規化コーデ名 → そのコーデのキャラ名集合
    - all_chars: 全カードのキャラ名集合
    - sign_colors: サイン種別の色部分（金/青/ピンク…）の集合
    """
    rows = conn.execute(
        "SELECT code, name, card_code, parallel, variant FROM cards"
    ).fetchall()
    cores = {}
    core_chars = {}
    all_chars = set()
    sign_colors = set()
    for code, name, card_code, parallel, variant in rows:
        cn = _match_norm(name_core(name))
        cores.setdefault(cn, []).append({
            "code": code, "name": name, "card_code": card_code,
            "parallel": parallel, "variant": variant or "",
        })
        ch = name_char(name)
        if ch:
            core_chars.setdefault(cn, set()).add(ch)
            all_chars.add(ch)
        if variant and variant.endswith("サイン"):
            sign_colors.add(variant[:-len("サイン")])
    return {"cores": cores, "core_chars": core_chars,
            "all_chars": all_chars, "sign_colors": sign_colors}


def furima_stats_for(items, card, ctx):
    """出品リストから対象カード分を絞り、統計を返す。

    絞り込み（2026-12-07 実測に基づく設計）:
    - コーデ名（キャラ名括弧を除いた名前）がタイトルに含まれる
      こと。前方一致で別コーデ（『…ミント』等）に化ける出品は、
      呼び出し側で「最長一致したコーデ名の出品だけ」を渡すため
      ここでは扱わない。
    - 型番がタイトルに明記され、かつ自カードの型番でない出品は
      別カードとして除外する（OA/APR 系は型番入り出品が実在）。
    - セット売り・複数枚売り・プリフォト（バース）は除外。
    - パラレルは「パラレル」の有無、サイン版は「サイン」の有無と
      色表記で分離する。通常版にサイン入り出品は混ぜない。
    - キャラ名がタイトル（コーデ名を除いた部分）に明記されて
      いれば、そのキャラのカードにだけ寄せる。明記が無い出品は、
      そのコーデのキャラが1種しかいない場合だけ採用する
      （キャラ違いを区別できないため）。
    - 同名の再録（弾違い・プロモ版など、出品タイトルで区別
      できないもの）は分離せず、同じ統計を共有する。
    戻り値: (mean, median, count) / 出品なしは None。
    """
    core_n = _match_norm(name_core(card["name"]))
    char = name_char(card["name"])
    own_code = (card["card_code"] or "").upper()
    variant = card.get("variant") or ""
    sel = []
    for _id, title, price in items:
        t = norm(title)
        tn = _match_norm(title)
        if not core_n or core_n not in tn:
            continue
        if any(w in t for w in SET_WORDS):
            continue
        m = re.search(r"(\d+)\s*枚", t)
        if m and int(m.group(1)) >= 2:
            continue
        if any(w in t for w in VERSE_WORDS):
            continue
        codes = re.findall(r"[A-Z]{1,4}\d*M?-\d{1,3}P?", t.upper())
        if codes and own_code not in codes \
                and (own_code + "P") not in codes:
            continue
        if ("パラレル" in t) != bool(card["parallel"]):
            continue
        is_sign = "サイン" in t
        if variant:
            if not is_sign:
                continue
            color = variant[:-len("サイン")] \
                if variant.endswith("サイン") else ""
            mentioned = [c for c in ctx["sign_colors"]
                         if c and ((c + "サイン") in t
                                   or ("サイン" + c) in t)]
            if mentioned and color not in mentioned:
                continue
        elif is_sign:
            continue
        bad_marker = False
        for mk in SPECIAL_MARKERS:
            if (mk in t) != (mk in (card["name"] or "")):
                bad_marker = True
                break
        if bad_marker:
            continue
        if char:
            rest = tn.replace(core_n, "", 1)
            if char not in rest:
                others = [c for c in ctx["all_chars"]
                          if c != char and c in rest]
                if others:
                    continue
                if len(ctx["core_chars"].get(core_n, set())) > 1:
                    continue
        sel.append(price)
    if not sel:
        return None
    return (round(statistics.mean(sel)), int(statistics.median(sel)),
            len(sel))


def furima_query(card):
    """カードの検索クエリ。型番はタイトルにほぼ現れず単独検索は
    ノイズしか返さない（実測）ため、『アイプリ＋コーデ名』にする。
    """
    return "アイプリ " + name_core(card["name"])


def collect_furima(today, conn, cards, limit=None,
                   interval=FURIMA_INTERVAL, codes=None):
    """買取価格が付いたカードについてフリマ相場を記録する。

    対象は prices に価格行があるカードだけ（=買取データのある
    カード。マスタ全種が該当する想定）。同一クエリ（コーデ名）の
    カードは1リクエストにまとめ、出品ごとに「最長一致した
    コーデ名」を確定してからカード別に集計する（前方一致の
    別コーデへの誤配防止）。
    """
    ctx = _furima_context(conn)
    if cards is None:
        # 買取収集が失敗した場合は DB のマスタから対象を組む
        cards = {r["code"]: r for rows in ctx["cores"].values()
                 for r in rows}
    priced = {r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM prices WHERE price IS NOT NULL")}
    targets = [c for c in cards.values() if c["code"] in priced]
    if codes is not None:
        targets = [c for c in targets if c["code"] in codes]
    groups = {}
    for c in targets:
        groups.setdefault(furima_query(c), []).append(c)
    queries = sorted(groups)
    if limit:
        queries = queries[:limit]
    print("furima: %d unique queries for %d cards (interval %.1fs)"
          % (len(queries), len(targets), interval), flush=True)
    core_list = sorted(ctx["cores"], key=len, reverse=True)
    stored = 0
    with_price = 0
    errors = 0
    for i, q in enumerate(queries):
        try:
            items = furima_search(q)
        except Exception as e:
            print("furima: query %r FAILED %s" % (q, e), file=sys.stderr,
                  flush=True)
            errors += 1
            items = []
            time.sleep(10)
        # 出品ごとに最長一致コーデ名を確定し、このクエリの
        # コーデ名と一致する出品だけを対象にする
        group_core = _match_norm(name_core(groups[q][0]["name"]))
        matched = []
        for it in items:
            tn = _match_norm(it[1])
            best = None
            for cn in core_list:
                if cn and cn in tn:
                    best = cn
                    break
            if best == group_core:
                matched.append(it)
        for c in groups[q]:
            st = furima_stats_for(matched, c, ctx) if matched else None
            if st is None:
                mean = median = None
                count = 0
            else:
                mean, median, count = st
                with_price += 1
            prev = conn.execute(
                """SELECT mean, median, count FROM furima_stats
                   WHERE code = ? ORDER BY date DESC LIMIT 1""",
                (c["code"],)).fetchone()
            if prev and tuple(prev) == (mean, median, count):
                continue
            conn.execute(
                """INSERT OR REPLACE INTO furima_stats
                   (code, date, mean, median, count)
                   VALUES (?, ?, ?, ?, ?)""",
                (c["code"], today, mean, median, count))
            stored += 1
            if count > 0:
                store_price(conn, c["code"], "furima", today, median,
                            count)
        conn.commit()
        if (i + 1) % 25 == 0:
            print("furima: %d/%d queries done (with_price=%d stored=%d "
                  "errors=%d)" % (i + 1, len(queries), with_price, stored,
                                  errors), flush=True)
        if i + 1 < len(queries):
            time.sleep(interval)
    record_run(conn, today, "furima", len(queries), stored,
               "cards_with_price=%d errors=%d interval=%.1fs"
               % (with_price, errors, interval))
    print("furima: done queries=%d cards_with_price=%d stored=%d "
          "errors=%d" % (len(queries), with_price, stored, errors),
          flush=True)
    return with_price


# ---------- 画像の自前配信 (selfhost) ----------
# 他観測所と同方式：画像が無い／死んでいるカードの画像を取得して
# JPG 化し、リポジトリ同梱 (assets/card-img/<slug>.jpg.b64) に
# 切り替える。生成器が dist/assets/card-img/ へ復元する。
# image_url が '/assets/%' のものは store_master 側でも絶対に
# 上書きしない。Pillow が無い環境では何もせずスキップする。

CARD_IMG_DIR = os.path.join(BASE, "assets", "card-img")
B64_LIMIT = 87000


def image_slug(code):
    return re.sub(r"[^a-z0-9-]", "_", code.lower())


def fetch_bytes(url):
    import subprocess
    try:
        proc = subprocess.run(
            ["curl", "-s", "--max-time", "60", "-A", "Mozilla/5.0",
             "-w", "\n%{http_code}", url],
            capture_output=True, timeout=90)
    except Exception:
        return 0, b""
    body, _, code = proc.stdout.rpartition(b"\n")
    try:
        status = int(code.strip())
    except ValueError:
        return 0, b""
    return status, body


def _encode_jpg_b64(im, quality):
    import base64
    import io
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=quality)
    return base64.encodebytes(buf.getvalue())


def _save_selfhost(code, data):
    import io
    from PIL import Image
    im = Image.open(io.BytesIO(data))
    im.load()
    if im.width < 50 or im.height < 50:
        raise ValueError("image too small: %sx%s" % (im.width, im.height))
    if im.mode != "RGB":
        im = im.convert("RGB")
    b64 = _encode_jpg_b64(im, 82)
    if len(b64) > B64_LIMIT:
        for q in (78, 72, 66, 60):
            b64 = _encode_jpg_b64(im, q)
            if len(b64) <= B64_LIMIT:
                break
    if len(b64) > B64_LIMIT:
        w, h = im.size
        for scale in (0.9, 0.8, 0.7, 0.6, 0.5):
            small = im.resize((int(w * scale), int(h * scale)),
                              Image.LANCZOS)
            b64 = _encode_jpg_b64(small, 66)
            if len(b64) <= B64_LIMIT:
                break
    os.makedirs(CARD_IMG_DIR, exist_ok=True)
    path = os.path.join(CARD_IMG_DIR, image_slug(code) + ".jpg.b64")
    with open(path, "wb") as f:
        f.write(b64)
    return "/assets/card-img/%s.jpg" % image_slug(code)


def _url_status(url):
    import subprocess
    out = subprocess.run(
        ["curl", "-sI", "-A", "Mozilla/5.0", "--max-time", "25",
         "-o", "/dev/null", "-w", "%{http_code}", url],
        capture_output=True, text=True).stdout.strip()
    return int(out) if out.isdigit() and out != "000" else None


def selfhost_images(conn, today):
    """画像が NULL のカードと、リモートURLが死んでいるカードを
    自前配信へ切り替える。候補はそのカード自身の記録済みURLと、
    フルアヘッドの画像索引（型番キー）。
    """
    try:
        from PIL import Image  # noqa: F401
    except ImportError:
        print("selfhost: Pillow not available, skipped", file=sys.stderr)
        return 0
    index = {}
    try:
        recs = fa_fetch_records(FA_APP_PRODUCTS, FA_QUERY,
                                FA_TOKEN_PRODUCTS, FA_FIELDS)
        for row in parse_fullahead(recs):
            if row["image_url"]:
                index[(row["card_code"], row["parallel"],
                       row["variant"])] = row["image_url"]
    except Exception as e:
        print("selfhost: fa index failed %s" % e, file=sys.stderr)
    stats = {"saved": 0, "alive": 0, "unresolved": 0, "error": 0}
    rows = conn.execute(
        "SELECT code, card_code, parallel, variant, image_url"
        " FROM cards").fetchall()
    for code, card_code, parallel, variant, url in rows:
        if url and url.startswith("/assets/"):
            if os.path.exists(os.path.join(
                    CARD_IMG_DIR, image_slug(code) + ".jpg.b64")):
                continue
        elif url:
            st = _url_status(url)
            if st is None or st == 200:
                stats["alive"] += 1
                continue
        cands = []
        if url and not url.startswith("/assets/"):
            cands.append(url)
        alt = index.get((card_code, bool(parallel), variant or ""))
        if alt and alt not in cands:
            cands.append(alt)
        data = None
        for cand in cands:
            status, got = fetch_bytes(cand)
            if status == 200 and got:
                data = got
                break
        if data is None:
            stats["unresolved"] += 1
            continue
        try:
            new_path = _save_selfhost(code, data)
        except Exception as e:
            print("selfhost: save failed %s (%s)" % (code, e),
                  file=sys.stderr)
            stats["error"] += 1
            continue
        conn.execute("UPDATE cards SET image_url = ? WHERE code = ?",
                     (new_path, code))
        stats["saved"] += 1
    conn.commit()
    print("selfhost: saved=%d alive=%d unresolved=%d error=%d"
          % (stats["saved"], stats["alive"], stats["unresolved"],
             stats["error"]), flush=True)
    return stats["saved"]


# ---------- 画像の全件自前配信 (selfhost_all, 2026-12-13) ----------
# ラブカ・ホロカ・アイカツ (2026-12-12) と同方式を横展開する。
# リモート画像を全件、自前サーバー配信へ切り替える。
# - 同定は複合キー: 型番単独では扱わない。保存ファイル名 slug は
#   シリーズ|型番|レアリティ|パラレル|バリアント を含み、同一URL・同一画像ハッシュを別名義
#   (名前・レアリティ・パラレル・バリアント違い) が共有する場合は
#   混線の疑いとして載せず未取得に倒す。汎用画像・プレースホルダ・
#   SOLD OUTスタンプも除外する。
# - 取得元URLは収集時に商品行 (商品名+型番+レアリティ等) と紐付けて
#   DBへ保存されたものを第一候補とする。取得元商品名とカード名が
#   一致しない疑いのある画像は使わない (上記共有・重複ハッシュ検査)。
# - 解像度は落とさない。WebP quality=88 で圧縮のみ行う
#   (巨大原画のみ長辺1200px上限。原画がWebPで十分小さい場合は
#   原画バイト列をそのまま使う)。
# - 保存は assets/card-img/<slug>.webp (バイナリ)。生成器が dist へ複写。
#   既存の <slug>.jpg.b64 自前画像はそのまま維持する。
# - 取得できないものは image_url を変えず未取得として件数・コードを
#   記録する (壊れたURLや他カード画像で埋めない)。
# - GitHub Actions では保存した画像をその場で commit/push する
#   (ワークフローの git add 対象外でも翌日消えないため。
#   失敗しても収集・生成・デプロイは止めない)。
# - 取得は curl (fetch_bytes) で行う。フルアヘッド等は urllib だと
#   IncompleteRead が頻発するため (2026-12-13 実測)。

SELFHOST_KIND = "aipri"
_CARD_IMG_DIR_ALL = os.path.join(BASE, "assets", "card-img")
_GENERIC_MARKERS = ("coming-soon", "coming_soon", "noimage", "no-image",
                    "no_image", "placeholder", "llocg0000")
_SLUG_WORDS = (("プレミアム", "premium"), ("金サイン", "gold-sign"),
               ("ピンクサイン", "pink-sign"), ("青サイン", "blue-sign"),
               ("サイン", "sign"), ("パラレル", "parallel"),
               ("★", "star"), ("・", "-"))


def _slug_all(text):
    s = str(text or "")
    for jp, en in _SLUG_WORDS:
        s = s.replace(jp, en)
    s = re.sub(r"[^a-z0-9-]", "_", s.lower())
    s = re.sub(r"_+", "_", s)
    return s.strip("_-")


def _selfhost_slug(row):
    code, name, rarity, series, card_code, parallel, variant, url = row
    if SELFHOST_KIND == "aipri":
        # code 自体が「シリーズ|型番|レアリティ|パラレル|バリアント」
        return _slug_all(code)
    # シャドバ: code=型番 (衝突なし実測済み) にレアリティを足して
    # 複合キー化する (例 bp01-003-lg / bp01-003-gr-premium)
    parts = [code]
    if rarity and rarity != "-":
        parts.append(rarity)
    if parallel:
        parts.append("parallel")
    if variant:
        parts.append(variant)
    return _slug_all("-".join(parts))


def _ensure_pillow():
    try:
        from PIL import Image  # noqa: F401
        return True
    except ImportError:
        pass
    import subprocess
    try:
        subprocess.run([sys.executable, "-m", "pip", "install", "--quiet",
                        "pillow"], timeout=300, check=True)
        from PIL import Image  # noqa: F401
        return True
    except Exception as e:
        print("selfhost_all: Pillow unavailable (%s), skipped" % e,
              file=sys.stderr)
        return False


def _selfhost_candidates(row):
    """row=(code,name,rarity,series,card_code,parallel,variant,url)。"""
    code, name, rarity, series, card_code, parallel, variant, url = row
    cands = []
    if SELFHOST_KIND == "shadoba":
        if url and "price-base.com" in url:
            cands.append(pb_full_image_url(url))
        if url:
            cands.append(url)
        # DBのURLで取れない場合のみ公式画像を候補にする。型番は
        # レアリティ接尾辞 (SP/SL等) を含み全件で衝突が無いことを
        # 実測済みで、保存名は型番+レアリティの複合 slug にする。
        cands += official_image_candidates(card_code or code)
    else:  # aipri: 商品行と紐付いたDBのURLのみ (型番からの推測なし)
        if url:
            cands.append(url)
    out = []
    for u in cands:
        if not u or u in out or not u.startswith("http"):
            continue
        low = u.lower()
        if any(m in low for m in _GENERIC_MARKERS):
            continue
        if "534f4c44204f5554" in low:  # SOLD OUT スタンプ入り
            continue
        out.append(u)
    return out


def _fetch_encode(task):
    """1件取得+圧縮。(row, status, payload) を返す。"""
    row, cands = task
    import hashlib
    import io
    last_status = None
    for cand in cands:
        data = None
        for attempt in range(3):
            status, got = fetch_bytes(cand)
            last_status = status
            if status == 200 and got:
                data = got
                break
        if data is None:
            continue
        try:
            from PIL import Image
            im = Image.open(io.BytesIO(data))
            im.load()
        except Exception:
            last_status = "not-image"
            continue
        w, h = im.size
        if w < 150 or h < 150 or not (0.45 <= w / h <= 2.2):
            last_status = "bad-size %dx%d" % (w, h)
            continue
        digest = hashlib.sha256(data).hexdigest()
        if im.format == "WEBP" and len(data) <= 130000:
            return row, "ok", {"ext": "webp", "data": data, "w": w,
                               "h": h, "src": cand, "sha": digest,
                               "orig_bytes": len(data)}
        rgb = im.convert("RGB")
        if max(rgb.size) > 1200:
            r = 1200 / max(rgb.size)
            rgb = rgb.resize((int(rgb.width * r), int(rgb.height * r)),
                             Image.LANCZOS)
        buf = io.BytesIO()
        rgb.save(buf, "WEBP", quality=88, method=4)
        return row, "ok", {"ext": "webp", "data": buf.getvalue(),
                           "w": w, "h": h, "src": cand, "sha": digest,
                           "orig_bytes": len(data)}
    return row, "unresolved", {"last": last_status, "cands": cands}


def _git_commit_assets():
    """Actions 上で assets/card-img の新規画像を commit/push する。"""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    if os.environ.get("SELFHOST_NO_GIT_COMMIT"):
        return
    import subprocess

    def run(*a):
        return subprocess.run(a, cwd=BASE, capture_output=True,
                              text=True, timeout=1800)
    try:
        run("git", "config", "user.name", "github-actions[bot]")
        run("git", "config", "user.email",
            "41898282+github-actions[bot]@users.noreply.github.com")
        run("git", "add", "assets/card-img")
        if run("git", "diff", "--cached", "--quiet").returncode == 0:
            return
        r = run("git", "commit", "-m", "selfhost card images (auto)")
        if r.returncode != 0:
            print("selfhost_all: git commit failed: %s"
                  % (r.stdout + r.stderr)[-500:], file=sys.stderr)
            return
        run("git", "pull", "--rebase", "origin", "main")
        r = run("git", "push", "origin", "HEAD:main")
        print("selfhost_all: git push assets rc=%d" % r.returncode,
              flush=True)
        if r.returncode != 0:
            print((r.stdout + r.stderr)[-500:], file=sys.stderr)
    except Exception as e:
        print("selfhost_all: git commit/push failed (%s)" % e,
              file=sys.stderr)


def selfhost_all(conn, today, limit=None):
    if not _ensure_pillow():
        return 0
    if limit is None:
        limit = int(os.environ.get("SELFHOST_LIMIT") or 0) or None
    if not limit and os.environ.get("GITHUB_ACTIONS") == "true":
        # 初回一括で日次ジョブをタイムアウトさせないための上限。
        # 残りは翌日以降の実行で続きから取得する (取得済みは kept)。
        limit = 1600
    workers = int(os.environ.get("SELFHOST_WORKERS") or 6)
    rows = conn.execute(
        "SELECT code, name, rarity, series, card_code, parallel,"
        " variant, image_url FROM cards ORDER BY"
        " (SELECT MAX(price) FROM prices WHERE prices.code = cards.code)"
        " DESC").fetchall()
    # 同一URLを別名義で共有するものは混線疑いとして除外
    by_url = {}
    for r in rows:
        if r[7] and r[7].startswith("http"):
            by_url.setdefault(r[7], set()).add(
                (r[1], r[2], r[5], r[6]))
    shared_bad = {u for u, s in by_url.items() if len(s) > 1}
    tasks = []
    kept = 0
    skipped_shared = 0
    for r in rows:
        code, name, rarity, series, card_code, parallel, variant, url = r
        if url and url.startswith("/assets/"):
            fn = os.path.join(_CARD_IMG_DIR_ALL,
                              url.rsplit("/", 1)[-1])
            if os.path.exists(fn) or os.path.exists(fn + ".b64"):
                kept += 1
                continue
            r = (code, name, rarity, series, card_code, parallel,
                 variant, None)
        elif url in shared_bad:
            print("selfhost_all: shared-url skipped %s %s %s"
                  % (code, name, url), file=sys.stderr)
            skipped_shared += 1
            continue
        cands = _selfhost_candidates(r)
        if not cands:
            continue
        tasks.append((r, cands))
    if limit:
        tasks = tasks[:limit]
    print("selfhost_all: targets=%d kept=%d shared_bad=%d"
          % (len(tasks), kept, len(shared_bad)), flush=True)
    os.makedirs(_CARD_IMG_DIR_ALL, exist_ok=True)
    saved = unresolved = dup_hash = 0
    seen_hash = {}
    unresolved_list = []
    from concurrent.futures import ThreadPoolExecutor, as_completed
    done = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_fetch_encode, t) for t in tasks]
        for fut in as_completed(futs):
            row, status, payload = fut.result()
            code, name, rarity = row[0], row[1], row[2]
            ident = (row[1], row[2], row[5], row[6])
            done += 1
            if status != "ok":
                unresolved += 1
                unresolved_list.append((code, name, rarity,
                                        payload.get("last")))
                continue
            prev = seen_hash.get(payload["sha"])
            if prev and prev != ident:
                dup_hash += 1
                unresolved += 1
                unresolved_list.append(
                    (code, name, rarity, "dup-hash with %s" % (prev,)))
                continue
            seen_hash[payload["sha"]] = ident
            slug = _selfhost_slug(row)
            path = os.path.join(_CARD_IMG_DIR_ALL,
                                slug + "." + payload["ext"])
            with open(path, "wb") as f:
                f.write(payload["data"])
            conn.execute(
                "UPDATE cards SET image_url = ? WHERE code = ?",
                ("/assets/card-img/%s.%s" % (slug, payload["ext"]),
                 code))
            saved += 1
            if saved % 100 == 0:
                conn.commit()
            if done % 500 == 0:
                print("selfhost_all: progress %d/%d saved=%d"
                      " unresolved=%d"
                      % (done, len(tasks), saved, unresolved),
                      flush=True)
    conn.commit()
    for code, name, rarity, why in unresolved_list[:50]:
        print("selfhost_all: unresolved %s %s %s (%s)"
              % (code, name, rarity, why), file=sys.stderr)
    note = ("saved=%d kept=%d unresolved=%d dup_hash=%d shared_bad=%d"
            " skipped_shared=%d"
            % (saved, kept, unresolved, dup_hash, len(shared_bad),
               skipped_shared))
    try:
        conn.execute(
            """INSERT INTO runs (date, source, fetched, stored, note)
               VALUES (?, 'selfhost_all', ?, ?, ?)
               ON CONFLICT(date, source) DO UPDATE SET
                 fetched = excluded.fetched,
                 stored = excluded.stored, note = excluded.note""",
            (today, len(tasks), saved, note))
        conn.commit()
    except Exception:
        pass
    print("selfhost_all: " + note, flush=True)
    if saved:
        _git_commit_assets()
    return saved


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source",
                    choices=["fullahead_buy", "golden", "surugaya",
                             "buy", "furima", "all", "selfhost"])
    ap.add_argument("--date", default=None)
    ap.add_argument("--furima-limit", type=int, default=None,
                    help="フリマ検索クエリ数の上限（テスト用）")
    ap.add_argument("--furima-interval", type=float,
                    default=FURIMA_INTERVAL)
    args = ap.parse_args()
    today = args.date or datetime.datetime.now(
        datetime.timezone(datetime.timedelta(hours=9))).strftime("%Y-%m-%d")

    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(SCHEMA)

    failed = []
    cards = None
    if args.source in ("fullahead_buy", "golden", "surugaya", "buy",
                       "furima", "all"):
        try:
            cards = collect_all(today, conn)
        except Exception as e:
            print("buy: FAILED %s" % e, file=sys.stderr)
            failed.append("buy")
    if args.source in ("furima", "all"):
        try:
            collect_furima(today, conn, cards,
                           limit=args.furima_limit,
                           interval=args.furima_interval)
        except Exception as e:
            # フリマ相場は追加データのため、失敗しても買取収集の
            # 成果（と日次ジョブ全体）は止めない
            print("furima: FAILED %s" % e, file=sys.stderr)
    if args.source in ("all", "selfhost"):
        try:
            selfhost_all(conn, today)
        except Exception as e:
            print("selfhost: FAILED %s" % e, file=sys.stderr)
    _flush_unparsed(conn, today)
    _flush_collisions(conn, today)
    conn.close()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
