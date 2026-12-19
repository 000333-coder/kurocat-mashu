import { installActors } from './actors.js';
import { castContact, type CastId } from './cast';
import { prepareSeat } from './seated';
import { prepareAccessories, type AccessoryHead, type CastAccessorySettings } from './accessories';
import { loadHandoverImage, revokeObjectUrlSafe } from './imageLoader';
import { isPooledCanvas, releaseCanvasPool } from './canvasPool.js';
import miIdlePortraitUrl from '../assets/mi/idle.webp';

let sharedMiPortrait: HTMLImageElement | null = null;
let sharedMiPortraitPromise: Promise<HTMLImageElement | null> | null = null;
function ensureMiHandoverPortrait(): HTMLImageElement {
  if (!sharedMiPortrait) {
    const img = new Image();
    img.decoding = 'async';
    img.src = miIdlePortraitUrl;
    sharedMiPortrait = img;
  }
  return sharedMiPortrait;
}
function ensureMiHandoverPortraitReady(): Promise<HTMLImageElement | null> {
  if (sharedMiPortrait && sharedMiPortrait.complete && sharedMiPortrait.naturalWidth > 0) {
    return Promise.resolve(sharedMiPortrait);
  }
  if (!sharedMiPortraitPromise) {
    const img = ensureMiHandoverPortrait();
    sharedMiPortraitPromise = new Promise((resolve) => {
      if (img.complete && img.naturalWidth > 0) {
        resolve(img);
        return;
      }
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
    });
  }
  return sharedMiPortraitPromise;
}

export class HandoverCancelledError extends Error {
  constructor() {
    super('Handover preparation cancelled');
    this.name = 'HandoverCancelledError';
  }
}

export interface ActorScene {
  drawResident(ctx: CanvasRenderingContext2D, seconds: number): unknown;
  drawGuest(ctx: CanvasRenderingContext2D, seconds: number): unknown;
  paintCats(ctx: CanvasRenderingContext2D, seconds: number): void;
  pumpWarmup?(budgetMs: number): void;
  dispose(): void;
}

const urls = import.meta.glob<string>('./art/**/*.{webp,json,png}', {
  eager: true, import: 'default', query: '?url',
});

function url(name: string) {
  const asset = urls['./art/' + name];
  if (!asset) throw new Error('Missing handover asset ' + name);
  return asset;
}

type DrawActorFn = ((
  ctx: CanvasRenderingContext2D,
  seconds: number,
  behind?: (head: AccessoryHead) => void,
) => { pose: string; head?: AccessoryHead } | undefined) & {
  dispose?: () => void;
  pump?: (budgetMs: number) => void;
  isComplete?: () => boolean;
};

type PreparedSeat = Awaited<ReturnType<typeof prepareSeat>>;
type DrawGearFn = Awaited<ReturnType<typeof prepareAccessories>>;

// Short-lived LRU warm cache backed by fixed-slot reusable canvases:
// - Consecutive clicks reuse the exact same GPU canvas slots (O(1) gpu-process memory).
// - After 6s idle, `flushHandoverWarmCache()` shrinks every pooled canvas to 1x1,
//   releases all decoded bitmaps, and signals the host to trim the OS working set.
const WARM_IDLE_TTL_MS = 6_000;
const MAX_WARM_RESIDENTS = 1;
const MAX_WARM_GUESTS = 1;
const MAX_WARM_SEATS = 2;

const warmImages = new Map<string, Promise<HTMLImageElement>>();
const warmImageObjectUrls = new Map<string, string>();
const warmData = new Map<string, Promise<unknown>>();
const warmSeats = new Map<CastId, Promise<PreparedSeat>>();
const warmSeatSlots = new Map<CastId, 0 | 1>();
const warmResidents = new Map<CastId, Promise<DrawActorFn>>();
const warmGuests = new Map<CastId, Promise<DrawActorFn>>();
const pinnedSeats = new Map<CastId, number>();
const pinnedResidents = new Map<CastId, number>();
const pinnedGuests = new Map<CastId, number>();
let warmGear: DrawGearFn | undefined;
let warmGearReady: Promise<void> | undefined;
let activeScenes = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let postFlushTrimTimer: ReturnType<typeof setTimeout> | null = null;
let onWarmCacheFlushed: (() => void) | null = null;
let onActorLayerFlush: (() => void) | null = null;
let onPrepareTrim: (() => void) | null = null;
let lastPrepareTrimAt = 0;
let prepareTrimTimer: ReturnType<typeof setTimeout> | null = null;
let prepareChain: Promise<void> = Promise.resolve();

