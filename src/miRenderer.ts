import idleUrl from './assets/mi/idle.webp';
import blinkUrl from './assets/mi/blink.webp';
import happyUrl from './assets/mi/happy.webp';
import eatUrl from './assets/mi/eat.webp';
import dizzyUrl from './assets/mi/dizzy.webp';
import pawUrl from './assets/mi/paw.webp';
import tailUrl from './assets/mi/tail.webp';

export type MiExprKey = 'idle' | 'blink' | 'happy' | 'eat' | 'dizzy';

export interface MiBodyDrawParams {
  hcx: number;
  hcy: number;
  baseX: number;
  baseY: number;
  catHeight: number;
  headTilt: number;
  faceTurnX: number;
  squash: number;
  breath: number;
  eyeLookX: number;
  eyeLookY: number;
  blinkAmount: number;
  squintAmount: number;
  sleepAmount: number;
  chinAmount: number;
  dizzyAmount: number;
  scruffAmount: number;
  scruffSwing: number;
  typingEnergy: number;
  treatActive: boolean;
  mouthOpen: number;
  privacyMode: boolean;
  curiousAmount: number;
  peekAmount: number;
  chromaKeyBg: boolean;
  drawHeadphonesBack?: () => void;
  drawHeadphonesFront?: () => void;
}

export interface MiTailCurve {
  startX: number;
  startY: number;
  cp1X: number;
  cp1Y: number;
  cp2X: number;
  cp2Y: number;
  endX: number;
  endY: number;
  tipSquash: number;
  chromaKeyBg: boolean;
}

interface MiSprites {
  idle: HTMLImageElement;
  blink: HTMLImageElement;
  happy: HTMLImageElement;
  eat: HTMLImageElement;
  dizzy: HTMLImageElement;
  paw: HTMLImageElement;
  tail: HTMLImageElement;
}

// Measured on 512x670 Retina idle.webp
const SPRITE_W = 512;
const SPRITE_H = 670;
const SPRITE_ASPECT = SPRITE_W / SPRITE_H;
// Normalized eye & head anchor in idle.webp (512x670):
// Measured pixel-exact iris bounds:
// Left eye:  x=[170..216], y=[164..205.5], pupil center (193.5, 184.5)
// Right eye: x=[296..341], y=[164..205.5], pupil center (317.8, 184.8)
const HEAD_ANCHOR_Y_FRAC = 0.282;

interface MiEyeSpec {
  side: -1 | 1;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  pupilRx: number;
  pupilRy: number;
  hlX: number;
  hlY: number;
  pts: ReadonlyArray<readonly [number, number]>;
}

const MI_EYES: readonly MiEyeSpec[] = [
  {
    side: -1,
    cx: 193.2,
    cy: 184.6,
    rx: 23.0,
    ry: 20.8,
    pupilRx: 10.2,
    pupilRy: 13.8,
    hlX: 193.0,
    hlY: 174.6,
    // Pixel-verified inner feline eye opening on 512x670 idle.webp & eat.webp
    pts: [
      [170.2, 188.0],
      [173.2, 174.8],
      [183.2, 165.8],
      [195.5, 164.0],
      [207.2, 170.5],
      [214.8, 182.0],
      [215.2, 193.8],
      [206.8, 202.2],
      [194.2, 205.4],
      [181.0, 203.2],
      [172.8, 197.2],
    ],
  },
  {
    side: 1,
    cx: 318.2,
    cy: 184.9,
    rx: 23.0,
    ry: 20.8,
    pupilRx: 10.2,
    pupilRy: 13.8,
    hlX: 311.6,
    hlY: 175.4,
    pts: [
      [296.2, 192.8],
      [297.2, 181.0],
      [304.8, 170.0],
      [316.5, 164.0],
      [328.8, 165.8],
      [338.2, 174.8],
      [341.2, 187.6],
      [338.8, 196.8],
      [330.6, 202.8],
      [318.0, 205.4],
      [305.0, 201.8],
    ],
  },
];

interface CachedIrisPatch {
  canvas: HTMLCanvasElement;
  originX: number;
  originY: number;
}

function evalCubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const m = 1 - t;
  return m * m * m * p0 + 3 * m * m * t * p1 + 3 * m * t * t * p2 + t * t * t * p3;
}

function evalCubicDeriv(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const m = 1 - t;
  return 3 * m * m * (p1 - p0) + 6 * m * t * (p2 - p1) + 3 * t * t * (p3 - p2);
}

