#!/usr/bin/env python3
"""アイプリカード買取＆相場観測所 サイトアイコンの生成スクリプト。

モチーフ: AI生成の成瀬なるイラスト（プリティーリズム・レインボーライブの
主人公。社長が2026-12-07にアイプリ観測所のアイコンキャラとして選定）。
正方形・淡ピンク背景の生成画像をそのまま活かし、背景色は一切置換しない。

手順:
  1. 生成画像（1600x1600）からクロップする。通常版は顔中心で
     顔が大きく入る構図、maskable 版は少し引いた構図で顔が
     セーフゾーン（中央 80%）に収まるようにする。
  2. クロップ端に近白ピクセルが残った場合は、素材自身の背景色
     （画像左端中央から実測した淡ピンク）で埋めて地を連続させる。
     これは背景の置換ではなく、素材の地の延長である。
  3. 角丸マスクは OS 側が付けるので、画像は正方形いっぱいに描く。

出力: assets/icon/ に base64 形式 (*.b64) で置く。
リポジトリはテキスト転送のみのため、バイナリは card-img と同じ
.b64 方式で同梱し、generate_site.mjs が dist ルートへ復元する。
生成画像の原本も icon-ai/naru-icon-source.webp.b64 として
.b64 形式で保管し、このスクリプト単体で再現できるようにする。
再生成: python3 scripts/make_icon.py
"""
import base64
import io
import os
from collections import deque

import numpy as np
from PIL import Image

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(BASE, "assets", "icon")
SRC_DIR = os.path.join(BASE, "icon-ai")
SRC_WEBP = os.path.join(
    SRC_DIR,
    "media-generation-aipri-naru-icon-0-"
    "f9df3237-c75a-44a0-8f40-51fa0c85c8c9.webp")
SRC_B64 = os.path.join(SRC_DIR, "naru-icon-source.webp.b64")

# クロップ範囲（素材 1600x1600 座標）。顔の範囲はおよそ
# x 520-1090 / y 350-1030、顔中心はおよそ (800, 690)。
# 左上の大きなカール（アホ毛）もなるの特徴なので通常版にも残す。
CROP_NORMAL = (280, 150, 1280, 1150)    # 1000x1000 顔中心
CROP_MASKABLE = (150, 40, 1450, 1340)   # 1300x1300 少し引いた構図

L = 1024  # 論理サイズ


def load_source():
    if os.path.exists(SRC_WEBP):
        return Image.open(SRC_WEBP).convert("RGB")
    with open(SRC_B64) as f:
        raw = base64.decodebytes(f.read().encode("ascii"))
    return Image.open(io.BytesIO(raw)).convert("RGB")


def sample_bg(im):
    """素材自身の背景色（淡ピンク）を左端中央から実測する。"""
    return im.getpixel((30, im.height // 2))


def extend_bg(im, bg):
    """クロップの端に接した近白ピクセルだけを、素材の背景色で埋める。

    キャラ内部の白（衣装等）は端に接していないため
    フラッドフィルでは届かず保持される。
    """
    a = np.asarray(im).astype(int)
    near_white = (a[:, :, 0] > 248) & (a[:, :, 1] > 248) & (a[:, :, 2] > 248)
    h, w = near_white.shape
    mask = np.zeros((h, w), dtype=bool)
    dq = deque()
    for x in range(w):
        for y in (0, h - 1):
            if near_white[y, x] and not mask[y, x]:
                mask[y, x] = True
                dq.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if near_white[y, x] and not mask[y, x]:
                mask[y, x] = True
                dq.append((y, x))
    while dq:
        y, x = dq.popleft()
        for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
            if 0 <= ny < h and 0 <= nx < w and near_white[ny, nx] \
                    and not mask[ny, nx]:
                mask[ny, nx] = True
                dq.append((ny, nx))
    out = a.copy()
    out[mask] = bg
    return Image.fromarray(out.astype(np.uint8))


def render(src_im, crop, bg):
    return extend_bg(src_im.crop(crop), bg).resize((L, L), Image.LANCZOS)


def save_b64(img, name, size=None, fmt="PNG"):
    if size is not None:
        img = img.resize((size, size), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    b64 = base64.encodebytes(buf.getvalue()).decode("ascii")
    with open(os.path.join(OUT_DIR, name + ".b64"), "w") as f:
        f.write(b64)
    return len(buf.getvalue())


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    src = load_source()
    bg = sample_bg(src)
    print(f"sampled background: {bg}")

    # 原本を .b64 でも保管（リポジトリ側で再現可能にするため）
    if os.path.exists(SRC_WEBP) and not os.path.exists(SRC_B64):
        with open(SRC_WEBP, "rb") as f:
            raw = f.read()
        with open(SRC_B64, "w") as f:
            f.write(base64.encodebytes(raw).decode("ascii"))
        print(f"source archived: {SRC_B64}")

    normal = render(src, CROP_NORMAL, bg)
    maskable = render(src, CROP_MASKABLE, bg)

    # プレビュー (リポジトリには入れない作業用)
    preview = "/tmp/aipri-icon-preview.png"
    normal.resize((512, 512), Image.LANCZOS).save(preview)
    normal.resize((48, 48), Image.LANCZOS).save("/tmp/aipri-icon-48.png")
    maskable.resize((512, 512), Image.LANCZOS).save(
        "/tmp/aipri-icon-maskable.png")
    maskable.resize((48, 48), Image.LANCZOS).save(
        "/tmp/aipri-icon-maskable-48.png")

    total = 0
    total += save_b64(normal, "favicon.png", 512)
    total += save_b64(normal, "apple-touch-icon.png", 180)
    total += save_b64(normal, "icon-192.png", 192)
    total += save_b64(normal, "icon-512.png", 512)
    total += save_b64(maskable, "icon-maskable-512.png", 512)

    # favicon.ico (16/32/48 マルチサイズ)
    ico_buf = io.BytesIO()
    normal.resize((256, 256), Image.LANCZOS).save(
        ico_buf, format="ICO", sizes=[(16, 16), (32, 32), (48, 48)])
    with open(os.path.join(OUT_DIR, "favicon.ico.b64"), "w") as f:
        f.write(base64.encodebytes(ico_buf.getvalue()).decode("ascii"))
    total += len(ico_buf.getvalue())

    print(f"icons written to {OUT_DIR} (raw total {total} bytes)")
    print(f"preview: {preview}")


if __name__ == "__main__":
    main()