export function setHandoverCacheFlushedHandler(cb: (() => void) | null): void {
  onWarmCacheFlushed = cb;
}

export function setHandoverActorLayerFlushHandler(cb: (() => void) | null): void {
  onActorLayerFlush = cb;
}

export function setHandoverPrepareTrimHandler(cb: (() => void) | null): void {
  onPrepareTrim = cb;
}

function schedulePostPrepareTrim(): void {
  if (!onPrepareTrim) return;
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (now - lastPrepareTrimAt < 2000 || prepareTrimTimer !== null) return;
  prepareTrimTimer = setTimeout(() => {
    prepareTrimTimer = null;
    lastPrepareTrimAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    onPrepareTrim?.();
  }, 600);
}

function pinKey(map: Map<CastId, number>, key: CastId): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function unpinKey(map: Map<CastId, number>, key: CastId): void {
  const next = (map.get(key) ?? 0) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function disposeSeatPromise(sp: Promise<PreparedSeat>): void {
  void sp
    .then((s) => {
      if (!isPooledCanvas(s.body)) s.body.width = s.body.height = 1;
      if (!isPooledCanvas(s.rest)) s.rest.width = s.rest.height = 1;
    })
    .catch(() => {});
}

function disposeActorPromise(ap: Promise<DrawActorFn>): void {
  void ap
    .then((fn) => {
      fn.dispose?.();
    })
    .catch(() => {});
}

function releaseSharedImageKey(name: string): void {
  const p = warmImages.get(name);
  if (p) {
    warmImages.delete(name);
    void p.then((img) => { img.src = ''; }).catch(() => {});
  }
  const objUrl = warmImageObjectUrls.get(name);
  if (objUrl) {
    warmImageObjectUrls.delete(name);
    revokeObjectUrlSafe(objUrl);
  }
}

/** Source WebP assets that are baked into canvases during prepare* and never drawn at runtime. */
export function isTransientSourceImage(name: string): boolean {
  if (name === 'seats/coverage.webp') return true;
  if (name.startsWith('seats/') && name !== 'seats/tucked.webp') return true;
  if (name === 'cast-resident/coverage.webp') return true;
  if (
    name.startsWith('cast-resident/') &&
    name !== 'cast-resident/ragdoll.webp' &&
    name !== 'cast-resident/ruff.webp'
  ) {
    return true;
  }
  if (name === 'cast-guest/head-coverage.webp') return true;
  if (
    name.startsWith('cast-guest/') &&
    (name.endsWith('/coat.webp') ||
      name.endsWith('/coat-keys.webp') ||
      name.endsWith('/face.webp'))
  ) {
    return true;
  }
  return false;
}

function createScopedArtLoader() {
  const transientEntries: Array<{ promise: Promise<HTMLImageElement>; objectUrl?: string }> = [];
  const load = (name: string): Promise<HTMLImageElement> => {
    if (!isTransientSourceImage(name)) {
      return loadSharedImage(name);
    }
    const entry: { promise: Promise<HTMLImageElement>; objectUrl?: string } = {
      promise: Promise.resolve(null as unknown as HTMLImageElement),
    };
    entry.promise = loadHandoverImage(name, url(name), (objectUrl) => {
      entry.objectUrl = objectUrl;
    });
    transientEntries.push(entry);
    return entry.promise;
  };
  const release = (): void => {
    for (const entry of transientEntries) {
      void entry.promise
        .then((img) => {
          img.src = '';
        })
        .catch(() => {});
      if (entry.objectUrl) {
        revokeObjectUrlSafe(entry.objectUrl);
        entry.objectUrl = undefined;
      }
    }
    transientEntries.length = 0;
  };
  return { load, release };
}

function cancelWarmFlush(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (postFlushTrimTimer !== null) {
    clearTimeout(postFlushTrimTimer);
    postFlushTrimTimer = null;
  }
}

export function flushHandoverWarmCache(): void {
  cancelWarmFlush();
  for (const ap of warmResidents.values()) disposeActorPromise(ap);
  warmResidents.clear();
  for (const ap of warmGuests.values()) disposeActorPromise(ap);
  warmGuests.clear();
  for (const sp of warmSeats.values()) disposeSeatPromise(sp);
  warmSeats.clear();
  warmSeatSlots.clear();
  warmGear?.dispose?.();
  warmGear = undefined;
  warmGearReady = undefined;
  for (const key of Array.from(warmImages.keys())) {
    releaseSharedImageKey(key);
  }
  warmData.clear();
  releaseCanvasPool();
  onActorLayerFlush?.();
}

function scheduleWarmFlush(): void {
  cancelWarmFlush();
  if (activeScenes > 0) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (activeScenes === 0) {
      flushHandoverWarmCache();
      if (onWarmCacheFlushed) {
        postFlushTrimTimer = setTimeout(() => {
          postFlushTrimTimer = null;
          if (activeScenes === 0) {
            onWarmCacheFlushed?.();
          }
        }, 500);
      }
    }
  }, WARM_IDLE_TTL_MS);
}