/**
 * Photorealistic 2.5D Live2D-style renderer for「mi」(American Shorthair silver tabby
 * with plush toast-bread collar), hooked directly into CatEngine's full spine, paw,
 * tail, peripheral, fishing, treat, scruff, dizzy, privacy, and edge-peek systems.
 */
export class MiRenderer {
  private sprites: MiSprites | null = null;
  private pawTrimCanvas: HTMLCanvasElement | null = null;
  private irisPatches: CachedIrisPatch[] | null = null;

  public ensureSprites(): MiSprites {
    if (this.sprites) return this.sprites;
    const make = (src: string): HTMLImageElement => {
      const img = new Image();
      img.decoding = 'async';
      img.src = src;
      return img;
    };
    this.sprites = {
      idle: make(idleUrl),
      blink: make(blinkUrl),
      happy: make(happyUrl),
      eat: make(eatUrl),
      dizzy: make(dizzyUrl),
      paw: make(pawUrl),
      tail: make(tailUrl),
    };
    return this.sprites;
  }

  public releaseSprites(): void {
    if (!this.sprites) return;
    for (const img of Object.values(this.sprites)) {
      img.src = '';
    }
    this.sprites = null;
    this.pawTrimCanvas = null;
    this.irisPatches = null;
  }

  /**
   * Build a 1:1 photographic pupil-free amber iris patch for each eye directly from
   * idle.webp once after image load. Preserves real lens grain, feline eyeliner, and
   * top-to-bottom upper-lid lighting while seamlessly removing the static pupil/catchlight.
   */
  private ensureIrisPatches(idleImg: HTMLImageElement): CachedIrisPatch[] | null {
    if (this.irisPatches) return this.irisPatches;
    if (!idleImg.complete || idleImg.naturalWidth === 0) return null;

    const PATCH_W = 64;
    const PATCH_H = 60;
    const halfW = PATCH_W / 2;
    const halfH = PATCH_H / 2;
    const patches: CachedIrisPatch[] = [];

    for (const e of MI_EYES) {
      const originX = Math.round(e.cx) - halfW;
      const originY = Math.round(e.cy) - halfH;
      const c = document.createElement('canvas');
      c.width = PATCH_W;
      c.height = PATCH_H;
      const g = c.getContext('2d', { willReadFrequently: true });
      if (!g) return null;
      g.drawImage(idleImg, originX, originY, PATCH_W, PATCH_H, 0, 0, PATCH_W, PATCH_H);

      const imgData = g.getImageData(0, 0, PATCH_W, PATCH_H);
      const data = imgData.data;

      // Sample genuine golden-amber iris pixels per row (left & right bands outside the pupil)
      const rowL = new Float32Array(PATCH_H * 4);
      const rowR = new Float32Array(PATCH_H * 4);
      const rowAll = new Float32Array(PATCH_H * 4);

      for (let py = 0; py < PATCH_H; py++) {
        const sy = originY + py;
        const dy = sy - e.cy;
        for (let px = 0; px < PATCH_W; px++) {
          const sx = originX + px;
          const dx = sx - e.cx;
          const inEye = (dx * dx) / (21 * 21) + (dy * dy) / (19.5 * 19.5);
          if (inEye > 0.96) continue;
          const inPupil = (dx * dx) / (13.4 * 13.4) + (dy * dy) / (17.2 * 17.2);
          if (inPupil < 0.95) continue;

          const idx = (py * PATCH_W + px) * 4;
          const r = data[idx];
          const gr = data[idx + 1];
          const b = data[idx + 2];
          // Genuine amber iris pixel (warm gold, not dark shadow/eyeliner and not white catchlight)
          if (r > 92 && r < 245 && r - b > 30 && gr - b > 12) {
            const base = py * 4;
            rowAll[base] += r;
            rowAll[base + 1] += gr;
            rowAll[base + 2] += b;
            rowAll[base + 3] += 1;
            if (dx < 0) {
              rowL[base] += r;
              rowL[base + 1] += gr;
              rowL[base + 2] += b;
              rowL[base + 3] += 1;
            } else {
              rowR[base] += r;
              rowR[base + 1] += gr;
              rowR[base + 2] += b;
              rowR[base + 3] += 1;
            }
          }
        }
      }

      // Helper to resolve smooth per-row iris RGB (falling back to nearest valid row)
      const getRowColor = (
        arr: Float32Array,
        py: number,
        fallback: Float32Array,
      ): [number, number, number] => {
        const b = py * 4;
        if (arr[b + 3] >= 2) {
          return [arr[b] / arr[b + 3], arr[b + 1] / arr[b + 3], arr[b + 2] / arr[b + 3]];
        }
        if (fallback[b + 3] >= 2) {
          return [
            fallback[b] / fallback[b + 3],
            fallback[b + 1] / fallback[b + 3],
            fallback[b + 2] / fallback[b + 3],
          ];
        }
        for (let dist = 1; dist < PATCH_H; dist++) {
          for (const cand of [py + dist, py - dist]) {
            if (cand >= 0 && cand < PATCH_H && fallback[cand * 4 + 3] >= 2) {
              const cb = cand * 4;
              const n = fallback[cb + 3];
              // Gently darken rows above top-most iris band to match upper-lid shadow
              const shade = py < cand ? Math.max(0.62, 1 - (cand - py) * 0.055) : 1.0;
              return [(fallback[cb] / n) * shade, (fallback[cb + 1] / n) * shade, (fallback[cb + 2] / n) * shade];
            }
          }
        }
        return [198, 136, 36];
      };

      // Smoothly inpaint ONLY the central pupil & specular highlight with row-matched real iris color
      for (let py = 0; py < PATCH_H; py++) {
        const sy = originY + py;
        const dy = sy - e.cy;
        const [lr, lg, lb] = getRowColor(rowL, py, rowAll);
        const [rr, rg, rb] = getRowColor(rowR, py, rowAll);

        for (let px = 0; px < PATCH_W; px++) {
          const sx = originX + px;
          const dx = sx - e.cx;
          const d = Math.hypot(dx / 13.2, dy / 17.2);
          if (d >= 1.22) continue;

          const idx = (py * PATCH_W + px) * 4;
          const origR = data[idx];
          const origG = data[idx + 1];
          const origB = data[idx + 2];

          // Smooth radial feather fully covering the dark pupil & its anti-aliased edge
          let w = 0;
          if (d <= 0.94) {
            w = 1;
          } else {
            const t = (1.22 - d) / (1.22 - 0.94);
            w = t * t * (3 - 2 * t);
          }
          // Only preserve genuinely bright golden iris pixels in the outer feather zone
          if (d > 0.96 && origR > 132 && origG > 86 && origR - origB > 38) {
            w *= 0.35;
          }
          if (w <= 0.005) continue;

          // Interpolate horizontally between left and right real iris bands at this exact y
          const hx = Math.max(0, Math.min(1, (dx + 14) / 28));
          // Slight warm golden glow toward inner iris ring (matches real feline iris optics)
          const innerBoost = 1 + (1 - Math.min(1, d)) * 0.05;
          // Subtle deterministic photographic grain so fill never looks flat
          const grain = (((px * 73 + py * 139) % 11) - 5) * 0.9;

          const fillR = Math.max(0, Math.min(255, (lr * (1 - hx) + rr * hx) * innerBoost + grain));
          const fillG = Math.max(0, Math.min(255, (lg * (1 - hx) + rg * hx) * innerBoost + grain * 0.8));
          const fillB = Math.max(0, Math.min(255, (lb * (1 - hx) + rb * hx) * innerBoost + grain * 0.4));

          data[idx] = Math.round(origR * (1 - w) + fillR * w);
          data[idx + 1] = Math.round(origG * (1 - w) + fillG * w);
          data[idx + 2] = Math.round(origB * (1 - w) + fillB * w);
        }
      }

      g.putImageData(imgData, 0, 0);
      patches.push({ canvas: c, originX, originY });
    }

    this.irisPatches = patches;
    return patches;
  }

