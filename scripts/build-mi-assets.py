#!/usr/bin/env python3
"""
Build studio-matted, pixel-locked RGBA WebP assets for the realistic 'mi' character.
Outputs:
  src/assets/mi/{idle,blink,happy,eat,dizzy,paw,tail}.webp
  + optional preview sheet for visual QA.
"""
import os
import sys
from collections import deque
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

BRAIN = "/Users/xiaomi/.gemini/antigravity/brain/5cdf8e63-cc6a-47be-aa6f-fb20d8ef3090"
OUT_DIR = "/Users/xiaomi/Desktop/Antigravity/kurocat 麻薯/src/assets/mi"
PREVIEW_PATH = f"{BRAIN}/mi_stage1_preview.png"

SOURCES = {
    "idle": f"{BRAIN}/mi_idle_raw_1797680194344.jpg",
    "blink": f"{BRAIN}/mi_blink_closed_eyes_1797680258766.jpg",
    "happy": f"{BRAIN}/mi_happy_purring_v2_1797680273341.jpg",
    "eat": f"{BRAIN}/mi_eating_treat_1797680256865.jpg",
    "dizzy": f"{BRAIN}/mi_dizzy_startled_v2_1797680277433.jpg",
    "parts": f"{BRAIN}/silver_tabby_leg_tail_sprites_v2_1797680288074.jpg",
}


def matte_steel_blue(img_rgb: Image.Image, bg_lo=26.0, bg_hi=62.0) -> Image.Image:
    """
    Remove uniform steel-blue (#5C82B2) studio backdrop connected to image border,
    with soft anti-aliased edge alpha and foreground color despill (decontamination).
    """
    arr = np.asarray(img_rgb.convert("RGB"), dtype=np.float32)
    h, w, _ = arr.shape

    # Sample background color from the 4 corners (median for robustness)
    corners = np.concatenate([
        arr[:20, :20].reshape(-1, 3),
        arr[:20, -20:].reshape(-1, 3),
        arr[-20:, :20].reshape(-1, 3),
        arr[-20:, -20:].reshape(-1, 3),
    ], axis=0)
    bg = np.median(corners, axis=0)  # ~ [92, 130, 178]

    # Euclidean distance in RGB + extra weight on blue-vs-red chromaticity
    diff = arr - bg[None, None, :]
    dist = np.sqrt(np.sum(diff * diff, axis=2))
    # Blue dominance: steel-blue has B - R ~ +86; cat fur/toast/ears have B - R <= +18
    br_diff = arr[:, :, 2] - arr[:, :, 0]
    bg_br = float(bg[2] - bg[0])

    # Flood-fill exterior background region from edges so interior shadows/pixels are never touched
    # A pixel can be traversed as exterior background if it is fairly close to bg and noticeably blue
    traversable = (dist < bg_hi + 22.0) & (br_diff > bg_br * 0.28)
    visited = np.zeros((h, w), dtype=bool)
    q = deque()
    for x in range(w):
        if traversable[0, x]:
            visited[0, x] = True
            q.append((0, x))
        if traversable[h - 1, x]:
            visited[h - 1, x] = True
            q.append((h - 1, x))
    for y in range(h):
        if traversable[y, 0] and not visited[y, 0]:
            visited[y, 0] = True
            q.append((y, 0))
        if traversable[y, w - 1] and not visited[y, w - 1]:
            visited[y, w - 1] = True
            q.append((y, w - 1))

    while q:
        cy, cx = q.popleft()
        for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
            if 0 <= ny < h and 0 <= nx < w and not visited[ny, nx] and traversable[ny, nx]:
                visited[ny, nx] = True
                q.append((ny, nx))

    # Dilate exterior region by 3px to include anti-aliased fringe pixels in soft matte zone
    ext_img = Image.fromarray((visited.astype(np.uint8) * 255), mode="L")
    ext_dilated = np.asarray(ext_img.filter(ImageFilter.MaxFilter(7)), dtype=np.uint8) > 0

    # Soft alpha on exterior + fringe zone
    alpha = np.ones((h, w), dtype=np.float32)
    # Combine distance and blue-ness for smooth anti-aliased edge
    t_dist = np.clip((dist - bg_lo) / max(1e-3, bg_hi - bg_lo), 0.0, 1.0)
    t_chroma = np.clip((bg_br * 0.72 - br_diff) / max(1e-3, bg_br * 0.56), 0.0, 1.0)
    soft_a = np.maximum(t_dist, t_chroma * t_dist * 1.15)
    # Smoothstep for clean fur anti-aliasing
    soft_a = np.clip(soft_a, 0.0, 1.0)
    soft_a = soft_a * soft_a * (3.0 - 2.0 * soft_a)

    alpha[ext_dilated] = np.minimum(alpha[ext_dilated], soft_a[ext_dilated])
    # Hard zero deep background
    deep_bg = visited & (dist < bg_lo)
    alpha[deep_bg] = 0.0

    # Color decontamination (un-premultiply background blue out of fringe pixels)
    rgb = arr.copy()
    fringe = ext_dilated & (alpha > 0.02) & (alpha < 0.995)
    if np.any(fringe):
        a_f = np.maximum(alpha[fringe], 0.12)[:, None]
        # Solve C_obs = a * C_fg + (1 - a) * C_bg  =>  C_fg = (C_obs - (1-a)*C_bg) / a
        decontam = (rgb[fringe] - (1.0 - a_f) * bg[None, :]) / a_f
        # Also clamp residual blue spill on fringe so B does not exceed max(R, G) + 6
        max_rg = np.maximum(decontam[:, 0], decontam[:, 1])
        decontam[:, 2] = np.minimum(decontam[:, 2], max_rg + 6.0)
        rgb[fringe] = np.clip(decontam, 0.0, 255.0)

    # Extra mild despill on near-edge pixels (within 5px of background)
    ext_wider = np.asarray(ext_img.filter(ImageFilter.MaxFilter(11)), dtype=np.uint8) > 0
    near_edge = ext_wider & (alpha >= 0.02)
    if np.any(near_edge):
        max_rg = np.maximum(rgb[near_edge, 0], rgb[near_edge, 1])
        excess_b = np.maximum(0.0, rgb[near_edge, 2] - (max_rg + 8.0))
        rgb[near_edge, 2] -= excess_b * 0.85

    # Zero out fully transparent RGB
    rgb[alpha < 0.015] = 0.0
    alpha[alpha < 0.015] = 0.0

    rgba = np.dstack([
        np.clip(rgb, 0, 255).astype(np.uint8),
        np.clip(alpha * 255.0, 0, 255).astype(np.uint8),
    ])
    return Image.fromarray(rgba, mode="RGBA")


