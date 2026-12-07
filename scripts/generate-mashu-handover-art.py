#!/usr/bin/env python3
"""Derive the "mashu" (silver American-shorthair tabby) handover art from the
orange-tabby set by recolouring it, and register it in the JSON manifests.

Needs: pillow, numpy.   Usage: python3 scripts/generate-mashu-handover-art.py
Re-runnable: always rebuilds mashu files from the orange-tabby sources.
"""
import json
import os
import numpy as np
from PIL import Image

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'handoverLite', 'art')
SRC, DST = 'orange-tabby', 'mashu'

# value (HSV V) of orange-tabby -> grey level of mashu. Stripes (V<=.75) become charcoal,
# the orange coat (V>=.85) becomes silver.
TONE_X = [0.00, 0.45, 0.62, 0.72, 0.80, 0.88, 0.95, 1.00]
TONE_Y = [0.03, 0.08, 0.12, 0.17, 0.40, 0.70, 0.80, 0.86]
DELTA_GAIN = 2.0  # delta tiles are encoded as 128 +/- diff; stripe contrast grows ~2x


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def rgb_to_hsv(rgb):
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mx = rgb.max(-1)
    mn = rgb.min(-1)
    d = mx - mn
    s = np.where(mx > 1e-6, d / np.maximum(mx, 1e-6), 0.0)
    h = np.zeros_like(mx)
    dd = np.maximum(d, 1e-6)
    h = np.where(mx == r, ((g - b) / dd) % 6, h)
    h = np.where(mx == g, (b - r) / dd + 2, h)
    h = np.where(mx == b, (r - g) / dd + 4, h)
    h = np.where(d < 1e-6, 0.0, h) * 60.0
    return h, s, mx


def recolor(img):
    """img: RGB(A) PIL image -> recoloured PIL image (alpha kept)."""
    rgba = np.asarray(img.convert('RGBA')).astype(np.float32) / 255.0
    rgb, alpha = rgba[..., :3], rgba[..., 3:]
    h, s, v = rgb_to_hsv(rgb)

    # 1) delta tiles: neutral mid-grey (128 +/- diff) -> scale the diff
    spread = rgb.max(-1) - rgb.min(-1)
    is_delta = (spread < 0.075) & (v > 0.24) & (v < 0.78)
    mean = rgb.mean(-1)
    delta_val = np.clip(0.5 + (mean - 0.5) * DELTA_GAIN, 0, 1)
    delta_rgb = np.stack([delta_val, delta_val, delta_val], -1)

    # 2) colour tiles: orange coat -> silver / charcoal, cream stays white
    grey = np.interp(v, TONE_X, TONE_Y)
    white = np.clip(v * 0.99, 0, 1)
    cream_w = smoothstep(0.34, 0.16, s)  # low saturation => white bib / whiskers
    lum = grey * (1 - cream_w) + white * cream_w
    silver = np.stack([lum * 0.965, lum * 0.985, np.clip(lum * 1.025, 0, 1)], -1)

    # keep: golden eyes (hue >= ~38deg, saturated) and pink ears / nose (hue < 18deg or > 340)
    eye = smoothstep(38.0, 42.0, h) * smoothstep(0.35, 0.5, s) * smoothstep(0.45, 0.6, v)
    pink = np.maximum(smoothstep(20.0, 12.0, h), smoothstep(335.0, 345.0, h)) * smoothstep(0.1, 0.2, s)
    keep = np.clip(eye + pink, 0, 1)[..., None]
    # slightly darker amber for mashu's eyes (more brown-gold than the tabby's honey)
    eye_tint = rgb * np.array([0.93, 0.90, 0.80], dtype=np.float32)
    kept = np.where(eye[..., None] > 0.01, eye_tint, rgb)
    out = silver * (1 - keep) + kept * keep

    out = np.where(is_delta[..., None], delta_rgb, out)
    res = np.concatenate([np.clip(out, 0, 1), alpha], -1)
    mode = 'RGBA' if img.mode == 'RGBA' else 'RGB'
    im = Image.fromarray((res * 255 + 0.5).astype(np.uint8))
    return im if mode == 'RGBA' else im.convert('RGB')


def process(rel_src, rel_dst):
    src = os.path.join(ROOT, rel_src)
    dst = os.path.join(ROOT, rel_dst)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    recolor(Image.open(src)).save(dst, 'WEBP', quality=88, method=6)
    print('wrote', rel_dst, os.path.getsize(dst))


def load(rel):
    with open(os.path.join(ROOT, rel), encoding='utf-8') as f:
        return json.load(f)


def dump(rel, data):
    with open(os.path.join(ROOT, rel), 'w', encoding='utf-8', newline='') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))


def main():
    # --- images ---
    for name in ['coat.webp', 'coat-keys.webp', 'face.webp', 'eyes.webp']:
        process(f'cast-guest/{SRC}/{name}', f'cast-guest/{DST}/{name}')
    process(f'cast-resident/{SRC}.webp', f'cast-resident/{DST}.webp')
    process(f'seats/{SRC}.webp', f'seats/{DST}.webp')
    for name in ['coat.json', 'face.json']:
        with open(os.path.join(ROOT, f'cast-guest/{SRC}/{name}'), 'rb') as a, \
                open(os.path.join(ROOT, f'cast-guest/{DST}/{name}'), 'wb') as b:
            b.write(a.read())

    # --- manifests (mashu mirrors orange-tabby's geometry) ---
    d = load('seats/layout.json');            d['patches'][DST] = d['patches'][SRC];   dump('seats/layout.json', d)
    d = load('cast-resident/ruff.json');      d['cast'][DST] = d['cast'][SRC];         dump('cast-resident/ruff.json', d)
    d = load('cast-resident/poses.json')
    d['cast'][DST] = d['cast'][SRC]
    d['coverageEdits'][DST] = d['coverageEdits'][SRC]
    dump('cast-resident/poses.json', d)
    d = load('cast-guest/head-layout.json');  d['channels'][DST] = d['channels'][SRC]; dump('cast-guest/head-layout.json', d)
    print('manifests updated')


if __name__ == '__main__':
    main()
