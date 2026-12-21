#!/usr/bin/env python3
"""FTP差分同期デプロイ。

site-build/dist/ の中身を、FTPアカウントの接続先
(rabukaドキュメントルート) 直下へ同期する。
前回デプロイ時のハッシュ一覧 data/deploy-manifest.json と
比較し、変更・追加ファイルだけをアップロードする。
マニフェストにあってローカルから消えたファイルは削除するが、
保護対象 (.user.ini / default_page.png) は決して触らない。

高速化・堅牢化 (2026-12-06、run #8 の30分タイムアウトを受けて):
- アップロードをスレッドプールで並列化 (既定4並列、FTP_WORKERSで変更)。
  ワーカーごとに専用接続を持ち、接続は使い回す。
- ファイル単位でリトライ (既定3回、FTP_RETRIESで変更)。
  失敗時は接続を張り直してから再試行する。
- 進捗を定期的にログ出力し、マニフェストを途中でも保存する
  (チェックポイント)。ジョブが途中で止まっても、成功済みファイルは
  マニフェストに記録されるため、次回は残りだけを送ればよい。
- 全ファイル成功でなくても、成功分はマニフェストに保存してから
  終了コード1で失敗を伝える。

接続情報は環境変数 FTP_HOST / FTP_USER / FTP_PASSWORD
(GitHub Actions Secrets) から読む。任意で FTP_REMOTE_DIR
(既定 "." = 接続先直下)、FTP_TLS=0 で平文FTPに切替。
--dry-run は接続せず差分だけ表示する。
"""
import argparse
import ftplib
import hashlib
import json
import os
import posixpath
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(BASE, "site-build", "dist")
MANIFEST = os.path.join(BASE, "data", "deploy-manifest.json")
PROTECTED = {".user.ini", "default_page.png"}
CHECKPOINT_EVERY = 25  # この件数の成功ごとにマニフェストを保存する


def local_files():
    out = {}
    for root, _dirs, files in os.walk(DIST):
        for fn in files:
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, DIST).replace(os.sep, "/")
            h = hashlib.sha256()
            with open(full, "rb") as f:
                for chunk in iter(lambda: f.read(65536), b""):
                    h.update(chunk)
            out[rel] = h.hexdigest()
    return out


def load_manifest():
    if os.path.exists(MANIFEST):
        with open(MANIFEST, encoding="utf-8") as f:
            return json.load(f)
    return {}


def save_manifest(state):
    os.makedirs(os.path.dirname(MANIFEST), exist_ok=True)
    tmp = MANIFEST + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, sort_keys=True, indent=0)
        f.write("\n")
    os.replace(tmp, MANIFEST)


def env_int(name, default, lo, hi):
    try:
        v = int(os.environ.get(name, "") or default)
    except ValueError:
        v = default
    return max(lo, min(hi, v))


class FtpClient:
    """1スレッド専用のFTP接続。失敗したら張り直す。"""

    def __init__(self, host, user, password, use_tls):
        self.host = host
        self.user = user
        self.password = password
        self.use_tls = use_tls
        self.ftp = None

    def connect(self):
        self.close()
        if self.use_tls:
            ftp = ftplib.FTP_TLS(self.host, timeout=60)
        else:
            ftp = ftplib.FTP(self.host, timeout=60)
        ftp.login(self.user, self.password)
        if isinstance(ftp, ftplib.FTP_TLS):
            ftp.prot_p()
        ftp.set_pasv(True)
        self.ftp = ftp
        return ftp

    def get(self):
        if self.ftp is None:
            self.connect()
        return self.ftp

    def close(self):
        if self.ftp is not None:
            try:
                self.ftp.quit()
            except Exception:
                try:
                    self.ftp.close()
                except Exception:
                    pass
            self.ftp = None


