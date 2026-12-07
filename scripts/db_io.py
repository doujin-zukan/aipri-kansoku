#!/usr/bin/env python3
"""DBのSQLダンプ入出力。

GitHubリポジトリにはSQLiteバイナリではなくSQLテキスト
(data/kansoku.sql) をコミットして持ち回る。Actions側では
restore で data/kansoku.db を復元し、収集・生成後に dump で
SQLへ書き戻してコミットする。
"""
import os
import sqlite3
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE, "data", "kansoku.db")
SQL_PATH = os.path.join(BASE, "data", "kansoku.sql")


def restore():
    if os.path.exists(DB_PATH):
        print("db_io: kansoku.db already exists, skip restore")
        return 0
    if not os.path.exists(SQL_PATH):
        print("db_io: no kansoku.sql, start with empty DB")
        return 0
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    with open(SQL_PATH, encoding="utf-8") as f:
        sql = f.read()
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(sql)
    conn.commit()
    n = conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]
    conn.close()
    print("db_io: restored kansoku.db from kansoku.sql (cards=%d)" % n)
    return 0


def dump():
    if not os.path.exists(DB_PATH):
        print("db_io: kansoku.db not found", file=sys.stderr)
        return 1
    conn = sqlite3.connect(DB_PATH)
    lines = list(conn.iterdump())
    conn.close()
    tmp = SQL_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, SQL_PATH)
    print("db_io: dumped kansoku.sql (%d lines, %d bytes)"
          % (len(lines), os.path.getsize(SQL_PATH)))
    return 0


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "restore":
        sys.exit(restore())
    elif cmd == "dump":
        sys.exit(dump())
    else:
        print("usage: db_io.py restore|dump", file=sys.stderr)
        sys.exit(2)
