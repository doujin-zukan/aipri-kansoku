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

    def add(row, price_map):
        series = row["series"]
        key = make_key(series, row["card_code"], row.get("rarity"),
                       row["parallel"], row.get("variant", ""))
        if key not in cards:
            # レアリティ空違いの既存キーがあればそちらへ寄せる
            alt = None
            for k in cards:
                p = k.split("|")
                if (p[0] == series and p[1] == row["card_code"]
                        and p[3] == ("P" if row["parallel"] else "")
                        and p[4] == row.get("variant", "")
                        and (p[2] == "" or not row.get("rarity"))):
                    alt = k
                    break
            if alt:
                key = alt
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
                    key = new_key
        for src, price in price_map.items():
            if price is not None:
                prices[key].setdefault(src, price)

    # 買取表（フルアヘッド）を先に処理してマスタの土台にする
    for row in source_rows.get("fullahead_buy", []):
        add(row, {"fullahead_buy": row["price"]})
    for row in source_rows.get("golden", []):
        add(row, {"golden": row["price"]})
    for row in source_rows.get("surugaya", []):
        add(row, {"surugaya": row["sell"],
                  "surugaya_buy": row["buy"]})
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
               stored["fullahead_buy"], "rows=%d" % len(fa_rows))
    record_run(conn, today, "golden", fetched["golden"],
               stored["golden"], "")
    print("master: %d cards" % len(cards), flush=True)
    return cards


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source",
                    choices=["fullahead_buy", "golden", "surugaya",
                             "all", "selfhost"])
    ap.add_argument("--date", default=None)
    args = ap.parse_args()
    today = args.date or datetime.datetime.now(
        datetime.timezone(datetime.timedelta(hours=9))).strftime("%Y-%m-%d")

    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(SCHEMA)

    if args.source in ("fullahead_buy", "golden", "surugaya", "all"):
        collect_all(today, conn)
    if args.source in ("all", "selfhost"):
        try:
            selfhost_images(conn, today)
        except Exception as e:
            print("selfhost: FAILED %s" % e, file=sys.stderr)
    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