  private traceClosedSpline(
    ctx: CanvasRenderingContext2D,
    pts: ReadonlyArray<readonly [number, number]>,
  ): void {
    const n = pts.length;
    if (n < 3) return;
    const last = pts[n - 1];
    const first = pts[0];
    ctx.beginPath();
    ctx.moveTo((last[0] + first[0]) * 0.5, (last[1] + first[1]) * 0.5);
    for (let i = 0; i < n; i++) {
      const cur = pts[i];
      const nxt = pts[(i + 1) % n];
      ctx.quadraticCurveTo(cur[0], cur[1], (cur[0] + nxt[0]) * 0.5, (cur[1] + nxt[1]) * 0.5);
    }
    ctx.closePath();
  }

  /**
   * Realistic feline amber-gold Live2D eye gaze layer on the 512x670 sprite space.
   * Uses a real photographic pupil-free iris patch sampled from idle.webp inside the
   * pixel-exact eye opening so the amber iris ALWAYS fills the entire eye socket
   * (zero dark gap under the upper lid, zero fake black outline, zero double-pupil ghosting).
   */
  private renderLiveAmberEyes(
    ctx: CanvasRenderingContext2D,
    idleImg: HTMLImageElement,
    lookX: number,
    lookY: number,
    dilateBoost: number,
    isEat: boolean,
  ): void {
    const patches = this.ensureIrisPatches(idleImg);
    if (!patches) return;

    // Gentle, natural feline gaze travel in 512x670 sprite pixels (stays comfortably inside iris)
    const gx = Math.max(-5.4, Math.min(5.4, lookX * 4.9));
    const gy = Math.max(-3.2, Math.min(3.6, lookY * 3.4));
    const dil = 1 + Math.max(0, Math.min(0.22, dilateBoost * 0.16 + (isEat ? 0.08 : 0)));

    for (let i = 0; i < MI_EYES.length; i++) {
      const e = MI_EYES[i];
      const patch = patches[i];

      ctx.save();
      this.traceClosedSpline(ctx, e.pts);
      ctx.clip();

      // 1) 100% opaque real photographic pupil-free amber iris — fills the full eye socket
      ctx.drawImage(patch.canvas, patch.originX, patch.originY);

      // 2) Soft photorealistic feline almond-oval pupil (100% opaque core + optical soft rim)
      const pcx = e.cx + gx;
      const pcy = e.cy + gy;
      const prx = e.pupilRx * dil;
      const pry = e.pupilRy * Math.min(1.14, dil);

      // Subtle warm golden inner iris sheen around pupil edge
      const glowGrad = ctx.createRadialGradient(pcx, pcy + 2.0, prx * 0.85, pcx, pcy, prx * 1.65);
      glowGrad.addColorStop(0.0, 'rgba(255, 226, 138, 0.18)');
      glowGrad.addColorStop(1.0, 'rgba(255, 226, 138, 0.0)');
      ctx.fillStyle = glowGrad;
      ctx.beginPath();
      ctx.ellipse(pcx, pcy, prx * 1.65, pry * 1.35, 0, 0, Math.PI * 2);
      ctx.fill();

      // Draw soft-edged vertical-almond pupil matching real camera depth-of-field
      ctx.save();
      ctx.translate(pcx, pcy);
      ctx.scale(prx * 1.13, pry * 1.1);
      const pupilGrad = ctx.createRadialGradient(0, 0, 0.0, 0, 0, 1.0);
      pupilGrad.addColorStop(0.0, '#070607');
      pupilGrad.addColorStop(0.76, '#0a090a');
      pupilGrad.addColorStop(0.89, 'rgba(18, 12, 8, 0.86)');
      pupilGrad.addColorStop(1.0, 'rgba(42, 26, 8, 0.0)');
      ctx.fillStyle = pupilGrad;
      ctx.beginPath();
      ctx.arc(0, 0, 1.0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // 3) Fixed soft upper-eyelid cast shadow (anchored to eyelid, NOT pupil, for 3D socket depth)
      const lidShadow = ctx.createLinearGradient(0, e.cy - 21.5, 0, e.cy - 7.5);
      lidShadow.addColorStop(0.0, 'rgba(12, 9, 6, 0.42)');
      lidShadow.addColorStop(0.5, 'rgba(16, 12, 8, 0.14)');
      lidShadow.addColorStop(1.0, 'rgba(16, 12, 8, 0.0)');
      ctx.fillStyle = lidShadow;
      ctx.fillRect(e.cx - 26, e.cy - 23, 52, 18);

      // 4) Real studio softbox catchlight (tracks smoothly across upper-left of pupil)
      const hlX = e.hlX + gx * 0.48;
      const hlY = e.hlY + gy * 0.36;
      const hlR = isEat ? 4.4 : 3.2;
      const hlGrad = ctx.createRadialGradient(hlX, hlY, hlR * 0.22, hlX, hlY, hlR);
      hlGrad.addColorStop(0.0, 'rgba(255, 255, 255, 0.98)');
      hlGrad.addColorStop(0.55, 'rgba(255, 253, 248, 0.86)');
      hlGrad.addColorStop(1.0, 'rgba(255, 250, 240, 0.0)');
      ctx.fillStyle = hlGrad;
      ctx.beginPath();
      ctx.ellipse(hlX, hlY, hlR * 1.08, hlR * 0.92, -0.25, 0, Math.PI * 2);
      ctx.fill();

      // Tiny secondary lower-right studio bounce reflection
      const hl2X = pcx + prx * 0.56;
      const hl2Y = pcy + pry * 0.44;
      const hl2Grad = ctx.createRadialGradient(hl2X, hl2Y, 0.2, hl2X, hl2Y, 1.9);
      hl2Grad.addColorStop(0.0, 'rgba(255, 246, 224, 0.44)');
      hl2Grad.addColorStop(1.0, 'rgba(255, 246, 224, 0.0)');
      ctx.fillStyle = hl2Grad;
      ctx.beginPath();
      ctx.arc(hl2X, hl2Y, 1.9, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    }
  }

  /**
   * Draw「mi」photorealistic body + toast collar + dynamic expression + Live2D amber eyes
   * + optional headphones, aligned 1:1 to CatEngine's live spine & head coordinates.
   */
  public drawBody(ctx: CanvasRenderingContext2D, p: MiBodyDrawParams): void {
    const sprites = this.ensureSprites();
    const idleImg = sprites.idle;
    if (!idleImg || !idleImg.complete || idleImg.naturalWidth === 0) return;

    // Select expression based on CatEngine's live emotional/action state
    let exprKey: MiExprKey = 'idle';
    if (p.dizzyAmount > 0.24 && !p.privacyMode) {
      exprKey = 'dizzy';
    } else if (p.privacyMode || p.sleepAmount > 0.56 || p.blinkAmount > 0.52) {
      exprKey = 'blink';
    } else if ((p.treatActive && p.mouthOpen > 0.14) || p.mouthOpen > 0.34) {
      exprKey = 'eat';
    } else if (p.squintAmount > 0.32 || p.chinAmount > 0.26) {
      exprKey = 'happy';
    }

    const activeImg = sprites[exprKey];
    const drawImg =
      activeImg && activeImg.complete && activeImg.naturalWidth > 0 ? activeImg : idleImg;

    // Fit sprite cleanly to CatEngine's body proportions (catHeight ~272px):
    // Head center sits cleanly at ~28.2% down from sprite top so torso nestles cozily behind the keyboard!
    const drawH = p.catHeight * 1.17;
    const drawW = drawH * SPRITE_ASPECT;

    // Subtle organic breathing + squash + scruff stretch
    const scruffStretch = Math.min(1, p.scruffAmount);
    const scaleX =
      1 + p.squash * 0.045 - scruffStretch * 0.055 + Math.sin(p.breath * 0.7) * 0.006;
    const scaleY =
      1 - p.squash * 0.04 + scruffStretch * 0.085 - Math.sin(p.breath * 0.7) * 0.005;

    // Head-anchored transform so tilt, scruff swing, crown, headphones, and privacy paws all lock!
    const pivotX = p.hcx + p.faceTurnX * 0.18;
    const pivotY = p.hcy;
    const spriteLeft = -drawW * 0.5;
    const spriteTop = -drawH * HEAD_ANCHOR_Y_FRAC;

    // Headphones back pass (behind ears/head)
    if (p.drawHeadphonesBack) {
      ctx.save();
      ctx.translate(p.hcx, p.hcy - 7);
      ctx.rotate(p.headTilt);
      ctx.scale(0.98, 0.98);
      p.drawHeadphonesBack();
      ctx.restore();
    }

    ctx.save();
    ctx.translate(pivotX, pivotY);
    ctx.rotate(p.headTilt * 0.88 + p.scruffAmount * p.scruffSwing * 0.14);
    ctx.scale(scaleX, scaleY);

    // Subtle grounding drop shadow behind body when not chroma-keyed
    if (!p.chromaKeyBg && p.peekAmount < 0.25) {
      ctx.save();
      ctx.fillStyle = 'rgba(20, 22, 30, 0.16)';
      ctx.beginPath();
      ctx.ellipse(0, spriteTop + drawH * 0.955, drawW * 0.28, 7.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Draw main expression sprite
    ctx.drawImage(drawImg, spriteLeft, spriteTop, drawW, drawH);

    // Live2D realistic amber eye gaze when eyes are open (idle or eating treat!)
    if ((exprKey === 'idle' || exprKey === 'eat') && !p.privacyMode) {
      ctx.save();
      ctx.translate(spriteLeft, spriteTop);
      ctx.scale(drawW / SPRITE_W, drawH / SPRITE_H);
      const dilate = Math.max(p.curiousAmount, p.treatActive ? 0.65 : 0);
      this.renderLiveAmberEyes(ctx, idleImg, p.eyeLookX, p.eyeLookY, dilate, exprKey === 'eat');
      ctx.restore();
    }

    // Soft natural warm cheek blush under petting / chin rub / rapid typing heat
    const blushA = Math.min(
      0.52,
      Math.max(p.squintAmount * 0.42, p.chinAmount * 0.45, Math.max(0, p.typingEnergy - 0.55) * 0.5),
    );
    if (blushA > 0.04 && !p.privacyMode && exprKey !== 'dizzy') {
      const cheeks = [
        { x: spriteLeft + drawW * 0.345, y: spriteTop + drawH * 0.335 },
        { x: spriteLeft + drawW * 0.655, y: spriteTop + drawH * 0.335 },
      ];
      for (const ch of cheeks) {
        const grad = ctx.createRadialGradient(ch.x, ch.y, 1, ch.x, ch.y, 14);
        grad.addColorStop(0, `rgba(244, 134, 154, ${blushA.toFixed(3)})`);
        grad.addColorStop(0.6, `rgba(244, 152, 168, ${(blushA * 0.42).toFixed(3)})`);
        grad.addColorStop(1, 'rgba(244, 152, 168, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.ellipse(ch.x, ch.y, 14, 7.5, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();

    // Headphones front pass (ear cups & boom mic over cheeks)
    if (p.drawHeadphonesFront) {
      ctx.save();
      ctx.translate(p.hcx, p.hcy - 7);
      ctx.rotate(p.headTilt);
      ctx.scale(0.98, 0.98);
      p.drawHeadphonesFront();
      ctx.restore();
    }
  }

  /**
   * Build a gently top-feathered copy of paw.webp once so shoulders blend softly
   * beneath the plush toast-bread collar with zero harsh seam!
   */
  private ensureSoftShoulderPaw(pawImg: HTMLImageElement): HTMLCanvasElement | HTMLImageElement {
    if (this.pawTrimCanvas) return this.pawTrimCanvas;
    if (!pawImg.complete || pawImg.naturalWidth === 0) return pawImg;
    try {
      const c = document.createElement('canvas');
      c.width = pawImg.naturalWidth;
      c.height = pawImg.naturalHeight;
      const g = c.getContext('2d');
      if (!g) return pawImg;
      g.drawImage(pawImg, 0, 0);
      // Single full-height destination-in mask: feather top 16% of shoulder softly, keep lower 84% 100% opaque!
      g.globalCompositeOperation = 'destination-in';
      const grad = g.createLinearGradient(0, 0, 0, c.height);
      grad.addColorStop(0.0, 'rgba(0,0,0,0.0)');
      grad.addColorStop(0.07, 'rgba(0,0,0,0.68)');
      grad.addColorStop(0.16, 'rgba(0,0,0,1.0)');
      grad.addColorStop(1.0, 'rgba(0,0,0,1.0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, c.width, c.height);
      this.pawTrimCanvas = c;
      return c;
    } catch {
      return pawImg;
    }
  }

  /**
   * Draw「mi」photorealistic silver-tabby arm + fluffy 4-toed white paw from shoulder (sx, sy)
   * to paw target (px, py). Used for keyboard typing, mouse clicking, trackpad, tablet stylus,
   * gamepad holding, fishing rod, treat hugging, grooming, and privacy eye-covering!
   */
  public drawArm(
    ctx: CanvasRenderingContext2D,
    side: 'left' | 'right',
    sx: number,
    sy: number,
    px: number,
    py: number,
    squash: number,
    isSmear = false,
  ): void {
    const sprites = this.ensureSprites();
    const pawImg = sprites.paw;
    if (!pawImg || !pawImg.complete || pawImg.naturalWidth === 0) return;

    const src = this.ensureSoftShoulderPaw(pawImg);
    // When reaching downward/forward (typing, mouse, gamepad, fishing), tuck shoulder root
    // cleanly underneath the plush toast collar bottom crust so arms emerge naturally below the toast!
    // When lifting upward (e.g. privacy mode covering eyes), keep shoulder unshifted.
    const shoulderDrop = py > sy - 10 ? 18 : 0;
    const adjSy = sy + shoulderDrop;
    const dx = px - sx;
    const dy = py - adjSy;
    const len = Math.max(14, Math.hypot(dx, dy));
    // paw.webp points straight DOWN (+Y), so angle offset is atan2(dy, dx) - PI/2
    const angle = Math.atan2(dy, dx) - Math.PI / 2;

    // Natural plump cat-arm width + subtle key-strike squash widening
    const baseW = 30.5 * (1 + Math.max(0, squash) * 0.15);
    const drawLen = len + 13; // extend slightly past paw center so rounded toes land right on keycap!

    ctx.save();
    if (isSmear) {
      ctx.globalAlpha *= 0.42;
    }

    // Tactile contact shadow on desk/keycap directly beneath the white paw
    if (!isSmear) {
      const shAlpha = 0.22 + Math.max(0, squash) * 0.16;
      ctx.fillStyle = `rgba(18, 20, 28, ${shAlpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.ellipse(px, py + 4.5, 13.5 + squash * 3.0, 5.2 + squash * 1.2, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.translate(sx, adjSy);
    ctx.rotate(angle);
    if (side === 'right') {
      ctx.scale(-1, 1);
    }
    // Draw from y = -4 (tucked cleanly under toast collar bottom crust) down to y = drawLen - 4
    ctx.drawImage(src, -baseW * 0.5, -4, baseW, drawLen);
    ctx.restore();
  }

  /**
   * Draw「mi」idle seated resting paws gently tucked at the bottom of the chest
   * so seated idle state looks 100% cohesive with the realistic silver-tabby portrait!
   */
  public drawIdleSeatedPaw(
    ctx: CanvasRenderingContext2D,
    side: 'left' | 'right',
    topX: number,
    topY: number,
    botX: number,
    botY: number,
  ): void {
    const sprites = this.ensureSprites();
    const pawImg = sprites.paw;
    if (!pawImg || !pawImg.complete || pawImg.naturalWidth === 0) return;
    const src = this.ensureSoftShoulderPaw(pawImg);

    const sign = side === 'left' ? -1 : 1;
    // Start idle front legs right beneath the plush toast collar bottom crust (matching reference photo!)
    const startX = topX + sign * 25;
    const startY = topY + 23;
    const endX = botX + sign * 21;
    const endY = botY + 2;
    const dx = endX - startX;
    const dy = endY - startY;
    const len = Math.max(22, Math.hypot(dx, dy));
    const angle = Math.atan2(dy, dx) - Math.PI / 2;

    ctx.save();
    ctx.fillStyle = 'rgba(18, 20, 28, 0.18)';
    ctx.beginPath();
    ctx.ellipse(endX, endY + 2, 12.5, 4.5, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.translate(startX, startY);
    ctx.rotate(angle);
    if (side === 'right') ctx.scale(-1, 1);
    ctx.drawImage(src, -14.0, -3, 28, len + 9);
    ctx.restore();
  }

  /**
   * Draw「mi」realistic white furry paw tips gripping flush around the left/right screen edge
   * during Edge Peek mode!
   */
  public drawEdgePeekPaw(
    ctx: CanvasRenderingContext2D,
    anchorX: number,
    py: number,
    dir: 1 | -1,
    side: -1 | 1,
  ): void {
    const sprites = this.ensureSprites();
    const pawImg = sprites.paw;
    if (!pawImg || !pawImg.complete || pawImg.naturalWidth === 0) return;

    // Crop the lower 42% of paw.webp (the fluffy white 4-toed paw + striped wrist)
    const sw = pawImg.naturalWidth;
    const sh = pawImg.naturalHeight;
    const sy = Math.floor(sh * 0.56);
    const cropH = sh - sy;

    ctx.save();
    ctx.translate(anchorX, py);
    // Rotate so the 4 white toes point INWARD from the screen border (dir=+1 means right/inward from left edge)
    ctx.scale(dir, side < 0 ? 1 : -1);
    ctx.rotate(-Math.PI / 2);
    // Paw tip extends to +18px inward from the edge, wrist tucks behind the edge at -20px
    ctx.drawImage(pawImg, 0, sy, sw, cropH, -14.5, -18, 29, 38);
    ctx.restore();
  }

  /**
   * Draw「mi」realistic plush white paw cupping over eyes in Privacy Mode.
   */
  public drawPrivacyPawCap(
    ctx: CanvasRenderingContext2D,
    side: 'left' | 'right',
    px: number,
    py: number,
  ): void {
    const sprites = this.ensureSprites();
    const pawImg = sprites.paw;
    if (!pawImg || !pawImg.complete || pawImg.naturalWidth === 0) return;

    const sign = side === 'left' ? -1 : 1;
    const sw = pawImg.naturalWidth;
    const sh = pawImg.naturalHeight;
    // Lower fluffy white paw portion
    const sy = Math.floor(sh * 0.66);
    const cropH = sh - sy;

    ctx.save();
    ctx.translate(px, py);
    // Flip toes upward & slightly inward like a shy cat cupping its eyes
    ctx.rotate(Math.PI - sign * 0.22);
    if (side === 'right') ctx.scale(-1, 1);
    ctx.drawImage(pawImg, 0, sy, sw, cropH, -17, -14, 34, 30);
    ctx.restore();
  }

  /**
   * Draw「mi」photorealistic charcoal-ringed silver-tabby tail warped smoothly along
   * CatEngine's live cubic Bézier spine (supports idle sway, sleep curl, stretch,
   * scruff dangle, angry desk thump, and tail-key right-edge slapping!).
   */
  public drawTail(ctx: CanvasRenderingContext2D, curve: MiTailCurve): void {
    const sprites = this.ensureSprites();
    const tailImg = sprites.tail;
    if (!tailImg || !tailImg.complete || tailImg.naturalWidth === 0) return;

    const { startX, startY, cp1X, cp1Y, cp2X, cp2Y, endX, endY, tipSquash } = curve;
    const sw = tailImg.naturalWidth;
    const sh = tailImg.naturalHeight;

    // 18 overlapping texture strips from root (t=0, bottom of tail.webp) to tip (t=1, top of tail.webp)
    const SEGMENTS = 18;
    const pts: Array<{ x: number; y: number; ang: number }> = [];
    for (let i = 0; i <= SEGMENTS; i++) {
      const t = i / SEGMENTS;
      const x = evalCubic(startX, cp1X, cp2X, endX, t);
      const y = evalCubic(startY, cp1Y, cp2Y, endY, t);
      const dx = evalCubicDeriv(startX, cp1X, cp2X, endX, t);
      const dy = evalCubicDeriv(startY, cp1Y, cp2Y, endY, t);
      pts.push({ x, y, ang: Math.atan2(dy, dx) });
    }

    ctx.save();
    for (let i = 0; i < SEGMENTS; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const tMid = (i + 0.5) / SEGMENTS;
      const mx = (p0.x + p1.x) * 0.5;
      const my = (p0.y + p1.y) * 0.5;
      const segLen = Math.max(2, Math.hypot(p1.x - p0.x, p1.y - p0.y));
      const segAng = Math.atan2(p1.y - p0.y, p1.x - p0.x);

      // tail.webp has root at bottom (y=sh) and tip at top (y=0),
      // so source slice moves upward from sh -> 0 as t goes 0 -> 1.
      const srcY1 = sh * (1 - i / SEGMENTS);
      const srcY0 = sh * (1 - (i + 1) / SEGMENTS);
      const srcH = Math.max(1, srcY1 - srcY0);

      // Natural plush tail thickness (slightly thicker mid-tail, gently squashed at tip on key slap)
      const tipBoost = i >= SEGMENTS - 3 ? 1 + tipSquash * 0.18 : 1;
      const dstW = (24.5 - tMid * 2.5) * tipBoost;
      // Overlap each slice by 36% along curve direction for silky zero-gap bending!
      const dstH = segLen * 1.36 + 1.4;

      ctx.save();
      ctx.translate(mx, my);
      // In tail.webp, tip points UP (-Y). Rotate +PI/2 from curve tangent so -Y aligns with +segAng!
      ctx.rotate(segAng + Math.PI / 2);
      ctx.drawImage(
        tailImg,
        0,
        Math.max(0, srcY0 - 0.5),
        sw,
        Math.min(sh - Math.max(0, srcY0 - 0.5), srcH + 1.0),
        -dstW * 0.5,
        -dstH * 0.5,
        dstW,
        dstH,
      );
      ctx.restore();
    }
    ctx.restore();
  }
}
