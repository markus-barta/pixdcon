/**
 * What the page asks of the OpenPaper renders (PIXD-190): the queue and the
 * cache with what the page needs to name a render, the cache by photo, which
 * renders a photo of the chooser has, how a comparison on the frame stands,
 * a failed render tried again, and samples of the frame's own photo in every
 * look and mixing method.
 *
 * Everything here reads the delivery state (openpaper.js) and the render
 * jobs; nothing here moves a frame's pointer, its playlist or its schedule.
 * The two things it starts are renders at background priority, through the
 * same `rendered()` as every other render: under the memory guard, the
 * failure backoff and the queue's limits, and behind whatever a frame or
 * the page waits for.
 *
 * A frame's fetch comes first, always. A sample render runs only while a
 * page asks for it: each page that shows a frame's samples holds a lease
 * on the ones it asked for, renewed with every question. A lease is a
 * claim on those render keys like a frame's own (render-jobs.js): a render
 * stops when nobody claims its key any more, whichever frame's page or
 * which frame started it. A small picture is one decode in the frames' one
 * render worker: few at a time, at background priority, a bounded number
 * waiting; one more is refused and the page asks again.
 *
 * A sample is not a small render: it is the full picture the frame would
 * get, in the cache under the key that picture has. Choosing the look or the
 * method a sample shows finds its render there. What the page gets of it is
 * a small picture of that render (the panel seen from a distance) and a crop
 * of its ink dots.
 *
 * Owner: frames worker.
 */

import sharp from "sharp";
import { HttpError } from "../core/errors.js";
import { LOOKS, METHODS, RESEARCH, comparisonMethods, picturePatch, preset } from "./looks.js";
import { openPaperOrientation } from "./openpaper.js";
import { POOL_UNAVAILABLE } from "./render-pool.js";
import { isSent } from "./sent-photos.js";

/** The long side of a sample's picture: two device pixels per pixel of a look card. */
export const SAMPLE_LONG_SIDE = 640;
/** The ink dots of a sample's crop, along each side. */
export const SAMPLE_DOTS = 28;
/** Where the crop is taken when the picture has dots to show there, as a share of the upright picture: the middle of what a look card shows of it. */
const DOTS_AT = { portrait: [0.5, 0.41], landscape: [0.5, 0.5] };
/** What a look card shows of an upright picture: its width by this share of it, the rest cut at this share from the top (frames.css `.lk-img`). */
const CARD_SHAPE = 3 / 4;
const CARD_FROM_TOP = 0.3;
/** Small pictures kept in memory: two pages of looks and methods. */
const DERIVED_KEPT = 48;
/** Small pictures made at once (each a decode in the one render worker), and how many more may wait their turn. */
export const DERIVE_AT_ONCE = 2;
export const DERIVE_WAITING = 32;
/** How long a page's question for samples holds them: several of its questions while one renders (2 s apart). */
export const SAMPLE_LEASE_MS = 15_000;
/** Pages whose samples are held at once, over all frames; one more takes the place of the lease that ends first. */
const SAMPLE_LEASES = 64;
/** What a page may call itself (`?consumer=`). */
export const CONSUMER = /^[A-Za-z0-9_-]{8,64}$/;
/** Photos of the cache in one answer, at most. */
export const CACHE_PAGE_MAX = 60;

/** What a look sets, without its own name: for the page, which says what was changed from it. */
export function looksView() {
  return Object.fromEntries(
    LOOKS.map((name) => [name, Object.fromEntries(Object.entries(preset(name)).filter(([key]) => key !== "look"))]),
  );
}

