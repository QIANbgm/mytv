#!/usr/bin/env python3
"""生成「高级感 · 石墨香槟金」主题壁纸 app_bg.jpg（1280x720）。

用法: python3 -I tools/gen_theme_bg.py <输出路径> [预览输出路径]
底色: 近黑石墨对角渐变; 点缀: 极淡暖金光晕; 细噪点防止电视上出现色带。
"""
import sys

import numpy as np
from PIL import Image

W, H = 1280, 720


def hex_rgb(h):
    h = h.lstrip('#')
    return np.array([int(h[i:i + 2], 16) for i in (0, 2, 4)], dtype=np.float32)


def main():
    out = sys.argv[1]
    preview = sys.argv[2] if len(sys.argv) > 2 else None

    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx, ny = xx / W, yy / H

    # 1) 深墨紫对角渐变
    # 高级感 · 石墨香槟金：近黑石墨对角渐变
    c0, c1 = hex_rgb('#0E0E10'), hex_rgb('#1A191C')
    t = np.clip((nx * 0.6 + ny * 0.4), 0, 1)[..., None]
    img = c0 * (1 - t) + c1 * t

    # 2) 极淡的暖金光晕 (中心x, 中心y, 半径(相对宽), 颜色, 强度)
    glows = [
        (0.10, 0.00, 0.60, '#D4B483', 0.09),  # 左上 香槟金，像顶光
        (0.98, 1.00, 0.55, '#6B5A44', 0.14),  # 右下 暗古铜
    ]
    aspect = H / W
    for cx, cy, r, col, k in glows:
        d2 = ((nx - cx) ** 2 + ((ny - cy) * aspect) ** 2) / (r ** 2)
        a = (k * np.exp(-d2 * 2.2))[..., None]
        img = img * (1 - a) + hex_rgb(col) * a

    # 3) 中下部轻微压暗，突出海报区
    v = np.exp(-(((nx - 0.5) / 0.45) ** 2 + ((ny - 0.62) / 0.35) ** 2))[..., None]
    img = img * (1 - 0.18 * v)

    # 4) 细噪点防色带
    rng = np.random.default_rng(20261127)
    img = img + rng.normal(0, 1.6, img.shape).astype(np.float32)

    arr = np.clip(img, 0, 255).astype(np.uint8)
    im = Image.fromarray(arr, 'RGB')
    im.save(out, 'JPEG', quality=92, optimize=True, subsampling=0)
    if preview:
        im.save(preview, 'PNG')
    print('saved', out, im.size)


if __name__ == '__main__':
    main()
