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
import { LOOKS, METHODS, RESEARCH, picturePatch, preset } from "./looks.js";
import { openPaperOrientation } from "./openpaper.js";

/** The long side of a sample's picture: two device pixels per pixel of a look card. */
export const SAMPLE_LONG_SIDE = 640;
/** The ink dots of a sample's crop, along each side. */
export const SAMPLE_DOTS = 28;
/** Where the crop is taken, as a share of the upright picture: the middle of what a look card shows of it. */
const DOTS_AT = { portrait: [0.5, 0.41], landscape: [0.5, 0.5] };
/** Small pictures kept in memory: two pages of looks and methods. */
const DERIVED_KEPT = 48;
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
    /** Small pictures by "<render key>/<turn>", least recently asked for first. @type {Map<string, {view: Buffer, dots: Buffer}>} */
    this.derived = new Map();
    /** @type {Map<string, Promise<{view: Buffer, dots: Buffer}>>} */
    this.deriving = new Map();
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
   * four methods in the quarters' order, its render, and whether the frame
   * fetched it (`offered`: a real request was answered with it) and
   * acknowledged it (`deliveredAt`: its next request named it).
   *
   * @param {string} name
   */
  comparison(name) {
    const op = this.op;
    const c = op.client(name);
    if (!c.testCard || !c.comparisonPhoto) return null;
    const guid = c.comparisonPhoto;
    const request = op.request(name, guid, true);
    const { state, progress, etaMs, error } = op.jobs.status(request);
    const action = (c.pictureActions ?? []).findLast((entry) => entry.kind === "Comparison card");
    return {
      id: request.key,
      guid,
      taken: this.#taken(guid),
      methods: [...RESEARCH, request.mixing],
      state,
      progress,
      etaMs,
      error,
      offered: c.lastPicture?.key === request.key,
      deliveredAt: action?.deliveredAt ?? null,
    };
  }

  /**
   * "Back to the photos": the comparison ends and the frame gets its photo
   * again at its next fetch. Its pointer, its order and a photo chosen to
   * come stay as they are. Nothing to end is no error.
   *
   * @param {string} name
   * @returns {{ok: true, ended: boolean}}
   */
  endComparison(name) {
    const op = this.op;
    const c = op.client(name);
    if (!c.testCard || !c.comparisonPhoto) return { ok: true, ended: false };
    op.deps.clients.openPaperCard(name, false);
    // A page picture action: the wake that follows decides afresh, in test mode too.
    op.deps.clients.openPaperAction(name, "Photo again");
    return { ok: true, ended: true };
  }

  /**
   * A failed render is tried again now: its failure history goes (the retry
   * delay, and the fallback to the calibrated method after three failures),
   * and every OpenPaper frame renders what it needs. A render nobody needs
   * any more is simply forgotten.
   *
   * @param {string} key
   */
  async retry(key) {
    if (!(await this.op.jobs.retry(key))) throw new HttpError(404, "unknown_render", "No failed render with that key");
    for (const [name, client] of this.op.deps.clients.clients) if (client.type === "openpaper") this.op.prewarm(name);
    return { ok: true };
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
   * The frame's photo in every look, and with `methods` in every mixing
   * method: for each the key of its render and how that render stands.
   * Asking starts the renders that are missing, at background priority, and
   * stops the frame's sample renders that are no longer asked for.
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
   * @param {string} name @param {boolean} [methods]
   */
  async samples(name, methods = false) {
    const op = this.op;
    await op.refreshAspects(name);
    const c = op.client(name);
    const visible = new Set(op.photos(name).map((photo) => photo.guid));
    const guid =
      [c.comparisonPhoto, c.playlist.next, c.current?.guid].find((candidate) => typeof candidate === "string" && visible.has(candidate)) ??
      (op.deps.album.status().set ? op.plan(name).items[0]?.guid : undefined);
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
    op.jobs.retainSamples(name, new Set(all.map(([, { request }]) => request.key)));
    // Like every warm-up nobody waits for: the expensive methods not in the first minutes after a start.
    const early = op.deps.clock.now() < op.warmAfter;
    const started = new Set();
    for (const [, { as, request }] of all) {
      if (op.stopped || !op.deps.render.renderSpectra) break;
      if (started.has(request.key) || op.cache.entries.has(request.key) || op.jobs.pending.has(request.key)) continue;
      // Three failures: the frame would fall back to the calibrated method; a sample of that is no sample of this.
      if (op.fallback(request) || (early && RESEARCH.includes(request.mixing))) continue;
      started.add(request.key);
      void this.#warm(name, guid, as);
    }
    /** @param {{request: import('./render-jobs.js').Request}} entry */
    const view = ({ request }) => {
      const { state, progress, etaMs, error } = op.jobs.status(request);
      return { id: request.key, state, progress, etaMs, error };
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
   * @returns {Promise<Buffer>} WebP (the view) or PNG (the dots)
   */
  async picture(key, dots, turn) {
    const id = `${key}/${turn}`;
    let made = this.derived.get(id);
    if (made) {
      this.derived.delete(id);
      this.derived.set(id, made);
    } else {
      const running = this.deriving.get(id);
      if (running) made = await running;
      else {
        const work = this.#derive(key, turn);
        this.deriving.set(id, work);
        try {
          made = await work;
        } finally {
          this.deriving.delete(id);
        }
        this.derived.set(id, made);
        while (this.derived.size > DERIVED_KEPT) this.derived.delete(/** @type {string} */ (this.derived.keys().next().value));
      }
    }
    return dots ? made.dots : made.view;
  }

  /** @param {string} key @param {number} turn */
  async #derive(key, turn) {
    const op = this.op;
    const row = op.cache.entries.get(key);
    const bmp = row ? await op.cache.get(key, row.geometry) : null;
    if (!bmp) throw new HttpError(404, "unknown_render", "No such render in the cache");
    if (!op.deps.render.spectraPreview) throw new Error("Spectra preview unavailable");
    // The panel's colours, in the worker; turning and scaling are sharp's own threads, never this event loop.
    const png = await op.deps.render.spectraPreview(bmp);
    const { data, info } = await sharp(png).rotate(turn).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const raw = { raw: { width: info.width, height: info.height, channels: info.channels } };
    const landscape = info.width > info.height;
    const scale = SAMPLE_LONG_SIDE / Math.max(info.width, info.height);
    const size = Math.min(SAMPLE_DOTS, info.width, info.height);
    const [cx, cy] = landscape ? DOTS_AT.landscape : DOTS_AT.portrait;
    const clamp = (/** @type {number} */ at, /** @type {number} */ room) => Math.max(0, Math.min(room - size, Math.round(at - size / 2)));
    const [view, crop] = await Promise.all([
      sharp(data, raw)
        .resize({ width: Math.max(1, Math.round(info.width * scale)), height: Math.max(1, Math.round(info.height * scale)), fit: "fill" })
        .webp({ quality: 84 })
        .toBuffer(),
      sharp(data, raw)
        .extract({ left: clamp(info.width * cx, info.width), top: clamp(info.height * cy, info.height), width: size, height: size })
        .png()
        .toBuffer(),
    ]);
    return { view, dots: crop };
  }
}
