#!/usr/bin/env python3
"""仮アイコン生成（アイプリ観測所）。

キャラクター選定は社長の判断待ちのため、紫グラデーションに
白い星を描いた簡易アイコンを仮置きする。後日キャラクター画像
に差し替える前提。
出力: assets/icon/*.b64（生成器が復元する）。
"""
import base64
import io
import os

from PIL import Image, ImageDraw

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(BASE, "assets", "icon")


def star_points(cx, cy, r_out, r_in, n=5, rot=-90):
    import math
    pts = []
    for i in range(n * 2):
        r = r_out if i % 2 == 0 else r_in
        a = math.radians(rot + i * 180 / n)
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return pts


def draw_icon(size, maskable=False):
    im = Image.new("RGB", (size, size))
    top = (167, 139, 250)     # violet-400
    bottom = (124, 58, 237)   # violet-600
    px = im.load()
    for y in range(size):
        t = y / max(size - 1, 1)
        for x in range(0, size, 8):
            r = int(top[0] + (bottom[0] - top[0]) * t)
            g = int(top[1] + (bottom[1] - top[1]) * t)
            b = int(top[2] + (bottom[2] - top[2]) * t)
            for dx in range(8):
                if x + dx < size:
                    px[x + dx, y] = (r, g, b)
    d = ImageDraw.Draw(im)
    cx = cy = size / 2
    r_out = size * (0.30 if maskable else 0.36)
    r_in = r_out * 0.45
    d.polygon(star_points(cx, cy, r_out, r_in), fill=(255, 255, 255))
    # 小さな星屑
    for (sx, sy, sr) in [(0.22, 0.24, 0.045), (0.80, 0.30, 0.035),
                         (0.74, 0.76, 0.05), (0.26, 0.72, 0.03)]:
        d.polygon(star_points(size * sx, size * sy, size * sr,
                              size * sr * 0.45),
                  fill=(237, 233, 254))
    return im


def save_b64(im, name):
    buf = io.BytesIO()
    im.save(buf, "PNG")
    path = os.path.join(OUT, name + ".b64")
    with open(path, "wb") as f:
        f.write(base64.encodebytes(buf.getvalue()))
    print("wrote", path)


def main():
    os.makedirs(OUT, exist_ok=True)
    save_b64(draw_icon(512), "icon-512.png")
    save_b64(draw_icon(512, maskable=True), "icon-maskable-512.png")
    save_b64(draw_icon(192), "icon-192.png")
    save_b64(draw_icon(180), "apple-touch-icon.png")
    save_b64(draw_icon(32), "favicon.png")
    ico = io.BytesIO()
    draw_icon(256).save(ico, "ICO",
                        sizes=[(16, 16), (32, 32), (48, 48)])
    path = os.path.join(OUT, "favicon.ico.b64")
    with open(path, "wb") as f:
        f.write(base64.encodebytes(ico.getvalue()))
    print("wrote", path)


if __name__ == "__main__":
    main()