def align_and_blend_face(idle_rgba: Image.Image, expr_rgb: Image.Image, mode: str) -> Image.Image:
    """
    Align expr_rgb to idle_rgba (sub-region template match on ears/toast) and
    feather-blend ONLY the facial expression zone onto idle_rgba so silhouette,
    toast collar, ears, and alpha are 100.0% pixel-locked across all expressions.
    """
    idle_arr = np.asarray(idle_rgba, dtype=np.float32)
    expr_arr = np.asarray(expr_rgb.convert("RGB").resize(idle_rgba.size, Image.LANCZOS), dtype=np.float32)
    h, w, _ = idle_arr.shape

    # Quick integer shift search (-6..+6 px) using ears + upper toast anchor strip
    ref_patch = idle_arr[int(h * 0.14):int(h * 0.30), int(w * 0.30):int(w * 0.70), :3]
    best_dx, best_dy, best_err = 0, 0, 1e18
    for dy in range(-5, 6):
        for dx in range(-5, 6):
            y0 = int(h * 0.14) + dy
            y1 = int(h * 0.30) + dy
            x0 = int(w * 0.30) + dx
            x1 = int(w * 0.70) + dx
            cand = expr_arr[y0:y1, x0:x1, :3]
            err = float(np.mean(np.abs(cand - ref_patch)))
            if err < best_err:
                best_err = err
                best_dx, best_dy = dx, dy

    if best_dx != 0 or best_dy != 0:
        shifted = np.zeros_like(expr_arr)
        sy0 = max(0, best_dy)
        sy1 = min(h, h + best_dy)
        sx0 = max(0, best_dx)
        sx1 = min(w, w + best_dx)
        dy0 = max(0, -best_dy)
        dx0 = max(0, -best_dx)
        shifted[dy0:dy0 + (sy1 - sy0), dx0:dx0 + (sx1 - sx0)] = expr_arr[sy0:sy1, sx0:sx1]
        expr_arr = shifted
    print(f"  [{mode}] alignment shift=({best_dx}, {best_dy}), patch_mae={best_err:.2f}")

    # Create smooth elliptical face mask covering eyes + cheeks + nose/mouth inside cat head
    # Head in 1024x1024 source: cx ~ 0.50*w, eyes ~ 0.335*h, mouth ~ 0.45*h, cheeks x ~ 0.34..0.66
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    nx = (xx - w * 0.50) / (w * 0.185)
    ny = (yy - h * 0.395) / (h * 0.135)
    r = np.sqrt(nx * nx + ny * ny)
    # 1.0 inside r <= 0.72, smooth cosine feather to 0.0 at r >= 1.0
    mask = np.clip((1.0 - r) / 0.28, 0.0, 1.0)
    mask = mask * mask * (3.0 - 2.0 * mask)
    mask3 = mask[:, :, None]

    blended_rgb = idle_arr[:, :, :3] * (1.0 - mask3) + expr_arr * mask3
    out = np.dstack([
        np.clip(blended_rgb, 0, 255).astype(np.uint8),
        idle_arr[:, :, 3].astype(np.uint8),
    ])
    return Image.fromarray(out, mode="RGBA")