export class OpenPaperAdmin {
  /** @param {import('./openpaper.js').OpenPaperFrames} openpaper */
  constructor(openpaper) {
    this.op = openpaper;
    /** Small pictures by "<render key>/<turn>/<crop>" (the crop the render was in when they were made from it), least
     * recently asked for first. @type {Map<string, {view: Buffer, dots: Buffer, guid: string, geometry: string}>} */
    this.derived = new Map();
    /** @type {Map<string, Promise<{view: Buffer, dots: Buffer, guid: string, geometry: string}>>} */
    this.deriving = new Map();
    /** Decodes in the worker now, and the ones waiting for a turn. */
    this.decoding = 0;
    /** @type {Array<() => void>} */
    this.turns = [];
    /** Who asks for which sample renders, by holder ("page/<frame>/<consumer>"): each render's key with how it is
     * asked for, so a sample that is tried again can be. @type {Map<string, {frame: string, samples: Map<string, {guid: string, patch: Record<string, unknown>}>, until: number}>} */
    this.leases = new Map();
    /** The sleep until the next lease ends, while there is one. @type {AbortController|null} */
    this.sweeping = null;
    this.stopped = false;
  }

  /** The service stops: no lease is waited for any more, and none is taken. */
  stop() {
    this.stopped = true;
    this.sweeping?.abort();
    this.sweeping = null;
    this.leases.clear();
  }