function evictUnpinnedExcept<V>(
  map: Map<CastId, V>,
  pinned: Map<CastId, number>,
  keep: ReadonlySet<CastId>,
  max: number,
  onEvict?: (val: V, key: CastId) => void,
): void {
  for (const key of Array.from(map.keys())) {
    if (map.size <= max) break;
    if (keep.has(key) || (pinned.get(key) ?? 0) > 0) continue;
    const val = map.get(key);
    map.delete(key);
    if (val !== undefined) onEvict?.(val, key);
  }
}

function touchLru<K, V>(map: Map<K, V>, key: K, val: V): void {
  map.delete(key);
  map.set(key, val);
}

function loadSharedImage(name: string): Promise<HTMLImageElement> {
  let ready = warmImages.get(name);
  if (!ready) {
    const assetUrl = url(name);
    const task = loadHandoverImage(name, assetUrl, (objectUrl) => {
      if (warmImages.get(name) === task) {
        const prev = warmImageObjectUrls.get(name);
        if (prev && prev !== objectUrl) revokeObjectUrlSafe(prev);
        warmImageObjectUrls.set(name, objectUrl);
      } else {
        revokeObjectUrlSafe(objectUrl);
      }
    }).catch((err) => {
      if (warmImages.get(name) === task) {
        warmImages.delete(name);
        const retained = warmImageObjectUrls.get(name);
        if (retained) {
          warmImageObjectUrls.delete(name);
          revokeObjectUrlSafe(retained);
        }
      }
      throw err;
    });
    ready = task;
    warmImages.set(name, ready);
  }
  return ready;
}

function pruneUnusedSharedImages(from: CastId, to: CastId, keepGear: boolean): void {
  const keep = new Set<string>(['seats/tucked.webp']);
  if (from === 'siamese') {
    keep.add('resident-part/motion.webp');
  } else {
    if (from === 'ragdoll') keep.add('cast-resident/ragdoll.webp');
    if (from !== 'black') keep.add('cast-resident/ruff.webp');
  }
  if (to === 'black') {
    keep.add('guest-part/lighting.webp');
    keep.add('guest-part/face.webp');
    keep.add('guest-part/neck.webp');
    keep.add('guest-part/lids.webp');
  } else {
    keep.add('cast-guest/neck.webp');
    keep.add(`cast-guest/${to}/eyes.webp`);
  }
  if (keepGear || warmGear) {
    keep.add('accessories/gear.webp');
  }
  for (const key of Array.from(warmImages.keys())) {
    if (!keep.has(key)) {
      releaseSharedImageKey(key);
    }
  }
}

function loadSharedData(name: string): Promise<any> {
  let ready = warmData.get(name);
  if (!ready) {
    ready = fetch(url(name))
      .then((response) => {
        if (!response.ok) throw new Error('Unavailable handover data ' + name);
        return response.json();
      })
      .catch((err) => {
        if (warmData.get(name) === ready) warmData.delete(name);
        throw err;
      });
    warmData.set(name, ready);
  }
  return ready;
}

function allocateSeatSlot(): 0 | 1 {
  let slot0Used = false;
  for (const s of warmSeatSlots.values()) {
    if (s === 0) slot0Used = true;
  }
  return slot0Used ? 1 : 0;
}