def crop_to_content(rgba: Image.Image, pad_frac=0.04):
    alpha = np.asarray(rgba)[:, :, 3]
    ys, xs = np.where(alpha > 12)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    bw, bh = x1 - x0, y1 - y0
    px = int(bw * pad_frac)
    py = int(bh * pad_frac)
    x0 = max(0, x0 - px)
    y0 = max(0, y0 - py)
    x1 = min(rgba.width, x1 + px)
    y1 = min(rgba.height, y1 + py)
    return (x0, y0, x1, y1)


def detect_amber_eyes(cropped_idle: Image.Image):
    """Find exact centers & radii of the two amber eyes in the cropped sprite."""
    arr = np.asarray(cropped_idle, dtype=np.float32)
    h, w, _ = arr.shape
    r, g, b, a = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2], arr[:, :, 3]
    # Amber iris pixels: strong yellow-orange inside the head upper-middle band
    amber = (a > 200) & (r > 130) & (g > 85) & (r - b > 65) & (g - b > 35)
    # Restrict to head eye band
    band = np.zeros((h, w), dtype=bool)
    band[int(h * 0.22):int(h * 0.42), int(w * 0.28):int(w * 0.72)] = True
    amber &= band
    results = {}
    for side, (xlo, xhi) in [("left", (0, w // 2)), ("right", (w // 2, w))]:
        ys, xs = np.where(amber[:, xlo:xhi])
        xs = xs + xlo
        if len(xs) > 10:
            cx, cy = float(np.mean(xs)), float(np.mean(ys))
            rx = float(np.percentile(xs, 98) - np.percentile(xs, 2)) * 0.5
            ry = float(np.percentile(ys, 98) - np.percentile(ys, 2)) * 0.5
            results[side] = (cx, cy, rx, ry)
            print(f"  Eye [{side}]: cx={cx:.1f} ({cx/w:.4f}), cy={cy:.1f} ({cy/h:.4f}), rx={rx:.1f} ({rx/w:.4f}), ry={ry:.1f} ({ry/h:.4f})")
    return results


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    print("1. Matting master idle portrait...")
    idle_raw = Image.open(SOURCES["idle"]).convert("RGB")
    idle_rgba = matte_steel_blue(idle_raw)
    bbox = crop_to_content(idle_rgba, pad_frac=0.03)
    print(f"   Master crop bbox={bbox} -> {bbox[2]-bbox[0]}x{bbox[3]-bbox[1]}")

    # Target crisp Retina canvas 512x560 preserving aspect ratio
    crop_w = bbox[2] - bbox[0]
    crop_h = bbox[3] - bbox[1]
    target_w = 512
    target_h = int(round(target_w * crop_h / crop_w))
    print(f"   Target sprite size: {target_w}x{target_h}")

    sprites = {}
    sprites["idle"] = idle_rgba.crop(bbox).resize((target_w, target_h), Image.LANCZOS)
    sprites["idle"].save(f"{OUT_DIR}/idle.webp", "WEBP", quality=92, method=6)

    print("2. Detecting exact eye coordinates on final idle.webp...")
    detect_amber_eyes(sprites["idle"])

    print("3. Pixel-locking & blending expressions onto master idle...")
    for key in ["blink", "happy", "eat", "dizzy"]:
        raw = Image.open(SOURCES[key]).convert("RGB")
        blended = align_and_blend_face(idle_rgba, raw, key)
        final = blended.crop(bbox).resize((target_w, target_h), Image.LANCZOS)
        sprites[key] = final
        final.save(f"{OUT_DIR}/{key}.webp", "WEBP", quality=92, method=6)

    print("4. Matting & splitting realistic paw and tail parts...")
    parts_raw = Image.open(SOURCES["parts"]).convert("RGB")
    parts_rgba = matte_steel_blue(parts_raw)
    pw, ph = parts_rgba.size
    left_half = parts_rgba.crop((0, 0, pw // 2, ph))
    right_half = parts_rgba.crop((pw // 2, 0, pw, ph))

    paw_box = crop_to_content(left_half, pad_frac=0.04)
    paw_crop = left_half.crop(paw_box)
    paw_h = 340
    paw_w = int(round(paw_h * paw_crop.width / paw_crop.height))
    paw_final = paw_crop.resize((paw_w, paw_h), Image.LANCZOS)
    paw_final.save(f"{OUT_DIR}/paw.webp", "WEBP", quality=92, method=6)
    print(f"   paw.webp saved: {paw_w}x{paw_h}")

    tail_box = crop_to_content(right_half, pad_frac=0.04)
    tail_crop = right_half.crop(tail_box)
    tail_h = 380
    tail_w = int(round(tail_h * tail_crop.width / tail_crop.height))
    tail_final = tail_crop.resize((tail_w, tail_h), Image.LANCZOS)
    tail_final.save(f"{OUT_DIR}/tail.webp", "WEBP", quality=92, method=6)
    print(f"   tail.webp saved: {tail_w}x{tail_h}")

    # 5. Build visual QA preview sheet (half dark wallpaper, half light grid)
    cell_w, cell_h = 280, 320
    cols = 4
    rows = 2
    sheet = Image.new("RGBA", (cols * cell_w, rows * cell_h), (28, 32, 42, 255))
    draw = ImageDraw.Draw(sheet)
    # Draw subtle checkerboard on right half to verify clean transparency
    for y in range(0, rows * cell_h, 20):
        for x in range(0, cols * cell_w, 20):
            if ((x // 20) + (y // 20)) % 2 == 0:
                col = (36, 41, 53, 255) if y < cell_h else (228, 232, 238, 255)
            else:
                col = (28, 32, 42, 255) if y < cell_h else (244, 246, 250, 255)
            draw.rectangle([x, y, x + 20, y + 20], fill=col)

    items = [
        ("1. idle (dark bg)", sprites["idle"]),
        ("2. blink", sprites["blink"]),
        ("3. happy", sprites["happy"]),
        ("4. eat", sprites["eat"]),
        ("5. dizzy (light bg)", sprites["dizzy"]),
        ("6. idle (light bg)", sprites["idle"]),
        ("7. paw", paw_final),
        ("8. tail", tail_final),
    ]
    for idx, (label, im) in enumerate(items):
        c = idx % cols
        r_idx = idx // cols
        cx0 = c * cell_w
        cy0 = r_idx * cell_h
        scale = min((cell_w - 30) / im.width, (cell_h - 50) / im.height)
        nw = int(im.width * scale)
        nh = int(im.height * scale)
        thumb = im.resize((nw, nh), Image.LANCZOS)
        px = cx0 + (cell_w - nw) // 2
        py = cy0 + 32 + (cell_h - 44 - nh) // 2
        sheet.alpha_composite(thumb, (px, py))
        txt_col = (240, 244, 250, 255) if r_idx == 0 else (30, 36, 48, 255)
        draw.text((cx0 + 14, cy0 + 10), label, fill=txt_col)

    sheet.convert("RGB").save(PREVIEW_PATH, "PNG")
    print(f"5. Preview sheet saved to {PREVIEW_PATH}")


if __name__ == "__main__":
    main()
