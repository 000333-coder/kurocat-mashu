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
// Normalized eye & head anchor in idle.webp:
// Left eye: (191.6, 189.6), Right eye: (321.0, 190.1), Head center ~ (256, 208)
const HEAD_ANCHOR_Y_FRAC = 0.282;

const MI_EYES = [
  {
    side: -1 as const,
    cx: 191.6,
    cy: 189.6,
    rx: 22.0,
    ry: 16.4,
    // Natural feline almond eye contour on 512x670 space
    pts: [
      [168.0, 189.5],
      [174.5, 178.5],
      [186.0, 173.2],
      [199.5, 174.2],
      [210.5, 181.2],
      [214.5, 191.5],
      [208.5, 200.5],
      [196.5, 205.5],
      [182.5, 204.2],
      [172.0, 197.8],
    ] as ReadonlyArray<readonly [number, number]>,
  },
  {
    side: 1 as const,
    cx: 321.0,
    cy: 190.1,
    rx: 22.0,
    ry: 16.4,
    pts: [
      [298.0, 191.8],
      [302.0, 181.5],
      [313.0, 174.5],
      [326.5, 173.5],
      [338.0, 178.8],
      [344.5, 189.8],
      [340.5, 198.2],
      [330.0, 204.6],
      [316.0, 205.8],
      [304.0, 200.8],
    ] as ReadonlyArray<readonly [number, number]>,
  },
];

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
   * Crossfades seamlessly from 100% original photographic pixels at rest to smooth
   * live pupil/iris tracking when looking toward the mouse, keys, bobber, or treat.
   */
  private renderLiveAmberEyes(
    ctx: CanvasRenderingContext2D,
    lookX: number,
    lookY: number,
    dilateBoost: number,
  ): void {
    // eyeLookX / eyeLookY are normalized [-1.05..1.05]; map cleanly into 512x670 sprite pixels
    const gx = Math.max(-7.5, Math.min(7.5, lookX * 6.8));
    const gy = Math.max(-5.2, Math.min(5.2, lookY * 4.8));
    const mag = Math.hypot(gx, gy);
    const alpha = Math.max(0, Math.min(1, (mag - 0.35) / 1.9));
    if (alpha <= 0.02) return;

    ctx.save();
    ctx.globalAlpha *= alpha;

    for (const e of MI_EYES) {
      ctx.save();
      this.traceClosedSpline(ctx, e.pts);
      ctx.clip();

      // 1) Deep outer shadowed rim / warm sclera edge
      const bgGrad = ctx.createRadialGradient(
        e.cx + gx * 0.25,
        e.cy + gy * 0.25,
        4,
        e.cx,
        e.cy,
        e.rx * 1.15,
      );
      bgGrad.addColorStop(0.0, '#3a2408');
      bgGrad.addColorStop(0.7, '#221506');
      bgGrad.addColorStop(1.0, '#120b04');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(e.cx - e.rx - 4, e.cy - e.ry - 4, (e.rx + 4) * 2, (e.ry + 4) * 2);

      // 2) Luminous realistic amber-gold feline iris following gaze
      const icx = e.cx + gx;
      const icy = e.cy + gy;
      const irx = e.rx * 0.86;
      const iry = e.ry * 0.94;

      const irisGrad = ctx.createRadialGradient(
        icx,
        icy + iry * 0.14,
        irx * 0.18,
        icx,
        icy,
        irx * 1.02,
      );
      irisGrad.addColorStop(0.0, '#f0b83a');
      irisGrad.addColorStop(0.46, '#df9a20');
      irisGrad.addColorStop(0.78, '#b56e0c');
      irisGrad.addColorStop(0.95, '#683a06');
      irisGrad.addColorStop(1.0, '#2a1804');
      ctx.fillStyle = irisGrad;
      ctx.beginPath();
      ctx.ellipse(icx, icy, irx, iry, 0, 0, Math.PI * 2);
      ctx.fill();

      // Warm golden lower bounce crescent inside iris (matches reference studio lighting!)
      ctx.fillStyle = 'rgba(255, 224, 118, 0.42)';
      ctx.beginPath();
      ctx.ellipse(icx, icy + iry * 0.36, irx * 0.64, iry * 0.36, 0, 0, Math.PI * 2);
      ctx.fill();

      // Subtle radial iris fibers
      ctx.strokeStyle = 'rgba(135, 76, 8, 0.22)';
      ctx.lineWidth = 1.0;
      for (let k = 0; k < 12; k++) {
        const ang = (k / 12) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(icx + Math.cos(ang) * irx * 0.42, icy + Math.sin(ang) * iry * 0.42);
        ctx.lineTo(icx + Math.cos(ang) * irx * 0.92, icy + Math.sin(ang) * iry * 0.92);
        ctx.stroke();
      }

      // 3) Feline almond-round pupil (dilates gently when curious/excited/eating)
      const pcx = icx + gx * 0.18;
      const pcy = icy + gy * 0.16;
      const dil = 1 + Math.max(0, Math.min(0.28, dilateBoost * 0.26));
      const prx = irx * 0.46 * dil;
      const pry = iry * 0.58 * Math.min(1.18, dil);
      ctx.fillStyle = '#0c0b0c';
      ctx.beginPath();
      ctx.ellipse(pcx, pcy, prx, pry, 0, 0, Math.PI * 2);
      ctx.fill();

      // 4) Soft upper-eyelid shadow across top of iris for photorealistic depth
      const lidShadow = ctx.createLinearGradient(0, e.cy - e.ry - 1, 0, e.cy - 2);
      lidShadow.addColorStop(0.0, 'rgba(12, 10, 10, 0.64)');
      lidShadow.addColorStop(0.55, 'rgba(16, 12, 10, 0.24)');
      lidShadow.addColorStop(1.0, 'rgba(16, 12, 10, 0.0)');
      ctx.fillStyle = lidShadow;
      ctx.fillRect(e.cx - e.rx - 4, e.cy - e.ry - 4, (e.rx + 4) * 2, e.ry + 6);

      // 5) Twin studio specular catchlights (matches idle.webp top-left reflection!)
      const hlX = icx - irx * 0.34;
      const hlY = icy - iry * 0.36;
      ctx.fillStyle = 'rgba(255, 253, 248, 0.96)';
      ctx.beginPath();
      ctx.ellipse(hlX, hlY, 3.6, 2.9, -0.35, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = 'rgba(255, 246, 224, 0.52)';
      ctx.beginPath();
      ctx.arc(icx + irx * 0.36, icy + iry * 0.28, 1.6, 0, Math.PI * 2);
      ctx.fill();

      // Crisp dark feline eyeliner rim along outer contour
      this.traceClosedSpline(ctx, e.pts);
      ctx.strokeStyle = 'rgba(16, 14, 14, 0.82)';
      ctx.lineWidth = 3.2;
      ctx.stroke();

      ctx.restore();
    }

    ctx.restore();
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
      this.renderLiveAmberEyes(ctx, p.eyeLookX, p.eyeLookY, dilate);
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