function getSharedSeat(id: CastId, keepIds: ReadonlySet<CastId>): Promise<PreparedSeat> {
  let ready = warmSeats.get(id);
  if (ready) {
    touchLru(warmSeats, id, ready);
    return ready;
  }
  // Free an unpinned seat slot BEFORE writing into its pooled canvas pair so no live seat is overwritten.
  evictUnpinnedExcept(warmSeats, pinnedSeats, keepIds, MAX_WARM_SEATS - 1, (sp, evictedId) => {
    warmSeatSlots.delete(evictedId);
    disposeSeatPromise(sp);
  });
  const slot = allocateSeatSlot();
  warmSeatSlots.set(id, slot);
  ready = (async () => {
    const art = createScopedArtLoader();
    try {
      return await prepareSeat(id, art.load, loadSharedData('seats/layout.json'), slot);
    } finally {
      art.release();
    }
  })().catch((err) => {
    if (warmSeats.get(id) === ready) {
      warmSeats.delete(id);
      warmSeatSlots.delete(id);
    }
    throw err;
  });
  warmSeats.set(id, ready);
  return ready;
}

function getSharedResident(
  id: CastId,
  seat: PreparedSeat,
  isCancelled?: () => boolean,
): Promise<DrawActorFn> {
  let ready = warmResidents.get(id);
  if (ready) {
    touchLru(warmResidents, id, ready);
    return ready;
  }
  // Evict previous resident BEFORE writing into the shared resident pooled canvases.
  evictUnpinnedExcept(warmResidents, pinnedResidents, new Set([id]), 0, (ap) => {
    disposeActorPromise(ap);
  });
  ready = (async () => {
    if (isCancelled?.()) throw new HandoverCancelledError();
    if (id === 'siamese') {
      const actors = installActors(
        (path) => (path === 'base/siamese.webp' ? Promise.resolve(seat.rest) : loadSharedImage(path)),
        loadSharedData,
      );
      await actors.prepareResident();
      if (isCancelled?.()) {
        actors.dispose?.();
        throw new HandoverCancelledError();
      }
      const draw = actors.drawResident as DrawActorFn;
      draw.dispose = () => actors.dispose?.();
      return draw;
    }
    const art = createScopedArtLoader();
    try {
      const { prepareCastResident } = await import('./castResident.js');
      if (isCancelled?.()) throw new HandoverCancelledError();
      const draw = await prepareCastResident(id, art.load, loadSharedData, seat.rest, isCancelled);
      if (!draw || isCancelled?.()) throw new HandoverCancelledError();
      return draw as DrawActorFn;
    } finally {
      art.release();
    }
  })().catch((err) => {
    if (warmResidents.get(id) === ready) warmResidents.delete(id);
    throw err;
  });
  warmResidents.set(id, ready);
  return ready;
}

function getSharedGuest(
  id: CastId,
  seat: PreparedSeat,
  isCancelled?: () => boolean,
): Promise<DrawActorFn> {
  let ready = warmGuests.get(id);
  if (ready) {
    touchLru(warmGuests, id, ready);
    return ready;
  }
  // Evict previous guest BEFORE writing into the shared guest/throat pooled canvases.
  evictUnpinnedExcept(warmGuests, pinnedGuests, new Set([id]), 0, (ap) => {
    disposeActorPromise(ap);
  });
  ready = (async () => {
    if (isCancelled?.()) throw new HandoverCancelledError();
    if (id === 'black') {
      const actors = installActors(
        (path) => (path === 'base/black.webp' ? Promise.resolve(seat.rest) : loadSharedImage(path)),
        loadSharedData,
      );
      await actors.prepareGuest();
      if (isCancelled?.()) {
        actors.dispose?.();
        throw new HandoverCancelledError();
      }
      const draw = actors.drawGuest as DrawActorFn;
      draw.dispose = () => actors.dispose?.();
      return draw;
    }
    const art = createScopedArtLoader();
    let ownershipTransferred = false;
    try {
      const { prepareCastGuest } = await import('./castGuest.js');
      if (isCancelled?.()) throw new HandoverCancelledError();
      ownershipTransferred = true;
      const draw = await prepareCastGuest(
        id,
        art.load,
        loadSharedData,
        seat.body,
        seat.rest,
        isCancelled,
        art.release,
      );
      if (!draw || isCancelled?.()) {
        draw?.dispose?.();
        art.release();
        throw new HandoverCancelledError();
      }
      return draw as DrawActorFn;
    } catch (err) {
      if (!ownershipTransferred) art.release();
      throw err;
    }
  })().catch((err) => {
    if (warmGuests.get(id) === ready) warmGuests.delete(id);
    throw err;
  });
  warmGuests.set(id, ready);
  return ready;
}