def ensure_remote_dir(ftp, remote_dir):
    if remote_dir in ("", "."):
        return
    parts = remote_dir.strip("/").split("/")
    cur = ""
    for p in parts:
        cur = posixpath.join(cur, p) if cur else p
        try:
            ftp.mkd(cur)
        except ftplib.error_perm:
            pass  # 既存ならOK


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    if not os.path.isdir(DIST):
        print("deploy: dist not found: %s" % DIST, file=sys.stderr)
        return 1

    local = local_files()
    manifest = load_manifest()
    to_upload = sorted(p for p, h in local.items()
                       if manifest.get(p) != h)
    # PDCA 2026-12-15: manifestと本番実物のズレで旧版が残る事故
    # （デジモンXperiaリンク残存・404修正未反映）防止のため、
    # トップと.htaccessは毎回必ずアップロードする。
    for p in ("index.html", ".htaccess"):
        if p in local and p not in to_upload:
            to_upload.append(p)
    to_upload.sort()
    to_delete = sorted(p for p in manifest
                       if p not in local and p not in PROTECTED)
    print("deploy: local=%d upload=%d delete=%d"
          % (len(local), len(to_upload), len(to_delete)), flush=True)
    # PDCA 2026-12-21: トップとカード一覧の収録件数が生成物内で
    # 食い違っていたら公開しない (生成器は同一 pubs を使うため、
    # 食い違いは生成不整合の証拠)。本番で見えた 3316 vs 3317 は
    # 生成不整合ではなく、入口ページが先に送られるFTP差分同期の
    # 部分反映だったため、下の二段階送信とセットで防ぐ。
    def _count(rel):
        fp = os.path.join(DIST, rel)
        if not os.path.isfile(fp):
            return None
        with open(fp, encoding="utf-8", errors="ignore") as f:
            m = re.search(r"収録([0-9,]+)種", f.read())
        return m.group(1) if m else None
    _top, _list = _count("index.html"), _count("all-card/index.html")
    if _top and _list and _top != _list:
        print("deploy: count mismatch in dist top=%s all-card=%s; abort"
              % (_top, _list), file=sys.stderr, flush=True)
        return 1
    # 入口ページ (トップ・一覧・ランキング等のセクションindexと
    # sitemap) は、カード個別ページ等を送り終えてから最後に送る。
    # 先に送ると、デプロイ途中の数十分間、トップと一覧で
    # 収録件数が食い違って見える (2026-12-21 実測)。
    def _is_entry(rel):
        return (rel in ("index.html", "sitemap.xml")
                or (rel.count("/") == 1 and rel.endswith("/index.html")))
    entry_uploads = sorted((p for p in to_upload if _is_entry(p)),
                           key=lambda p: (p == "index.html", p))
    main_uploads = [p for p in to_upload if not _is_entry(p)]
    if args.dry_run:
        for p in to_upload[:20]:
            print("  upload %s" % p)
        if len(to_upload) > 20:
            print("  ... and %d more" % (len(to_upload) - 20))
        for p in to_delete:
            print("  delete %s" % p)
        return 0

    host = os.environ.get("FTP_HOST", "")
    user = os.environ.get("FTP_USER", "")
    password = os.environ.get("FTP_PASSWORD", "")
    remote_dir = os.environ.get("FTP_REMOTE_DIR", ".")
    if not (host and user and password):
        print("deploy: FTP_HOST/FTP_USER/FTP_PASSWORD not set",
              file=sys.stderr)
        return 1
    use_tls = os.environ.get("FTP_TLS", "1") != "0"
    workers = env_int("FTP_WORKERS", 4, 1, 8)
    retries = env_int("FTP_RETRIES", 3, 1, 5)
    print("deploy: workers=%d retries=%d" % (workers, retries), flush=True)

    # マニフェストの作業コピー。成功したファイルだけを反映し、
    # 途中でも保存する (次回実行は残りから再開できる)。
    state = dict(manifest)
    state_lock = threading.Lock()
    progress = {"done": 0, "since_save": 0}
    started = time.time()

    def note_success(rel, digest):
        with state_lock:
            if digest is None:
                state.pop(rel, None)
            else:
                state[rel] = digest
            progress["done"] += 1
            progress["since_save"] += 1
            if progress["since_save"] >= CHECKPOINT_EVERY:
                progress["since_save"] = 0
                save_manifest(state)
                print("deploy: progress %d done (%.0fs)"
                      % (progress["done"], time.time() - started),
                      flush=True)

    # リモートのディレクトリは並列化の前に単独接続で作り切る
    # (MKD の競合を避ける)。
    dirs = set()
    for rel in to_upload:
        d = posixpath.dirname(rel)
        while d:
            dirs.add(d)
            d = posixpath.dirname(d)
    if remote_dir not in ("", "."):
        dirs.add(remote_dir)
    setup = FtpClient(host, user, password, use_tls)
    try:
        ftp = setup.connect()
        for d in sorted(dirs):
            ensure_remote_dir(ftp, d)
    finally:
        setup.close()
    # ワーカーは接続先直下を起点に相対パスで送る。FTP_REMOTE_DIR が
    # 指定された場合は各ワーカー接続でそのディレクトリへ移動する。

    thread_local = threading.local()

    def worker_client():
        client = getattr(thread_local, "client", None)
        if client is None:
            client = FtpClient(host, user, password, use_tls)
            thread_local.client = client
        return client

    def upload_one(rel):
        digest = local[rel]
        client = worker_client()
        last_err = None
        for attempt in range(1, retries + 1):
            try:
                ftp = client.get()
                if remote_dir not in ("", "."):
                    try:
                        ftp.cwd(remote_dir)
                    except ftplib.error_perm:
                        ensure_remote_dir(ftp, remote_dir)
                        ftp.cwd(remote_dir)
                with open(os.path.join(DIST, rel), "rb") as f:
                    ftp.storbinary("STOR " + rel, f, blocksize=65536)
                note_success(rel, digest)
                return None
            except Exception as e:  # 接続断・タイムアウト等は張り直す
                last_err = e
                client.close()
                if attempt < retries:
                    time.sleep(min(2 * attempt, 10))
        return (rel, last_err)

    failures = []

    def run_parallel(rels):
        if not rels:
            return
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(upload_one, rel) for rel in rels]
            for fut in as_completed(futures):
                result = fut.result()
                if result is not None:
                    failures.append(result)
                    print("deploy: FAILED %s (%s)" % result,
                          file=sys.stderr, flush=True)

    # 第1段階: カード個別ページ等の本体。第2段階: 入口ページを
    # 直列で最後に (index.html が本当に最後になるよう直列)。
    run_parallel(main_uploads)
    if entry_uploads:
        print("deploy: uploading %d entry page(s) last"
              % len(entry_uploads), flush=True)
        for rel in entry_uploads:
            result = upload_one(rel)
            if result is not None:
                failures.append(result)
                print("deploy: FAILED %s (%s)" % result,
                      file=sys.stderr, flush=True)

    # 削除は直列で十分 (通常は少数)。
    if to_delete:
        client = FtpClient(host, user, password, use_tls)
        try:
            ftp = client.connect()
            if remote_dir not in ("", "."):
                ftp.cwd(remote_dir)
            for rel in to_delete:
                try:
                    ftp.delete(rel)
                    note_success(rel, None)
                except ftplib.error_perm as e:
                    failures.append((rel, e))
                    print("deploy: delete failed %s (%s)" % (rel, e),
                          file=sys.stderr, flush=True)
        finally:
            client.close()

    with state_lock:
        save_manifest(state)
    elapsed = time.time() - started
    if failures:
        print("deploy: %d file(s) failed in %.0fs; manifest saved with "
              "successful files only, rerun to resume"
              % (len(failures), elapsed), file=sys.stderr, flush=True)
        return 1
    print("deploy: done, manifest updated (%d files) in %.0fs"
          % (len(local), elapsed), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