  /** @param {string} guid @returns {string|null} the day a photo was taken; null for a card and for a photo that left the album */
  #taken(guid) {
    return this.op.deps.album.photo(guid)?.taken ?? null;
  }

  /** The cache's totals, the queue, the last outcomes and what failed, each with the day its photo was taken. */
  stats() {
    const stats = this.op.jobs.stats();
    const dated = (/** @type {{guid: string}} */ row) => ({ ...row, taken: this.#taken(row.guid) });
    return {
      ...stats,
      queue: stats.queue.map(dated),
      recent: stats.recent.map(dated),
      failures: stats.failures.map(dated),
    };
  }

  /**
   * The cache by photo, the largest first: one answer per page of the list.
   * A test card's renders are a group of their own (guid "test-card").
   *
   * @param {number} offset @param {number} limit
   */
  cachePhotos(offset, limit) {
    /** @type {Map<string, {guid: string, bytes: number}>} */
    const groups = new Map();
    for (const row of this.op.cache.entries.values()) {
      const group = groups.get(row.guid) ?? { guid: row.guid, bytes: 0 };
      group.bytes += row.bytes;
      groups.set(row.guid, group);
    }
    const sorted = [...groups.values()]
      .map((group) => ({ ...group, taken: this.#taken(group.guid) }))
      .sort((a, b) => b.bytes - a.bytes || (b.taken ?? "").localeCompare(a.taken ?? "") || a.guid.localeCompare(b.guid));
    return {
      total: sorted.length,
      offset,
      limit,
      photos: sorted.slice(offset, offset + limit).map((group) => ({ ...group, renders: this.op.variants(group.guid) })),
    };
  }

  /**
   * Which renders the photos of a frame's chooser have, by guid; only photos
   * that have one. `fits`: it is the render this frame would show of the
   * photo now, so the photo comes without waiting.
   *
   * @param {string} name
   * @returns {Record<string, Array<{look: string, mixing: string, kind: string, fits: boolean}>>}
   */
  photoRenders(name) {
    const op = this.op;
    /** @type {Map<string, import('./render-cache.js').Entry[]>} */
    const byGuid = new Map();
    for (const row of op.cache.entries.values()) {
      if (row.kind === "card") continue;
      const rows = byGuid.get(row.guid) ?? [];
      rows.push(row);
      byGuid.set(row.guid, rows);
    }
    if (byGuid.size === 0) return {};
    const visible = new Set(op.photos(name).map((photo) => photo.guid));
    const numbering = op.numbering();
    /** @type {Record<string, Array<{look: string, mixing: string, kind: string, fits: boolean}>>} */
    const answer = {};
    for (const [guid, rows] of byGuid) {
      if (!visible.has(guid)) continue;
      const request = op.request(name, guid, false, false, { numbering });
      const key = op.fallback(request) ? op.request(name, guid, false, true, { numbering }).key : request.key;
      answer[guid] = rows.map((row) => ({ look: row.look, mixing: row.mixing, kind: row.kind, fits: row.kind === "photo" && row.key === key }));
    }
    return answer;
  }

  /**
   * How the comparison on a frame stands, null without one: its photo, its
   * four methods in the quarters' order (none twice: looks.js
   * comparisonMethods), the method the photo has now (`current`: its own
   * look counts), its render, and whether the frame fetched it (`offered`:
   * the last real request was answered with it) and acknowledged it
   * (`deliveredAt`: a later request named that answer).
   *
   * Both are said of this comparison alone, the render under this key. A
   * comparison sent anew with other settings is another render: until the
   * frame fetched that one, neither holds, whatever was on the frame before.
   *
   * @param {string} name
   */
  comparison(name) {
    const op = this.op;
    const c = op.client(name);
    const committed = op.deps.clients.beforeOffer.get(c) ?? c;
    if (!committed.comparisonPhoto || !op.playback(name, committed).card) return null;
    const guid = committed.comparisonPhoto;
    const request = op.request(name, guid, true);
    const { state, progress, etaMs, error } = op.jobs.status(request);
    const offered = committed.lastPicture;
    const last = offered?.key === request.key && offered.geometry &&
      offered.geometry === op.geometryFor(name, guid, true) ? offered : null;
    // The frame's validator named the answer that carried this render: the action that waited for it then says when.
    const named = last ? (committed.pictureActions ?? []).findLast((entry) => entry.deliveredAt !== null && entry.etag === last.etag) : undefined;
    return {
      id: request.key,
      guid,
      taken: this.#taken(guid),
      methods: comparisonMethods(request.mixing),
      current: request.mixing,
      state,
      progress,
      etaMs,
      error,
      offered: last !== null,
      // Automatic crop corrections have no page action of their own.
      deliveredAt: named?.deliveredAt ?? (last && committed.validatedPicture?.etag === last.etag
        ? committed.validatedPicture.validatedAt ?? null : null),
    };
  }

  /**
   * "Back to the photos": the comparison ends and the frame gets its photo
   * again at its next fetch. Its pointer, its order and a photo chosen to
   * come stay as they are. Its render, when it still waits or runs, stops
   * now: it was asked for here, and it holds the one worker for a long
   * time (another frame that needs the same picture keeps it). Nothing to
   * end is no error.
   *
   * @param {string} name
   * @returns {{ok: true, ended: boolean}}
   */
  endComparison(name) {
    const op = this.op;
    const c = op.client(name);
    const committed = op.deps.clients.beforeOffer.get(c) ?? c;
    if (!committed.testCard || !committed.comparisonPhoto) return { ok: true, ended: false };
    const { key } = op.request(name, committed.comparisonPhoto, true);
    op.deps.clients.openPaperCard(name, false);
    op.jobs.release(name, key);
    // A page picture action: the wake that follows decides afresh, in test mode too.
    op.deps.clients.openPaperAction(name, "Photo again");
    return { ok: true, ended: true };
  }

  /**
   * A failed render is tried again now: its failure history goes (the retry
   * delay, and the fallback to the calibrated method after three failures),
   * and whoever needs it renders it: every OpenPaper frame what it is to
   * get, and a sample that a page still holds is started again here, not
   * at that page's next question. A render nobody needs any more is simply
   * forgotten.
   *
   * @param {string} key
   */
  async retry(key) {
    if (!(await this.op.jobs.retry(key))) throw new HttpError(404, "unknown_render", "No failed render with that key");
    for (const [name, client] of this.op.deps.clients.clients) if (client.type === "openpaper") this.op.prewarm(name);
    this.#resample(key);
    return { ok: true };
  }

  /** The sample render of a key, started for a page that holds it: as that page asked for it, and only while that
   * still gives this key (the frame's settings or its photo may have changed since). @param {string} key */
  #resample(key) {
    const op = this.op;
    if (op.stopped || !op.deps.render.renderSpectra || op.jobs.active(key) || op.cache.entries.has(key)) return;
    const now = op.deps.clock.now();
    for (const lease of this.leases.values()) {
      const sample = lease.samples.get(key);
      if (!sample || lease.until <= now) continue;
      if (op.deps.clients.clients.get(lease.frame)?.type !== "openpaper" || !op.deps.album.photo(sample.guid)) continue;
      /** @type {import('./openpaper.js').As} */
      const as = { patch: sample.patch, numbering: op.numbering(), reason: "sample" };
      if (op.request(lease.frame, sample.guid, false, false, as).key !== key) continue;
      void this.#warm(lease.frame, sample.guid, as);
      return;
    }
  }

  /** A frame was removed: nothing is needed in its name any more, by itself or by a page that showed it. @param {string} name */
  forget(name) {
    for (const [id, lease] of this.leases) if (lease.frame === name) this.leases.delete(id);
    this.op.jobs.forget(name);
  }

  /** One sample render, at background priority; how it ends is the jobs' to say (queue, recent, failures). @param {string} name @param {string} guid @param {import('./openpaper.js').As} as */
  async #warm(name, guid, as) {
    try {
      await this.op.rendered(name, guid, false, true, false, as);
    } catch {
      // Deferred by the retry delay, refused by a full queue, cancelled, or failed: the sample's state says which.
    }
  }

  /**
   * A page's question holds the sample renders it names for a while
   * (SAMPLE_LEASE_MS), in place of what the same page asked for before:
   * its claim on those keys, beside every other page's and the frames' own.
   * A page that stops asking (closed, hidden, another tab of it open) lets
   * go by saying nothing.
   *
   * @param {string} frame @param {string} consumer
   * @param {Map<string, {guid: string, patch: Record<string, unknown>}>} samples by render key
   */
  #lease(frame, consumer, samples) {
    const now = this.op.deps.clock.now();
    const id = `page/${frame}/${consumer}`;
    // The newest last: with too many, the one that ends first gives way.
    this.leases.delete(id);
    this.leases.set(id, { frame, samples, until: now + SAMPLE_LEASE_MS });
    // The new claim first: a key the page held before and still holds is never without it.
    this.op.jobs.hold(id, frame, samples.keys(), true);
    while (this.leases.size > SAMPLE_LEASES) this.#end(/** @type {string} */ (this.leases.keys().next().value));
    for (const [other, lease] of this.leases) if (lease.until <= now) this.#end(other);
    this.#sweepLater();
  }

  /** A lease is over: its claims go, and with the last claim on a key its render. @param {string} id */
  #end(id) {
    const lease = this.leases.get(id);
    if (!lease) return;
    this.leases.delete(id);
    this.op.jobs.hold(id, lease.frame, [], true);
  }

  /** One sleep until the next lease ends; then the renders nobody claims any more stop. */
  #sweepLater() {
    if (this.sweeping || this.leases.size === 0 || this.stopped || this.op.stopped) return;
    const clock = this.op.deps.clock;
    const first = Math.min(...[...this.leases.values()].map((lease) => lease.until));
    const sweeping = (this.sweeping = new AbortController());
    void clock.sleep(Math.max(1, first - clock.now()), sweeping.signal).then((elapsed) => {
      if (this.sweeping !== sweeping) return;
      this.sweeping = null;
      if (!elapsed || this.stopped || this.op.stopped) return;
      const now = clock.now();
      for (const [id, lease] of this.leases) if (lease.until <= now) this.#end(id);
      this.#sweepLater();
    });
  }

  /**
   * The frame's photo in every look, and with `methods` in every mixing
   * method: for each the key of its render and how that render stands.
   * Asking starts the renders that are missing, at background priority,
   * and holds them for this page (`consumer`: what the page calls itself;
   * pages that give no name share one). A sample render that nobody holds
   * any more stops, at the next question or when the last lease on it
   * ends: no page of this frame or of another with the same settings, and
   * no frame that is to get that very picture.
   *
   * The photo is the one the frame's preview shows: a comparison's, the one
   * chosen to come, the one on the frame, else the first of its order. The
   * selected look is the frame's settings as they are, fine-tuning included;
   * every other look is what choosing it would give (its preset, with the
   * frame's two-tone colour). A method is the frame's look as the look sets
   * it, with that method and the preparation it brings: so the ten methods
   * are compared on equal terms, and moving a tone slider renders one
   * picture anew (the frame's own), not ten. A look of the photo's own does
   * not apply: the samples answer what the frame's look would make of this
   * photo.
   *
   * @param {string} name @param {boolean} [methods] @param {string} [consumer]
   */
  async samples(name, methods = false, consumer = "") {
    const op = this.op;
    await op.refreshAspects(name);
    const c = op.client(name);
    const guid = op.previewPhoto(name);
    if (!guid || !op.deps.album.photo(guid)) throw new HttpError(404, "no_images", "No photos for this frame");
    const numbering = op.numbering();
    const settings = c.settings;
    /** @param {Record<string, unknown>} patch */
    const sample = (patch) => {
      /** @type {import('./openpaper.js').As} */
      const as = { patch, numbering, reason: "sample" };
      return { as, request: op.request(name, guid, false, false, as) };
    };
    const looks = LOOKS.map((look) => /** @type {const} */ ([look, sample(look === settings.look ? {} : picturePatch({ look, accent: settings.accent }))]));
    const mixing = methods
      ? METHODS.map((dither) => /** @type {const} */ ([dither, sample({ ...picturePatch({ look: settings.look, accent: settings.accent }), ...picturePatch({ dither }) })]))
      : [];
    const all = [...looks, ...mixing];
    this.#lease(name, consumer, new Map(all.map(([, { as, request }]) => [request.key, { guid, patch: as.patch ?? {} }])));
    // Like every warm-up nobody waits for: the expensive methods not in the first minutes after a start.
    const early = op.deps.clock.now() < op.warmAfter;
    const started = new Set();
    for (const [, { as, request }] of all) {
      if (op.stopped || !op.deps.render.renderSpectra) break;
      if (started.has(request.key) || op.cache.entries.has(request.key) || op.jobs.active(request.key)) continue;
      // Three failures: the frame would fall back to the calibrated method; a sample of that is no sample of this.
      if (op.fallback(request) || (early && RESEARCH.includes(request.mixing))) continue;
      started.add(request.key);
      void this.#warm(name, guid, as);
    }
    /** @param {{request: import('./render-jobs.js').Request}} entry */
    const view = ({ request }) => {
      const { state, progress, etaMs, error } = op.jobs.status(request);
      // `geometry`: the crop the cache holds that render in (null while it has none): with the key it names one
      // picture, so a render made anew under the key (a refreshed focus) is asked for anew.
      return { id: request.key, geometry: op.cache.entries.get(request.key)?.geometry ?? null, state, progress, etaMs, error };
    };
    const orientation = openPaperOrientation(c);
    return {
      guid,
      taken: this.#taken(guid),
      turn: orientation.buffer,
      looks: Object.fromEntries(looks.map(([look, entry]) => [look, view(entry)])),
      ...(methods ? { methods: Object.fromEntries(mixing.map(([dither, entry]) => [dither, view(entry)])) } : {}),
    };
  }

  /**
   * A small picture of a cached render: `dots` false, the panel seen from a
   * distance (the long side SAMPLE_LONG_SIDE pixels, the dots blended);
   * true, SAMPLE_DOTS × SAMPLE_DOTS of its ink dots as they are. Turned
   * upright by `turn`, the frame's buffer turn. The address says all of it,
   * so the picture never changes under it.
   *
   * @param {string} key @param {boolean} dots @param {0|90|180|270} turn
   * @param {string|null} [crop] only the render in this crop (its geometry id, as a frame view's `handed` names
   *   it): a render made anew under the same key (a refreshed focus) is another picture, and is not this one
   * A sent photo that was removed is seen no more, neither from here nor by
   * whoever waited for it (`forgetPhoto`).
   *
   * @returns {Promise<Buffer>} WebP (the view) or PNG (the dots)
   */
  async picture(key, dots, turn, crop = null) {
    const gone = () => new HttpError(404, "unknown_render", "No such render in the cache");
    if (crop !== null && this.op.cache.entries.get(key)?.geometry !== crop) throw gone();
    const id = this.#id(key, turn);
    let made = this.derived.get(id);
    if (made) {
      this.derived.delete(id);
      this.derived.set(id, made);
    } else {
      const running = this.deriving.get(id);
      if (running) made = await running;
      else {
        const work = this.#admitted(() => this.#derive(key, turn));
        this.deriving.set(id, work);
        try {
          made = await work;
        } finally {
          this.deriving.delete(id);
        }
        // Kept as the picture of the render it was made from: the cache can have come to hold another one under
        // the key while this one waited its turn.
        if (!this.#removed(made.guid)) this.derived.set(`${key}/${turn}/${made.geometry}`, made);
        while (this.derived.size > DERIVED_KEPT) this.derived.delete(/** @type {string} */ (this.derived.keys().next().value));
      }
    }
    if (this.#removed(made.guid)) throw new HttpError(404, "unknown_render", "This photo was removed");
    if (crop !== null && made.geometry !== crop) throw gone();
    return dots ? made.dots : made.view;
  }

  /** @param {string} guid */
  #removed(guid) {
    return isSent(guid) && !this.op.deps.album.photo(guid);
  }

  /** A removed photo's small pictures go with it. Those being made now are thrown away when they are done (`picture`).
   * @param {string} guid */
  forgetPhoto(guid) {
    for (const [id, made] of this.derived) if (made.guid === guid) this.derived.delete(id);
  }

  /** Under what a render's small picture is kept: its key, its turn, and the crop the cache holds it in now. The
   * same key can come to hold another render (a refreshed focus changes the pixels, PIXD-219 round 3): that one's
   * small picture is made anew, not taken from the one before.
   * @param {string} key @param {number} turn */
  #id(key, turn) {
    return `${key}/${turn}/${this.op.cache.entries.get(key)?.geometry ?? ""}`;
  }

  /** Whether a browser may keep a render's small picture: not one of a sent photo, which can be removed. And not
   * one whose photo is not known any more (its render was cleared while the picture was made: it was answered, but
   * nothing here says whose it is): only what is known to be an album photo's is kept.
   * @param {string} key @param {number} turn one `picture` answered with */
  keepable(key, turn) {
    const guid = this.derived.get(this.#id(key, turn))?.guid ?? this.op.cache.entries.get(key)?.guid;
    return guid !== undefined && !isSent(guid);
  }

  /**
   * A small picture's turn: DERIVE_AT_ONCE are made at a time, DERIVE_WAITING
   * more wait, and one more is refused (503: the page asks again). So the
   * page's pictures, of however many tabs, are a few jobs in the render
   * queue at most, never a queue of their own in front of a frame's fetch.
   *
   * @template T @param {() => Promise<T>} make @returns {Promise<T>}
   */
  async #admitted(make) {
    if (this.decoding >= DERIVE_AT_ONCE) {
      if (this.turns.length >= DERIVE_WAITING) throw new HttpError(503, "render_pending", "Too many small pictures are being made; try again shortly");
      // The one that finishes hands its place on: the count stays.
      await new Promise((turn) => this.turns.push(() => turn(undefined)));
    } else this.decoding += 1;
    try {
      return await make();
    } finally {
      const next = this.turns.shift();
      if (next) next();
      else this.decoding -= 1;
    }
  }

  /** @param {string} key @param {number} turn */
  async #derive(key, turn) {
    const op = this.op;
    const row = op.cache.entries.get(key);
    const bmp = row ? await op.cache.get(key, row.geometry) : null;
    if (!row || !bmp) throw new HttpError(404, "unknown_render", "No such render in the cache");
    if (!op.deps.render.spectraPreview) throw new Error("Spectra preview unavailable");
    // The panel's colours, in the worker, behind whatever a frame or the page waits for; turning and scaling are
    // sharp's own threads, never this event loop.
    let png;
    try {
      png = await op.deps.render.spectraPreview(bmp, { background: true, progress() {} });
    } catch (error) {
      // A full queue, or this decode gave way to a frame's fetch: nothing is wrong with the render. The page asks again.
      if (/** @type {{code?: string}} */ (error)?.code === POOL_UNAVAILABLE) throw new HttpError(503, "render_pending", "The renderer is busy; try again shortly");
      throw error;
    }
    const { data, info } = await sharp(png).rotate(turn).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const raw = { raw: { width: info.width, height: info.height, channels: info.channels } };
    const scale = SAMPLE_LONG_SIDE / Math.max(info.width, info.height);
    const size = Math.min(SAMPLE_DOTS, info.width, info.height);
    const [view, crop] = await Promise.all([
      sharp(data, raw)
        .resize({ width: Math.max(1, Math.round(info.width * scale)), height: Math.max(1, Math.round(info.height * scale)), fit: "fill" })
        .webp({ quality: 84 })
        .toBuffer(),
      dotsAt(data, info, size).then((at) => sharp(data, raw).extract({ ...at, width: size, height: size }).png().toBuffer()),
    ]);
    return { view, dots: crop, guid: row.guid, geometry: row.geometry ?? "" };
  }
}