function loadSharedGear(): Promise<void> {
  return (warmGearReady ??= prepareAccessories(loadSharedImage)
    .then((paint) => {
      warmGear = paint;
    })
    .catch((err) => {
      warmGearReady = undefined;
      throw err;
    }));
}

/** Prepares a handover scene backed by a serialized fixed-slot canvas pool that auto-flushes when idle. */
export async function prepareActorScene(
  from: CastId,
  to: CastId,
  accessories?: () => CastAccessorySettings,
  isCancelled?: () => boolean,
): Promise<ActorScene> {
  cancelWarmFlush();

  // Serialize preparation so rapid consecutive clicks never run multiple heavy
  // coat-expansion pipelines in parallel or overwrite each other's pooled canvases.
  const prevTurn = prepareChain;
  let releaseTurn!: () => void;
  prepareChain = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });

  await prevTurn;
  if (isCancelled?.()) {
    releaseTurn();
    scheduleWarmFlush();
    throw new HandoverCancelledError();
  }

  const coatFrom: CastId = from === 'mi' ? 'mashu' : from;
  const coatTo: CastId = to === 'mi' ? 'mashu' : to;
  const miReadyPromise = from === 'mi' || to === 'mi' ? ensureMiHandoverPortraitReady() : null;

  activeScenes++;
  pinKey(pinnedResidents, coatFrom);
  pinKey(pinnedGuests, coatTo);
  pinKey(pinnedSeats, coatFrom);
  pinKey(pinnedSeats, coatTo);
  let released = false;

  let drawResidentPose: DrawActorFn | undefined;
  let drawGuest: DrawActorFn | undefined;
  let opening: PreparedSeat;

  const releasePins = () => {
    unpinKey(pinnedResidents, coatFrom);
    unpinKey(pinnedGuests, coatTo);
    unpinKey(pinnedSeats, coatFrom);
    unpinKey(pinnedSeats, coatTo);
    // Do not retain half-baked progressive actors in warm cache if a switch was cancelled early;
    // disposing them immediately releases their transient WebP sources and guarantees seat safety.
    if (drawResidentPose?.isComplete?.() === false && (pinnedResidents.get(coatFrom) ?? 0) === 0) {
      const cached = warmResidents.get(coatFrom);
      if (cached) {
        warmResidents.delete(coatFrom);
        disposeActorPromise(cached);
      }
    }
    if (drawGuest?.isComplete?.() === false && (pinnedGuests.get(coatTo) ?? 0) === 0) {
      const cached = warmGuests.get(coatTo);
      if (cached) {
        warmGuests.delete(coatTo);
        disposeActorPromise(cached);
      }
    }
    evictUnpinnedExcept(warmResidents, pinnedResidents, new Set(), MAX_WARM_RESIDENTS, (ap) => {
      disposeActorPromise(ap);
    });
    evictUnpinnedExcept(warmGuests, pinnedGuests, new Set(), MAX_WARM_GUESTS, (ap) => {
      disposeActorPromise(ap);
    });
    evictUnpinnedExcept(warmSeats, pinnedSeats, new Set(), MAX_WARM_SEATS, (sp, evictedId) => {
      warmSeatSlots.delete(evictedId);
      disposeSeatPromise(sp);
    });
  };

  function activeGear() {
    const gear = accessories?.();
    return gear && (gear.headphones || gear.collar !== 'none') ? gear : undefined;
  }
  try {
    const keepSeats = new Set<CastId>([coatFrom, coatTo]);
    // Prepare seats first into their dedicated 0/1 pool slots so resident & guest can read them safely.
    const fromSeat = await getSharedSeat(coatFrom, keepSeats);
    if (isCancelled?.()) throw new HandoverCancelledError();
    const toSeat = coatFrom === coatTo ? fromSeat : await getSharedSeat(coatTo, keepSeats);
    if (isCancelled?.()) throw new HandoverCancelledError();
    opening = fromSeat;

    const gearNow = activeGear();
    [drawResidentPose, drawGuest] = await Promise.all([
      getSharedResident(coatFrom, fromSeat, isCancelled),
      getSharedGuest(coatTo, toSeat, isCancelled),
      gearNow ? loadSharedGear() : undefined,
      miReadyPromise ?? undefined,
    ]);
    if (isCancelled?.()) throw new HandoverCancelledError();
    pruneUnusedSharedImages(coatFrom, coatTo, Boolean(gearNow));
    schedulePostPrepareTrim();
  } catch (err) {
    activeScenes = Math.max(0, activeScenes - 1);
    releasePins();
    scheduleWarmFlush();
    throw err;
  } finally {
    releaseTurn();
  }

  const residentDraw = drawResidentPose!;
  const guestDraw = drawGuest!;

  function drawResident(ctx: CanvasRenderingContext2D, seconds: number, behind?: (head: AccessoryHead) => void) {
    const pose = residentDraw(ctx, seconds, behind);
    const lift = (seconds - castContact) / .06;
    if (lift > 0 && lift < 1) opening.drawLiftingPaw(ctx, lift);
    return pose;
  }

  function drawMashuHandoverToast(
    ctx: CanvasRenderingContext2D,
    head: AccessoryHead,
    behind: boolean,
  ): void {
    const sc = head.width / 281.47;
    if (!(sc > 0.05)) return;
    const yawRad = (head.yaw * Math.PI) / 180;
    const xCompress = Math.max(0.68, Math.cos(yawRad * 0.85));
    const cx = head.x - Math.sin(yawRad) * 20 * sc;
    const cy = head.y + 56 * sc;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(sc * xCompress, sc);

    const traceToast = (inset = 0) => {
      const rx = 166 - inset;
      const topY = -128 + inset;
      const shoulderY = -68 + inset * 0.5;
      const botY = 126 - inset;
      const sideX = 158 - inset;
      ctx.beginPath();
      ctx.moveTo(-rx * 0.88, shoulderY);
      ctx.bezierCurveTo(-rx * 0.96, topY + 12, -rx * 0.52, topY - 8, 0, topY - 4);
      ctx.bezierCurveTo(rx * 0.52, topY - 8, rx * 0.96, topY + 12, rx * 0.88, shoulderY);
      ctx.bezierCurveTo(sideX + 8, -8, sideX + 12, 68, rx * 0.78, botY - 14);
      ctx.bezierCurveTo(rx * 0.42, botY + 18, -rx * 0.42, botY + 18, -rx * 0.78, botY - 14);
      ctx.bezierCurveTo(-sideX - 12, 68, -sideX - 8, -8, -rx * 0.88, shoulderY);
      ctx.closePath();
    };

    const holeRx = 104;
    const holeBotY = 66;

    if (behind) {
      traceToast(0);
      const crustGrad = ctx.createLinearGradient(0, -132, 0, 140);
      crustGrad.addColorStop(0.0, '#f3a843');
      crustGrad.addColorStop(0.55, '#e8922d');
      crustGrad.addColorStop(1.0, '#d4761a');
      ctx.fillStyle = crustGrad;
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#8b4912';
      ctx.stroke();

      traceToast(21);
      const crumbGrad = ctx.createRadialGradient(0, -10, 36, 0, 16, 166);
      crumbGrad.addColorStop(0.0, '#fdfcf8');
      crumbGrad.addColorStop(0.75, '#f5f1e8');
      crumbGrad.addColorStop(1.0, '#e5dfd1');
      ctx.fillStyle = crumbGrad;
      ctx.fill();
    } else {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(-210, 18);
      ctx.lineTo(-holeRx + 4, 18);
      ctx.quadraticCurveTo(0, holeBotY + 26, holeRx - 4, 18);
      ctx.lineTo(210, 18);
      ctx.lineTo(210, 190);
      ctx.lineTo(-210, 190);
      ctx.closePath();
      ctx.clip();

      traceToast(0);
      const crustGrad = ctx.createLinearGradient(0, -16, 0, 144);
      crustGrad.addColorStop(0.0, '#f2a43e');
      crustGrad.addColorStop(0.6, '#e78d28');
      crustGrad.addColorStop(1.0, '#cf7015');
      ctx.fillStyle = crustGrad;
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#8b4912';
      ctx.stroke();

      ctx.save();
      ctx.translate(0, -6);
      traceToast(23);
      const crumbGrad = ctx.createLinearGradient(0, 12, 0, 114);
      crumbGrad.addColorStop(0.0, '#f3efe6');
      crumbGrad.addColorStop(0.4, '#fcfbf7');
      crumbGrad.addColorStop(1.0, '#ebe5d8');
      ctx.fillStyle = crumbGrad;
      ctx.fill();
      ctx.restore();

      ctx.beginPath();
      ctx.moveTo(-holeRx + 8, 20);
      ctx.quadraticCurveTo(0, holeBotY + 24, holeRx - 8, 20);
      ctx.lineWidth = 10;
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#a4561f';
      ctx.stroke();

      ctx.restore();
    }

    ctx.restore();
  }

  function drawMiHandoverPortrait(ctx: CanvasRenderingContext2D, head: AccessoryHead): void {
    const img = ensureMiHandoverPortrait();
    if (!img.complete || img.naturalWidth === 0) {
      drawMashuHandoverToast(ctx, head, false);
      return;
    }
    const sc = head.width / 281.47;
    if (!(sc > 0.05)) return;
    // head.yaw is in DEGREES (matching drawMashuHandoverToast!)
    const yawRad = (head.yaw * Math.PI) / 180;
    const xCompress = Math.max(0.74, Math.cos(yawRad * 0.72));
    // Crop top 75% of idle.webp (ears + photorealistic silver tabby head + full plush toast collar)
    const sw = img.naturalWidth;
    const sh = Math.round(img.naturalHeight * 0.75);
    const baseW = head.width * 1.94;
    const drawW = baseW * xCompress;
    const drawH = baseW * (sh / sw);

    ctx.save();
    ctx.translate(head.x - Math.sin(yawRad) * 14 * sc, head.y + 18 * sc);
    ctx.rotate(yawRad * 0.12);
    ctx.drawImage(img, 0, 0, sw, sh, -drawW * 0.5, -drawH * 0.44, drawW, drawH);
    ctx.restore();
  }

  function paintActor(
    ctx: CanvasRenderingContext2D,
    time: number,
    draw: DrawActorFn,
    gear?: CastAccessorySettings,
    isMashu = false,
    isMi = false,
  ) {
    ctx.save();
    const paintGear = warmGear;
    const hasGear = Boolean(paintGear && gear);
    if (hasGear || isMashu || isMi) {
      const behind =
        (hasGear && gear!.headphones) || isMashu
          ? (head: AccessoryHead) => {
              if (isMashu) drawMashuHandoverToast(ctx, head, true);
              if (hasGear && gear!.headphones) paintGear!(ctx, head, gear!, true);
            }
          : undefined;
      const head = draw(ctx, time, behind)?.head;
      if (head) {
        if (isMi) drawMiHandoverPortrait(ctx, head);
        else if (isMashu) drawMashuHandoverToast(ctx, head, false);
        if (hasGear) paintGear!(ctx, head, gear!);
      }
    } else {
      draw(ctx, time);
    }
    ctx.restore();
  }

  return {
    drawResident,
    drawGuest: guestDraw,
    paintCats(ctx, seconds) {
      const gear = activeGear();
      // Auto headphones may turn on after the bare actors have started moving.
      if (gear && !warmGearReady) void loadSharedGear().catch(() => {});
      paintActor(ctx, seconds, drawResident, gear, from === 'mashu', from === 'mi');
      paintActor(ctx, seconds, guestDraw, gear, to === 'mashu', to === 'mi');
    },
    pumpWarmup(budgetMs: number) {
      if (released) return;
      const start = performance.now();
      if (residentDraw.pump && residentDraw.isComplete?.() === false) {
        residentDraw.pump(Math.min(budgetMs, 3));
      }
      const remaining = budgetMs - (performance.now() - start);
      if (remaining > 0.4 && guestDraw.pump && guestDraw.isComplete?.() === false) {
        guestDraw.pump(remaining);
      }
    },
    dispose() {
      if (released) return;
      released = true;
      activeScenes = Math.max(0, activeScenes - 1);
      releasePins();
      scheduleWarmFlush();
    },
  };
}