/**
 * Where a render's dot crop is taken: at the middle of what a look card
 * shows of the picture, when the picture has dots to show there; else at
 * the nearest place in that part that has. A look with flat areas of one
 * ink (No dither, Ink drawing) is one ink at most places, and a crop of one
 * ink reads as an empty circle.
 *
 * "Dots to show": how much the inks change from dot to dot inside a crop.
 * The part the card shows is laid out in crops, the middle one among them;
 * the middle keeps the crop while it has at least half of what the liveliest
 * one has, so the methods of one photo are mostly compared at one place.
 * Measured by sharp, in its own threads: what is read here is a number per
 * crop.
 *
 * @param {Buffer} data the upright picture, raw @param {{width: number, height: number, channels: 1|2|3|4}} info
 * @param {number} size the crop's side
 * @returns {Promise<{left: number, top: number}>}
 */
export async function dotsAt(data, info, size) {
  const { width, height, channels } = info;
  const [cx, cy] = width > height ? DOTS_AT.landscape : DOTS_AT.portrait;
  const clamp = (/** @type {number} */ at, /** @type {number} */ room) => Math.max(0, Math.min(room - size, Math.round(at - size / 2)));
  const middle = { left: clamp(width * cx, width), top: clamp(height * cy, height) };
  const shown = Math.min(height, Math.round(width * CARD_SHAPE));
  const from = Math.round((height - shown) * CARD_FROM_TOP);
  // The crops, the middle one among them: whole ones only, inside what the card shows.
  const left = middle.left % size;
  const top = middle.top - Math.floor(Math.max(0, middle.top - from) / size) * size;
  const cols = Math.floor((width - left) / size);
  const rows = Math.floor((Math.min(height, from + shown) - top) / size);
  if (cols < 2 && rows < 2) return middle;
  const area = { left, top, width: cols * size, height: rows * size };
  // How much each dot differs from its four neighbours (lighter than them: every change has a lighter side) …
  const changes = await sharp(data, { raw: { width, height, channels } })
    .extract(area)
    .convolve({ width: 3, height: 3, kernel: [0, -1, 0, -1, 4, -1, 0, -1, 0] })
    .raw()
    .toBuffer();
  // … and its mean over each crop.
  const lively = await sharp(changes, { raw: { width: area.width, height: area.height, channels } })
    .resize({ width: cols, height: rows, fit: "fill", kernel: "linear" })
    .raw()
    .toBuffer();
  const of = (/** @type {number} */ col, /** @type {number} */ row) => {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += lively[(row * cols + col) * channels + c];
    return sum;
  };
  const [midCol, midRow] = [(middle.left - left) / size, (middle.top - top) / size];
  let most = 0;
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) most = Math.max(most, of(col, row));
  if (most === 0) return middle;
  let best = { col: midCol, row: midRow, far: Infinity };
  for (let row = 0; row < rows; row++)
    for (let col = 0; col < cols; col++) {
      const far = (col - midCol) ** 2 + (row - midRow) ** 2;
      if (of(col, row) * 2 >= most && far < best.far) best = { col, row, far };
    }
  return { left: left + best.col * size, top: top + best.row * size };
}
