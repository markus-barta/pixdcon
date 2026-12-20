/** Offline OpenPaper delivery (PIXD-173). One persisted pointer per frame.
 * If-None-Match acknowledges the delivered image: a timer carrying an older
 * tag (or none after a failed first download) retries that pointer, even days
 * later. A late acknowledged timer advances once. Buttons and page choices
 * explicitly advance; motion/reset/HEAD never advance the schedule.
 * Timer drift allowance: 3% of interval, capped at 120 s, never across night.
 * Offline firmware sends a body-dropping, unconditional probe then a real
 * GET. Pair those within 10 s of arrival using only wake-fixed headers
 * (wakeup, battery, USB, charging, firmware and display), with a persisted
 * playback snapshot. RSSI is sampled per request and orientation can change
 * or appear between legs, so neither identifies a wake. Never commit a
 * probe's proposed pointer, choice, card exit or interval. The real GET uses
 * the untouched state; only its ETag can acknowledge a due timer. Ten seconds
 * covers the observed ~1 s pair and our 8 s render budget. After a real GET
 * commits, retain its arrival and exact If-None-Match (including absence):
 * matching retries reuse the snapshot for 30 s from the latest real arrival.
 * This covers a late failure in the ~9 s body, a 15 s stall and 1–3 s retry
 * gaps, refreshed on each retry. A successful 200 needs ~46 s to download,
 * convert and draw before another wake. A new unconditional probe cannot
 * match a real leg with a validator. Firmware error backoff takes at least
 * 5 min. Double-press wakes need no press-time debounce.
 * Retain the snapshot for the whole probe window:
 * an orphan probe then another pair must not step twice. A button acknowledging
 * the newly offered ETag proves a new wake and starts another session at once.
 * Indistinguishable validator-less wakes inside the window share one decision.
 * A lone probe expires without consuming anything; restart preserves it.
 * Pending work leaves playback untouched. Buttons and unconditional legs
 * can repeat the last eligible BMP with its original validators. Without a
 * repeat, cold research photos and a first direction card can start with
 * calibrated JJN and upgrade on a later wake. Otherwise pending means 304
 * (even on a button), with a known request validator or a neutral warming
 * tag. Remember a real pending
 * button across restart. Its timer retries the step, motion does not.
 * Failed jobs back off per key. Three failures select JJN for that photo.
 * A renderer with no room (pool or queue full, the job shed) is pending too,
 * never an HTTP error: it says nothing about the photo and counts nothing.
 * Render first, persist before answering; serialize requests per frame.
 * Test mode (PIXD-185) retains the same pairing/acknowledgement contract:
 * 60 s sleeps, no timer advance, nights ignored. Only page picture actions
 * extend its persisted 15 min deadline. After a real GET in test mode,
 * idle/low battery/manual exit anchors normal scheduling afresh and holds the
 * first normal real wake (and retries). An unused mode keeps the old schedule.
 * Paused (PIXD-193; clients.js `paused`): no timer advances, however late.
 * Everything else is as without it: the validator still acknowledges, a page
 * choice, a look, a setting and a button still change the picture at that
 * wake, the frame sleeps a full interval (or to the night's end) and wakes
 * as often as before. An empty first response keeps its bounded retry.
 * The pointer and its `since` stay, so after Resume a
 * picture whose time has passed changes at the next timer wake, and one
 * whose time has not keeps its time. The real GET decides by the pause as
 * it stands then (a probe commits nothing): paused between a wake's probe
 * and its real GET, the picture stays; resumed there, a due timer steps.
 */
import { fingerprint, smartInput } from "./smart-crop.js";
import sharp from "sharp";
import { RENDERER_VERSION, CALIBRATION_HASH } from "./spectra.js";
import { createHash } from "node:crypto";
import { FALLBACK_AFTER, RenderJobs } from "./render-jobs.js";
import { POOL_UNAVAILABLE } from "./render-pool.js";
import { LOOKS, RESEARCH, preset } from "./looks.js";
import { HttpError } from "../core/errors.js";
import { CLIENT_TYPES } from "./schema.js";
import { OPENPAPER_TEST_SLEEP_SECONDS, openPaperWakeKey, pixelCaption } from "./clients.js";
import {
  buildPlaylist,
  framePosition,
  inNight,
  localParts,
  nextLocalTime,
} from "./playlist.js";

/** How a render is asked for, beyond the frame's own settings. `patch`: picture settings as a PATCH would leave
 * them, for a question of the page (the photo in another look or method; its own look does not apply then), which
 * changes nothing for the frame. `numbering`: the album by date, when the caller has it already (many photos in one
 * answer). `reason`: what the render is for, said in the queue.
 * @typedef {{patch?: Record<string, unknown>, numbering?: import('./service.js').AlbumPhoto[], reason?: import('./render-jobs.js').Reason}} As */

/** The renderer could not take or keep the job: the pool or the queue is
 * full, or the job gave way. Says nothing about the photo.
 * @param {unknown} error */
const noRoom = (error) =>
  /** @type {{code?: string}} */ (error)?.code === POOL_UNAVAILABLE ||
  (error instanceof HttpError && error.code === "render_pending");
/** @param {Buffer} bytes @param {string} identity */
const tagOf = (bytes, identity) =>
  `"${createHash("sha256").update(identity).update(bytes).digest("hex")}"`;
const WARMING_TAG = tagOf(Buffer.alloc(0), "warming");
/** @param {string} guid */
const keyOf = (guid) => guid.replaceAll("-", "").toUpperCase();
export const RENDER_RETRY_SECONDS = 60;
export const RENDER_BUDGET_MS = 8000;
// Reserve time for the cache read and persisted wake. Research renders
// normally span wakes. Only uncached work gets the shorter grace.
const SLOW_GRACE_MS = 150;
const RESEARCH_WARM_DELAY_MS = 120_000;
const CALIBRATED = { dither: "jarvis-judice-ninke", prepare: "calibrated" };
const FAST_GRACE_MS = 5500;
export const WAKE_WINDOW_MS = 10_000;
export const REAL_RETRY_WINDOW_MS = 30_000;
/** Successful 200 transfer, conversion and draw allowance (~46 s above). */
export const TRANSFER_DRAW_MS = 46_000;
/** A repeat with a matching validator downloads the body but skips the draw. */
const BODY_TRANSFER_MS = 9000;

/** Valid telemetry only; absent/malformed headers leave the previous measurement.
 * @param {import('node:http').IncomingHttpHeaders} headers
 */
export function openPaperTelemetry(headers) {
  /** @type {Record<string, unknown>} */
  const state = {};
  const get = (/** @type {string} */ name) => headers[`x-openpaper-${name}`];
  const integer = (
    /** @type {string} */ name,
    /** @type {number} */ min,
    /** @type {number} */ max,
  ) => {
    const v = get(name);
    return typeof v === "string" &&
      /^-?\d{1,5}$/.test(v) &&
      Number(v) >= min &&
      Number(v) <= max
      ? Number(v)
      : undefined;
  };
  const millivolts = integer("battery-millivolts", 0, 10000);
  const usb = integer("usb-connected", 0, 1);
  const charging = integer("charging", 0, 1);
  const rssi = integer("wifi-rssi", -127, 0);
  const orientation = integer("orientation", 0, 3);
  if (millivolts !== undefined) state.volts = millivolts / 1000;
  if (usb !== undefined) state.usb = usb === 1;
  if (charging !== undefined) state.charging = charging === 1;
  if (rssi !== undefined) state.rssi = rssi;
  if (orientation !== undefined) state.orientation = orientation;
  const firmware = get("firmware-version");
  if (typeof firmware === "string" && /^[A-Za-z0-9._+ -]{1,40}$/.test(firmware))
    state.release = firmware;
  const display = get("display");
  if (display === "epd7" || display === "epd13") state.display = display;
  const wakeup = get("wakeup");
  if (["timer", "button", "motion", "reset"].includes(String(wakeup)))
    state.wakeup = wakeup;
  return state;
}

/** Auto chooses shape only: firmware autoRotation handles the 180° cases.
 * Measured upright at sensor 2 with deployed orientation 90 anchors 0/2 to 90;
 * 1/3 use 0. Numeric overrides pass through exactly as in fd76be6.
 * @param {import('./clients.js').ClientRecord} client
 */
export function openPaperOrientation(client) {
  const reading = client.state?.orientation;
  const sensor = typeof reading === "number" ? reading : NaN;
  const valid = Number.isInteger(sensor) && sensor >= 0 && sensor <= 3;
  const auto = client.settings.orientation === "auto";
  const degrees =
    auto
      ? valid
        ? [90, 0, 90, 0][sensor]
        : 0
      : Number(client.settings.orientation) || 0;
  const label = {
    0: "Portrait",
    180: "Portrait 180",
    90: "Landscape",
    270: "Landscape 180",
  }[degrees] ?? "Portrait";
  return {
    degrees,
    buffer: degrees,
    label: auto ? `${label} (auto, ${valid ? `sensor ${sensor}` : "no sensor"})` : label,
    landscape: degrees === 90 || degrees === 270,
  };
}

export class OpenPaperFrames {
  /** @param {{dir: string, clients: import('./clients.js').FrameClients, album: import('./service.js').AlbumLike, render: import('./service.js').RenderLike, clock: import('../types.js').Clock, logger: import('../types.js').Logger, zone: string, geometry: (photo: import('./service.js').AlbumPhoto, smart?: import('./smart-crop.js').SmartInput, control?:import('./render-pool.js').RenderControl) => Promise<object>}} deps */
  constructor(deps) {
    this.deps = deps;
    /** @type {Map<string, Promise<unknown>>} */
    this.locks = new Map();
    // The prospective offer must be persisted before answering. During
    // that write the page may only report the previous successful offer.
    /** @type {WeakMap<import("./clients.js").ClientRecord, import("./clients.js").ClientRecord["lastPicture"]>} */
    this.previousOffer = new WeakMap();
    this.jobs = new RenderJobs(deps, `${RENDERER_VERSION}/${CALIBRATION_HASH}`);
    this.cache = this.jobs.cache;
    /** @type {Map<string, {fingerprint: string, aspect: number}>} */
    this.aspects = new Map();
    this.stopped = false;
    this.warmAfter = deps.clock.now() + RESEARCH_WARM_DELAY_MS;
    this.startup = new AbortController();
    this.deferred = false;
  }
  /** @param {string} name */
  client(name) {
    const c = this.deps.clients.get(name);
    if (c.type !== "openpaper")
      throw new HttpError(
        409,
        "wrong_type",
        "Only OpenPaper uses this picture route",
      );
    return c;
  }
  /** @param {import("./clients.js").ClientRecord} client */
  offeredPicture(client) {
    return this.previousOffer.has(client) ? this.previousOffer.get(client) : client.lastPicture;
  }
  /** File identity changes when sync replaces the bytes, even at the same path/size.
   * @param {string} guid
   */
  fingerprint(guid) {
    return fingerprint(this.deps.album.photo(guid));
  }
  /** @param {string} name */
  skipped(name) {
    const failures = this.client(name).decodeFailures ?? {};
    return this.deps.album
      .photos()
      .filter(
        (p) =>
          failures[p.guid]?.count >= 3 &&
          failures[p.guid].fingerprint === this.fingerprint(p.guid),
      );
  }
  /** @param {string} name @param {string} guid @param {string} fingerprint */
  async decodeFailed(name, guid, fingerprint) {
    const c = this.client(name);
    c.decodeFailures ??= {};
    const previous = c.decodeFailures[guid];
    const count = Math.min(
      3,
      previous?.fingerprint === fingerprint ? previous.count + 1 : 1,
    );
    c.decodeFailures[guid] = { fingerprint, count };
    if (
      count === 3 &&
      (previous?.fingerprint !== fingerprint || previous.count < 3)
    )
      this.deps.logger.warn(
        `[Frames] ${name}: skipping photo ${guid} after 3 failed decodes; retry after album sync changes it`,
      );
    await this.deps.clients.save();
  }
  /** Read upright dimensions once per source identity, only for matching frames.
   * Album derivative dimensions alone can describe the encoded EXIF axes.
   * @param {string} name
   */
  async refreshAspects(name) {
    if (!this.client(name).settings.match_orientation) return;
    const photos = this.deps.album.photos();
    const alive = new Set(photos.map((p) => p.guid));
    for (const guid of this.aspects.keys())
      if (!alive.has(guid)) this.aspects.delete(guid);
    for (const photo of photos) {
      const fingerprint = this.fingerprint(photo.guid);
      if (this.aspects.get(photo.guid)?.fingerprint === fingerprint) continue;
      let aspect = photo.width / photo.height;
      try {
        const meta = await sharp(photo.file, { failOn: "error" }).metadata();
        aspect =
          (meta.autoOrient?.width ?? meta.width ?? photo.width) /
          (meta.autoOrient?.height ?? meta.height ?? photo.height);
      } catch {
        /* A decode failure is counted by the renderer, not metadata inspection. */
      }
      this.aspects.set(photo.guid, { fingerprint, aspect });
    }
  }
  /** @param {string} name */
  permitted(name) {
    const left = this.deps.clients.hiddenFor(name);
    const skipped = new Set(this.skipped(name).map((p) => p.guid));
    return this.deps.album
      .photos()
      .filter((p) => !left.has(keyOf(p.guid)) && !skipped.has(p.guid));
  }
  /** @param {string} name @param {import('./smart-crop.js').ReviewShape} [review] */
  selection(name, review) {
    const all = this.permitted(name);
    const c = this.client(name);
    if (!c.settings.match_orientation) return { photos: all, fallback: false };
    const landscape = review
      ? review === "landscape"
      : openPaperOrientation(c).landscape;
    const matching = all.filter((p) => {
      const aspect = this.aspects.get(p.guid)?.aspect ?? p.width / p.height;
      return (
        !Number.isFinite(aspect) ||
        aspect <= 0 ||
        (aspect >= 0.9 && aspect <= 1.1) ||
        (landscape ? aspect > 1.1 : aspect < 0.9)
      );
    });
    return {
      photos: matching.length ? matching : all,
      fallback: all.length > 0 && matching.length === 0,
    };
  }
  /** @param {string} name */
  photos(name) {
    return this.selection(name).photos;
  }
  /** Orientation matching filters candidates for navigation. A paused photo
   * can outlive the fallback that selected it, but never a hide or removal.
   * @param {string} name */
  playbackPhotos(name) {
    const photos = this.photos(name);
    const c = this.client(name);
    const guid = c.paused && c.current?.guid;
    if (guid && !photos.some((photo) => photo.guid === guid)) {
      const held = this.permitted(name).find((photo) => photo.guid === guid);
      if (held) return [...photos, held];
    }
    return photos;
  }
  /** The preview, look samples and comparison must agree even if a pending
   * choice has fallen out of the selection since it was queued.
   * @param {string} name */
  previewPhoto(name) {
    const c = this.client(name);
    const visible = new Set(this.playbackPhotos(name).map((photo) => photo.guid));
    return [c.comparisonPhoto, c.playlist.next, c.current?.guid].find(
      (guid) => typeof guid === "string" && visible.has(guid),
    ) ?? (this.deps.album.status().set ? this.plan(name).items[0]?.guid : undefined);
  }
  /** @param {string} name @param {number} [since] */
  nextAt(
    name,
    since = this.client(name).testCard
      ? this.deps.clock.now()
      : this.client(name).current?.since,
  ) {
    const c = this.client(name);
    if (c.testMode && c.testMode.until > this.deps.clock.now()) return null;
    // Paused: no change is due. (Its sleep is a full interval from the request, as for any pointer without one.)
    if (c.paused) return null;
    if (since === undefined) return null;
    since = Math.max(since, c.normalSince ?? since);
    const s = c.settings;
    return framePosition({
      shownAt: since,
      now: since,
      intervalMin: Number(s.interval_min),
      night: /** @type {any} */ (s.night),
      tz: this.deps.zone,
    }).nextAt;
  }
  /** Would a timer acknowledging the current picture step at this time?
   * @param {import("./clients.js").ClientRecord} c @param {number|null} due @param {number} at */
  #timerDue(c, due, at) {
    if (due === null || c.paused || c.testMode || c.resumeNormal || c.lastPicture?.upgrade) return false;
    const drift = Math.min(120_000, Number(c.settings.interval_min) * 60_000 * 0.03);
    if (at < due - drift) return false;
    const local = localParts(at, this.deps.zone);
    return !inNight(local.hour * 60 + local.minute, /** @type {any} */ (c.settings.night));
  }
  /** @param {string} name @param {number} [since] */
  sleepSeconds(name, since = undefined) {
    const now = this.deps.clock.now();
    const c = this.client(name);
    if (c.testMode && c.testMode.until > now)
      return OPENPAPER_TEST_SLEEP_SECONDS;
    const night = /** @type {{start: string, end: string}|null} */ (
      c.settings.night
    );
    const p = localParts(now, this.deps.zone);
    const interval = Number(c.settings.interval_min);
    // Paused, the frame wakes as it would after a change now: an interval on, and never inside the night.
    const idle = c.paused
      ? framePosition({ shownAt: now, now, intervalMin: interval, night, tz: this.deps.zone }).nextAt
      : null;
    const at =
      inNight(p.hour * 60 + p.minute, night) && night
        ? nextLocalTime(now, night.end, this.deps.zone, 0)
        : (this.nextAt(name, since) ?? idle ?? now + interval * 60_000);
    return Math.max(60, Math.min(86400, Math.ceil((at - now) / 1000)));
  }
  /** @param {string} name @param {string|null} [chosen] @param {Pick<import('./clients.js').ClientRecord, 'current'|'playlist'>} [c] */
  plan(name, chosen = null, c = this.client(name)) {
    const all = [...this.deps.album.photos()];
    // Keep a removed photo's place as a left-out tombstone, so its successor
    // is still next in both date and saved random rounds.
    if (c.current && !all.some((p) => p.guid === c.current?.guid))
      all.push({
        guid: c.current.guid,
        taken: c.current.taken ?? "",
        width: 0,
        height: 0,
        file: "",
        bytes: 0,
      });
    const visible = new Set(this.photos(name).map((p) => p.guid));
    return buildPlaylist({
      photos: all,
      leftOut: new Set(
        all.filter((p) => !visible.has(p.guid)).map((p) => p.guid),
      ),
      order: this.client(name).settings.order === "random" ? "random" : "date",
      state: c.playlist,
      lastShown: chosen === c.current?.guid ? null : (c.current?.guid ?? null),
      count: 1,
      startAt: chosen,
    });
  }
  /** @param {string} name @param {{step?: unknown, photo?: unknown}} body */
  choose(name, body) {
    const c = this.client(name);
    const photos = this.photos(name);
    let guid = /** @type {string|null} */ (null);
    if (body.photo === null) guid = null;
    else if (typeof body.photo === "string") {
      const p = this.deps.album
        .photos()
        .find((p) => keyOf(p.guid) === keyOf(String(body.photo)));
      if (!p)
        throw new HttpError(404, "unknown_photo", "No such photo in the album");
      if (!photos.some((q) => q.guid === p.guid))
        throw new HttpError(
          409,
          "left_out",
          "This photo is left out or does not match the frame orientation",
        );
      guid = p.guid;
    } else if (body.step === 1 || body.step === -1) {
      if (!photos.length)
        throw new HttpError(404, "no_images", "No photos for this frame");
      const from = c.playlist.next ?? c.current?.guid ?? null;
      if (body.step === 1 && from === (c.current?.guid ?? null))
        guid = this.plan(name).items[0]?.guid ?? null;
      else {
        const known =
          c.settings.order === "random" ? (c.playlist.rounds.at(-1) ?? []) : [];
        const dated = [...this.deps.album.photos()]
          .sort(
            (a, b) =>
              a.taken.localeCompare(b.taken) || a.guid.localeCompare(b.guid),
          )
          .map((p) => p.guid);
        const order = known.length
          ? [...known, ...dated.filter((guid) => !known.includes(guid))]
          : dated;
        const at = from ? order.indexOf(from) : -1;
        for (let n = 1; n <= order.length; n++) {
          const candidate =
            order[
              (((at + Number(body.step) * n) % order.length) + order.length) %
                order.length
            ];
          if (photos.some((p) => p.guid === candidate)) {
            guid = candidate;
            break;
          }
        }
      }
    } else
      throw new HttpError(
        400,
        "invalid_choice",
        "Send step 1 or -1, or photo: a photo's guid",
      );
    this.deps.clients.chooseNext(name, guid);
    this.deps.clients.openPaperCard(name, false);
    this.deps.clients.openPaperAction(name, body.step === 1 ? "Next photo" : body.step === -1 ? "Previous photo" : "Choose photo");
    this.prewarm(name);
    return guid ? this.photoView(name, guid) : null;
  }
  /** @param {string} name @param {string} guid */
  photoView(name, guid) {
    const photo = this.deps.album.photo(guid);
    if (!photo) return null;
    return {
      guid,
      taken: photo.taken,
      id: this.key(name, guid),
      previewKey: this.key(name, guid),
      index: this.numbering().findIndex((p) => p.guid === guid) + 1,
      handed: false,
    };
  }
  numbering() {
    return [...this.deps.album.photos()].sort(
      (a, b) => a.taken.localeCompare(b.taken) || a.guid.localeCompare(b.guid),
    );
  }
  /** @param {string} name @param {string} guid @param {boolean} [card] @param {boolean} [calibrated] @param {As} [as] */
  options(name, guid, card = false, calibrated = false, as = {}) {
    const c = this.client(name);
    const all = as.numbering ?? this.numbering();
    const index = all.findIndex((p) => p.guid === guid) + 1;
    const patch = as.patch;
    const raw = Object.fromEntries(
      CLIENT_TYPES.openpaper.renderKeys.map((key) => [
        key,
        patch && Object.hasOwn(patch, key) ? patch[key] : c.settings[key],
      ]),
    );
    const orientation = openPaperOrientation(c);
    const look = patch ? undefined : c.photoLooks?.[guid];
    const settings = {
      ...raw,
      ...(look ? { ...preset(look), accent: c.settings.accent } : {}),
    };
    if (settings.inks !== "accent") delete settings.accent;
    if (settings.inks !== "custom") delete settings.custom_inks;
    // The caption's letters are in the key only where they are in the picture (PIXD-194): a date, a number or a
    // comparison's labels. Classic is the renderer's own caption, the one before there was a choice; a frame on it,
    // or one that shows no caption, keeps the key and the picture it had.
    // A card draws only a comparison's labels; the direction card's mark is not a caption.
    const letters = /** @type {Record<string, unknown>} */ (settings);
    if (!pixelCaption(raw, card, !!c.comparisonPhoto)) delete letters.caption_font;
    if (letters.caption_font === undefined) delete letters.caption_edge;
    return {
      ...settings,
      ...(c.settings.fit === "smart"
        ? {
            smart: smartInput(
              c,
              this.deps.album.photo(guid),
              orientation.buffer,
            ),
          }
        : {}),
      orientation: orientation.buffer,
      ...(card ? { orientation_label: orientation.label } : {}),
      ...(calibrated ? CALIBRATED : {}),
      number:
        c.settings.number === "x"
          ? `#${index}`
          : c.settings.number === "x/y"
            ? `${index}/${all.length}`
            : "",
      taken: this.deps.album.photo(guid)?.taken ?? "",
    };
  }
  /** @param {string} name @param {string} guid @param {object} [options] */
  key(name, guid, options = this.options(name, guid)) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          RENDERER_VERSION,
          CALIBRATION_HASH,
          guid,
          this.fingerprint(guid),
          options,
        ]),
      )
      .digest("hex");
  }
  /** @param {string} name @param {string} guid @param {boolean} [card] @param {boolean} [calibrated] @param {As} [as] */
  request(name, guid, card = false, calibrated = false, as = {}) {
    const kind = card
      ? this.client(name).comparisonPhoto
        ? "comparison"
        : "card"
      : "photo";
    const options = this.options(name, guid, card, calibrated, as);
    const source = this.key(name, guid, options);
    const key = card
      ? createHash("sha256")
          .update(kind + "/" + source)
          .digest("hex")
      : source;
    return {
      key,
      kind,
      guid,
      frame: name,
      look: String(options.look),
      mixing: String(options.dither),
      calibrated: options.dither === CALIBRATED.dither && options.prepare === CALIBRATED.prepare,
      ...(as.reason ? { reason: as.reason } : {}),
    };
  }
  /** @param {string} guid */
  variants(guid) {
    const matches = new Map();
    for (const [name, client] of this.deps.clients.clients) {
      if (
        client.type !== "openpaper" ||
        !this.playbackPhotos(name).some((p) => p.guid === guid)
      )
        continue;
      const request = this.request(
        name,
        guid,
        client.comparisonPhoto === guid && client.testCard,
      );
      const key = this.fallback(request) ? this.request(name, guid, false, true).key : request.key;
      if (!matches.has(key)) matches.set(key, []);
      matches.get(key).push(name);
    }
    return [...this.cache.entries.values()]
      .filter((row) => row.guid === guid)
      .map(({ key, look, mixing, at, bytes, kind }) => ({
        key,
        look,
        mixing,
        at,
        bytes,
        kind,
        frames: matches.get(key) ?? [],
      }));
  }
  /** @param {string} name @param {string} guid @param {unknown} look */
  setLook(name, guid, look) {
    const client = this.client(name);
    if (!this.deps.album.photo(guid))
      throw new HttpError(404, "unknown_photo", "No such photo in the album");
    if (look !== null && (typeof look !== "string" || !LOOKS.includes(look)))
      throw new HttpError(400, "invalid_setting", "Unknown look");
    const previous = client.photoLooks?.[guid] ?? null;
    if (previous !== look) {
      client.photoLooks = { ...client.photoLooks };
      if (look === null) delete client.photoLooks[guid];
      else client.photoLooks[guid] = look;
      this.deps.clients.openPaperSettingsChanged(name, ["look"]);
      this.prewarm(name);
    }
    return { guid, look };
  }
  /** @param {string} name */
  renderStatus(name) {
    const c = this.client(name);
    const visible = new Set(this.playbackPhotos(name).map((p) => p.guid));
    const due = this.nextAt(name);
    // Keep an active fallback visible until the next picture is due.
    const holding = c.current && visible.has(c.current.guid) && this.fallback(this.request(name, c.current.guid));
    const next =
      c.retryButton ||
      (!c.testMode &&
        !c.resumeNormal &&
        due !== null &&
        !c.lastPicture?.upgrade &&
        Math.max(this.deps.clock.now(), holding ? 0 : (c.nextFetchAt ?? 0)) >= due);
    const card = c.testCard && !c.retryButton;
    const guid = card
      ? (c.comparisonPhoto ?? "test-card")
      : c.playlist.next && visible.has(c.playlist.next)
        ? c.playlist.next
        : !next && c.current && visible.has(c.current.guid)
          ? c.current.guid
          : this.plan(name).items[0]?.guid;
    if (!guid) return null;
    const request = this.request(name, guid, card);
    const status = this.jobs.status(request);
    return this.fallback(request) ? { ...status, fallback: true } : status;
  }

  /** @param {import("./render-jobs.js").Request} request */
  fallback({ key, kind, calibrated }) {
    return kind === "photo" && !calibrated &&
      (this.jobs.failures.get(key)?.count ?? 0) >= FALLBACK_AFTER;
  }

  /** The held picture must still be permitted. Only the real leg has the
   * final sensor reading and needs to check which variant would go out.
   * @param {string} name @param {boolean} probe */
  #holdsPausedPicture(name, probe) {
    const c = this.client(name);
    if (!c.paused || c.resumeNormal || c.playlist.next || !c.lastPicture?.key) return false;
    const guid = c.testCard ? (c.comparisonPhoto ?? "test-card") : c.current?.guid;
    if (!guid) return false;
    if ((!c.testCard || c.comparisonPhoto) &&
        (!this.deps.album.status().set || !this.permitted(name).some((p) => p.guid === guid))) return false;
    if (probe) return true;
    const wanted = this.request(name, guid, c.testCard);
    const variant = this.fallback(wanted) ? this.request(name, guid, false, true) : wanted;
    return variant.key === c.lastPicture.key;
  }

  /** A past-due pointer has no remaining interval. Cap its retries at
   * one fresh interval instead of pinning every retry to the 60 s floor.
   * @param {string} name @param {number} failures */
  retrySeconds(name, failures) {
    const now = this.deps.clock.now();
    const due = this.nextAt(name);
    const cap = this.sleepSeconds(name, due !== null && due <= now ? now : undefined);
    return Math.min(cap, RENDER_RETRY_SECONDS * 2 ** Math.min(failures, 11));
  }

  /** Persist the alarm before answering. The final write can use up to the
   * request deadline. Guard both ends of the possible wake window, from
   * immediate sleep to the full write, download and draw allowance (< 1 min).
   * @param {string} name @param {number} seconds @param {number} [transfer] */
  deviceSleep(name, seconds, transfer = 0) {
    const c = this.client(name);
    const now = this.deps.clock.now();
    if (c.testMode && c.testMode.until > now) return OPENPAPER_TEST_SLEEP_SECONDS;
    const night = /** @type {{start:string,end:string}|null} */ (c.settings.night);
    if (!night) return seconds;
    const earliest = now + seconds * 1000;
    const wake = [earliest, earliest + transfer + RENDER_BUDGET_MS].find((at) => {
      const local = localParts(at, this.deps.zone);
      return inNight(local.hour * 60 + local.minute, night);
    });
    if (wake === undefined) return seconds;
    const end = nextLocalTime(wake, night.end, this.deps.zone, 0);
    if (end - now <= 86_400_000) return Math.ceil((end - now) / 1000);
    // The device accepts at most 24 h. Use the nearer morning if possible.
    // On a 25-hour day even that can be out of range, so wake just before
    // night instead of clipping the alarm to a time inside it.
    const morning = nextLocalTime(now, night.end, this.deps.zone, 60_000 + transfer);
    if (morning - now <= 86_400_000) return Math.ceil((morning - now) / 1000);
    const before = nextLocalTime(now, night.start, this.deps.zone, 0) - 60_000;
    return Math.max(60, Math.min(86400, Math.floor((before - now - transfer) / 1000)));
  }

  /** @param {string} name @param {string} guid @param {boolean} [card] @param {boolean} [background] @param {boolean} [calibrated] @param {As} [as] */
  async rendered(name, guid, card = false, background = false, calibrated = false, as = {}) {
    const wanted = this.request(name, guid, card, false, as);
    calibrated ||= this.fallback(wanted);
    const request = calibrated ? this.request(name, guid, card, true, as) : wanted;
    const failure = this.jobs.failures.get(request.key);
    if (failure && !this.jobs.active(request.key) &&
        this.deps.clock.now() - failure.last < 1000 * this.retrySeconds(name, failure.count - 1))
      throw new HttpError(503, "render_pending", "Render retry deferred");
    const source = this.fingerprint(guid);
    const owner = this.client(name);
    const photo = this.deps.album.photo(guid);
    const options = this.options(name, guid, card, calibrated, as);
    return this.jobs.run(
      request,
      background,
      async (control, geometry) => {
        const render = this.deps.render;
        if (!render.renderSpectra || !render.renderSpectraCard)
          throw new Error("Spectra renderer unavailable");
        if (request.kind === "card")
          return render.renderSpectraCard(options, control);
        if (!photo)
          throw new HttpError(404, "no_images", "No photos for this frame");
        try {
          const input = { ...options, ...geometry };
          if (this.stopped || this.fingerprint(guid) !== source)
            throw new HttpError(
              409,
              "photo_changed",
              "Photo changed while rendering",
            );
          if (request.kind === "comparison") {
            if (!render.renderSpectraComparison)
              throw new Error("Spectra comparison unavailable");
            return await render.renderSpectraComparison(
              photo.file,
              { ...input, comparison: "research" },
              control,
            );
          }
          return await render.renderSpectra(photo.file, input, control);
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "PHOTO_DECODE_FAILED" &&
            this.deps.clients.clients.get(name) === owner &&
            this.fingerprint(guid) === source
          )
            await this.decodeFailed(name, guid, source);
          throw error;
        }
      },
      photo ? (control) => this.deps.geometry(photo, options.smart, control) : undefined,
    );
  }
  /** Startup, automatic album sync and cache deletion share the delay.
   * Explicit settings, previews and device requests are immediately usable. */
  prewarmAll() {
    if (this.stopped) return;
    const remaining = this.warmAfter - this.deps.clock.now();
    for (const [name, client] of this.deps.clients.clients) {
      if (client.type !== "openpaper") continue;
      this.prewarm(name, false, remaining > 0);
    }
  }

  /** Schedule the second pass where work is actually deferred. A photo's
   * own look can require research even on a calibrated frame. */
  #deferResearch() {
    const remaining = this.warmAfter - this.deps.clock.now();
    if (remaining <= 0) return false;
    if (!this.deferred) {
      this.deferred = true;
      void this.deps.clock.sleep(remaining, this.startup.signal).then((elapsed) => {
        if (elapsed) this.prewarmAll();
      });
    }
    return true;
  }

  /** @param {string} [guid] */
  async clearCache(guid) {
    const result = await this.jobs.clear(guid);
    void this.#rewarm();
    return result;
  }

  async #rewarm() {
    // An interactive or nearly finished render can outlive DELETE. Joining
    // that discarded job would satisfy the caller but leave the cache empty.
    const discarded = [...this.jobs.pending.values()].filter((job) => job.cleared);
    await Promise.allSettled(discarded.map((job) => job.work));
    this.prewarmAll();
  }

  /** @param {string} name @param {boolean} [interactiveCard] @param {boolean} [deferResearch] */
  prewarm(name, interactiveCard = false, deferResearch = false) {
    void this.warm(name, interactiveCard, deferResearch).catch(() => {});
  }
  /** @param {string} name @param {boolean} [interactiveCard] @param {boolean} [deferResearch] */
  async warm(name, interactiveCard = false, deferResearch = false) {
    if (this.stopped || !this.deps.render.renderSpectra) return;
    await this.refreshAspects(name);
    if (this.stopped) return;
    const c = this.client(name);
    // An established frame can wake in a minute. Warm a changed picture
    // (including a migration) now, leaving speculative research deferred.
    const changed = (c.current || c.testCard) && (c.pictureRevision ?? 0) > (c.lastPicture?.pictureRevision ?? 0);
    if (c.testCard && !c.retryButton) {
      if (deferResearch && !changed && (c.comparisonPhoto || RESEARCH.includes(String(c.settings.dither))) && this.#deferResearch()) return;
      this.jobs.retain(
        name,
        new Set([
          this.request(name, c.comparisonPhoto ?? "test-card", true).key,
        ]),
      );
      void this.rendered(
        name,
        c.comparisonPhoto ?? "test-card",
        true,
        !interactiveCard,
      ).catch(() => {});
      return;
    }
    if (!this.deps.album.status().set) return;
    const initial = this.plan(name);
    const current = this.playbackPhotos(name).some((p) => p.guid === c.current?.guid)
      ? c.current?.guid
      : initial.items[0]?.guid;
    const visible = new Set(this.photos(name).map((photo) => photo.guid));
    const nextPlan = c.current
      ? initial
      : buildPlaylist({
          photos: this.deps.album.photos(),
          leftOut: new Set(
            this.deps.album
              .photos()
              .filter((p) => !visible.has(p.guid))
              .map((p) => p.guid),
          ),
          order: c.settings.order === "random" ? "random" : "date",
          state: initial.state,
          lastShown: current ?? null,
          count: 1,
        });
    const next =
      c.playlist.next && visible.has(c.playlist.next)
        ? c.playlist.next
        : nextPlan.items[0]?.guid;
    const wanted = new Set([current, next]);
    const keys = new Set();
    for (const guid of wanted) {
      if (!guid) continue;
      const request = this.request(name, guid);
      keys.add(this.fallback(request) ? this.request(name, guid, false, true).key : request.key);
    }
    this.jobs.retain(name, keys);
    // Predict the acknowledged real leg during the startup delay. The
    // unconditional probe alone would always predict the current photo.
    const expectedAt = Math.max(this.deps.clock.now(), c.nextFetchAt ?? 0);
    const advance = c.retryButton || c.playlist.next ||
      (changed && deferResearch && this.#timerDue(c, this.nextAt(name), Math.min(expectedAt, this.warmAfter)));
    const priority = changed ? (advance ? next : current) : null;
    for (const guid of wanted) {
      if (!guid) continue;
      if (deferResearch && guid !== priority && RESEARCH.includes(String(this.options(name, guid).dither)) && this.#deferResearch()) continue;
      void this.rendered(name, guid, false, true, false, { reason: guid === current ? "current" : "next" }).catch(() => {});
    }
  }
  /** @param {string} name @param {string|null} [guid] */
  async preview(name, guid = null) {
    await this.refreshAspects(name);
    const c = this.client(name);
    const wanted = guid ?? (c.testCard ? (c.comparisonPhoto ?? "test-card") : this.previewPhoto(name));
    if (!wanted && !c.testCard)
      throw new HttpError(404, "no_images", "No photos for this frame");
    if (!this.deps.render.spectraPreview)
      throw new Error("Spectra preview unavailable");
    try {
      const bmp = await this.rendered(
        name,
        wanted ?? "test-card",
        !guid && c.testCard === true,
        false,
        false,
        { reason: "preview" },
      );
      return await this.deps.render.spectraPreview(bmp);
    } catch (error) {
      // The page asks again: a full renderer, or a comparison taken back
      // while its preview waited, is no server error.
      if (/** @type {{code?: string}} */ (error)?.code === POOL_UNAVAILABLE)
        throw new HttpError(503, "render_pending", "The renderer is busy; try again shortly");
      throw error;
    }
  }
  /** Relevant playback inputs only, normalised across clients.json revival.
   * An admin choice/settings/card/hidden change starts a fresh decision.
   * @param {import('./clients.js').ClientRecord} c
   */
  wakeKey(c) {
    return openPaperWakeKey(c, this.deps.clients.hidden.rev);
  }
  /** @param {string} name @param {import('node:http').IncomingHttpHeaders} headers @param {boolean} head */
  async current(name, headers, head) {
    const arrivedAt = this.deps.clock.now();
    const previous = this.locks.get(name) ?? Promise.resolve();
    const request = { active: true, arrivedAt };
    const timer = new AbortController();
    const work = previous
      .catch(() => {})
      .then(async () => {
        try {
          if (!request.active)
            throw new HttpError(
              503,
              "render_pending",
              "Picture is warming; retry shortly",
            );
          const c = this.client(name);
          this.deps.clients.refreshOpenPaperMode(
            name,
            head ? {} : openPaperTelemetry(headers),
          );
          let probe = false;
          let wake = null;
          if (!head) {
            // Only values fixed per wake identify its legs. A cleared
            // validator, fresh RSSI or new orientation must still pair.
            const signature = createHash("sha256")
              .update(
                JSON.stringify(
                  [
                    "wakeup",
                    "battery-millivolts",
                    "usb-connected",
                    "charging",
                    "firmware-version",
                    "display",
                  ].map((key) => headers[`x-openpaper-${key}`] ?? null),
                ),
              )
              .digest("hex");
            const pending = c.wake;
            const validator = headers["if-none-match"] ?? null;
            const paired =
              pending &&
              pending.signature === signature &&
              ((arrivedAt >= pending.at &&
                arrivedAt - pending.at <= WAKE_WINDOW_MS) ||
                (pending.real &&
                  Number.isFinite(pending.real.at) &&
                  pending.real.validator === validator &&
                  arrivedAt >= pending.real.at &&
                  arrivedAt - pending.real.at <= REAL_RETRY_WINDOW_MS)) &&
              pending.expected === this.wakeKey(c);
            const newButton =
              paired &&
              headers["x-openpaper-wakeup"] === "button" &&
              pending.offered &&
              headers["if-none-match"] === pending.offered.etag &&
              pending.offered.etag !== pending.base.current?.etag;
            if (!paired || newButton) {
              probe = !headers["if-none-match"];
              wake = {
                at: arrivedAt,
                signature,
                expected: this.wakeKey(c),
                base: structuredClone({
                  current: c.current,
                  playlist: c.playlist,
                  testCard: c.testCard,
                  comparisonPhoto: c.comparisonPhoto,
                  resumeNormal: c.resumeNormal,
                  retryButton: c.retryButton,
                }),
              };
            } else wake = pending;
            c.wake = wake;
            try {
              await this.deps.clients.save();
            } catch (error) {
              c.wake = pending;
              throw error;
            }
          }
          return await this.deliver(
            name,
            headers,
            head,
            request,
            probe,
            !probe && wake
              ? {
                  ...wake,
                  real: {
                    at: arrivedAt,
                    validator: headers["if-none-match"] ?? null,
                  },
                }
              : wake,
          );
        } finally {
          if (this.locks.get(name) === work) this.locks.delete(name);
        }
      });
    this.locks.set(name, work);
    try {
      return await Promise.race([
        work,
        this.deps.clock
          .sleep(RENDER_BUDGET_MS, timer.signal)
          .then((elapsed) => {
            if (elapsed) {
              request.active = false;
              throw new HttpError(
                503,
                "render_pending",
                "Picture is warming; retry shortly",
              );
            }
            return new Promise(() => {});
          }),
      ]);
    } finally {
      timer.abort();
    }
  }
  /** @param {string} name @param {import('node:http').IncomingHttpHeaders} headers @param {boolean} head @param {{active: boolean,arrivedAt:number}} request @param {boolean} probe @param {import('./clients.js').ClientRecord['wake']} wake @returns {Promise<{bmp: Buffer, etag: string, modified: string, sleep: number,pending?:boolean,repeat?:boolean}>} */
  async deliver(name, headers, head, request, probe, wake) {
    const c = this.client(name);
    const state = wake?.base ?? c;
    const telemetry = openPaperTelemetry(headers);
    if (!head) this.deps.clients.seenOpenPaper(name, telemetry);
    this.deps.clients.refreshOpenPaperMode(name, head ? {} : telemetry);
    if (telemetry.display === "epd7") {
      if (!head) await this.deps.clients.save();
      throw new HttpError(
        409,
        "wrong_display",
        "OpenPaper L needs display epd13",
      );
    }
    // Test mode alone ignores sensor and source changes. Old stores can
    // use their photo pointer once in that mode.
    const lastPicture =
      c.lastPicture ??
      (!c.testCard && c.current && c.current.settingsRev === c.rev
        ? {
            etag: c.current.etag,
            pictureRevision: 0,
            hiddenRev: this.deps.clients.hidden.rev,
          }
        : null);
    const lastModified = lastPicture
      ? c.modified?.[lastPicture.etag]
      : undefined;
    if (
      !head &&
      !state.retryButton &&
      !c.lastPicture?.upgrade &&
      telemetry.wakeup === "timer" &&
      lastPicture &&
      lastPicture.pictureRevision === (c.pictureRevision ?? 0) &&
      lastPicture.hiddenRev === this.deps.clients.hidden.rev &&
      lastModified !== undefined &&
      (probe || headers["if-none-match"] === lastPicture.etag) &&
      ((!probe && c.testMode) || this.#holdsPausedPicture(name, probe))
    ) {
      const held = {
        bmp: Buffer.alloc(0),
        etag: lastPicture.etag,
        modified: new Date(lastModified * 1000).toUTCString(),
        sleep: this.deviceSleep(name, this.sleepSeconds(name)),
      };
      // Firmware discards the probe body. Repeat a cached offer as usual,
      // but leave a miss to the real GET, which may have lost its validator.
      if (probe) {
        const row = c.lastPicture?.key && this.cache.entries.get(c.lastPicture.key);
        const bmp = row && await this.cache.get(row.key, row.geometry);
        if (bmp) return { ...held, bmp };
        return {
          pending: true,
          bmp: held.bmp,
          etag: WARMING_TAG,
          modified: new Date(0).toUTCString(),
          sleep: this.deviceSleep(name, RENDER_RETRY_SECONDS),
        };
      }
      const old = {
        wake: c.wake,
        nextFetchAt: c.nextFetchAt,
        pictureActions: c.pictureActions,
        testMode: c.testMode,
      };
      const now = this.deps.clock.now();
      if (c.testMode) c.testMode = { ...c.testMode, served: true };
      c.pictureActions = (c.pictureActions ?? []).map((action) => ({
        ...action,
        deliveredAt:
          action.deliveredAt ?? (action.etag === lastPicture.etag ? now : null),
      }));
      c.nextFetchAt = now + held.sleep * 1000;
      if (wake) c.wake = { ...wake, expected: this.wakeKey(c) };
      const savedTestMode = c.testMode;
      try {
        await this.deps.clients.save();
      } catch (error) {
        const { testMode, ...playback } = old;
        Object.assign(c, playback);
        if (c.testMode === savedTestMode) c.testMode = testMode;
        throw error;
      }
      return held;
    }
    await this.refreshAspects(name);
    // A button proposes leaving a held card; commit only on the real leg,
    // after rendering and persistence succeed.
    const button =
      telemetry.wakeup === "button" ||
      (state.retryButton && telemetry.wakeup === "timer");
    const card = state.testCard === true && (head || !button);
    if (
      (!card || state.comparisonPhoto) &&
      (!this.deps.album.status().set || !this.photos(name).length)
    )
      throw new HttpError(404, "no_images", "No photos for this frame");
    const now = this.deps.clock.now();
    const due = state.current ? this.nextAt(name, state.current.since) : null;
    const validator = headers["if-none-match"];
    const acknowledged =
      typeof validator === "string" &&
      (validator === state.current?.etag ||
        (wake?.offered?.guid === state.current?.guid &&
          validator === wake?.offered?.etag));
    const step =
      !head &&
      (button ||
        (telemetry.wakeup === "timer" &&
          !state.resumeNormal &&
          acknowledged &&
          this.#timerDue(c, due, now)));
    const visible = this.playbackPhotos(name);
    const validCurrent =
      state.current && visible.some((p) => p.guid === state.current?.guid);
    const chosen =
      state.playlist.next && visible.some((p) => p.guid === state.playlist.next)
        ? state.playlist.next
        : null;
    // Once this session offered a successor, every later leg keeps it,
    // even if its validator is absent/newer than the snapshot's. An older
    // conditional real GET can still promote an overdue retry to a step.
    const offeredChange =
      wake?.offered && wake.offered.guid !== state.current?.guid;
    const change =
      !head && (!validCurrent || step || chosen !== null || !!offeredChange);
    // The offered pointer and its playlist were committed together. Reuse
    // both while eligible. The next navigation reconciles the saved round
    // with album additions, including any new orientation matches.
    const offered = wake?.offered;
    const plan = offered && (offeredChange || button) && offered.guid === c.current?.guid &&
      visible.some((photo) => photo.guid === offered.guid)
      ? { items: [offered], state: c.playlist }
      : this.plan(name, chosen, state);
    const guid = card
      ? (state.comparisonPhoto ?? "test-card")
      : ((change || !validCurrent
          ? plan.items[0]?.guid
          : state.current?.guid) ?? visible[0]?.guid);
    if (!guid)
      throw new HttpError(404, "no_images", "No photos for this frame");
    const choice = c.playlist.next;
    const testCard = c.testCard;
    const comparisonPhoto = c.comparisonPhoto;
    const wanted = this.request(name, guid, card);
    const key = c.lastPicture?.key;
    const prior = key ? this.cache.entries.get(key) : undefined;
    const repeatSource = prior &&
      (prior.kind === "card" || visible.some((photo) => photo.guid === prior.guid)) &&
      (!validator || (validator === lastPicture?.etag && telemetry.wakeup === "button"))
      ? prior : null;
    // A cold device needs real bytes. Queue JJN first, before occupying the
    // worker with a long render. A validated timer can keep its own image.
    const fallback = this.fallback(wanted);
    // A first direction card can also use JJN, with its own marks and
    // card key. A comparison must always show the methods it labels.
    const upgrade = !fallback && !head && !repeatSource &&
      (!card || (wanted.kind === "card" && !lastPicture)) &&
      (!validator || telemetry.wakeup === "button") &&
      RESEARCH.includes(wanted.mixing) && !this.cache.entries.has(wanted.key);
    const calibrated = fallback || upgrade;
    const variant = calibrated ? this.request(name, guid, card, true) : wanted;
    const tokenHash = c.tokenSha256;
    const hiddenRev = this.deps.clients.hidden.rev;
    // Inactive caption preferences advance the settings revision alone.
    // Compare the panel revision during this request. All picture actions
    // still change pictureRevision, and the actual render key must match.
    const playbackKey = () => this.wakeKey({ ...c, rev: c.etagRev ?? c.rev });
    const decisionKey = playbackKey();
    let bmp;
    try {
      const wait = new AbortController();
      const slow = RESEARCH.includes(variant.mixing) && !this.cache.entries.has(variant.key);
      const remaining =
        request.arrivedAt + FAST_GRACE_MS - this.deps.clock.now();
      try {
        bmp = await Promise.race([
          // Auto may change orientation between legs. Let the real GET
          // promote this job or preempt the probe's speculative variant.
          this.rendered(name, guid, card, probe && slow, calibrated, { reason: "fetch" }),
          this.deps.clock
            .sleep(
              Math.max(
                0,
                Math.min(remaining, slow ? SLOW_GRACE_MS : FAST_GRACE_MS),
              ),
              wait.signal,
            )
            .then(() => null),
        ]);
      } finally {
        wait.abort();
      }
    } catch (error) {
      if (
        !card &&
        request.active &&
        this.skipped(name).some((p) => p.guid === guid)
      )
        return this.deliver(name, headers, head, request, probe, wake);
      // Fast failures and rejections after the grace use the same policy.
      // Decode failures and ordinary fast-path errors retain their contracts.
      // No room in the renderer is no failure of this photo: the frame
      // keeps its picture and asks again, like for a render still running.
      const failure = this.jobs.failures.get(variant.key);
      if (!failure && !noRoom(error)) throw error;
      bmp = null;
    }
    if (
      !request.active ||
      this.stopped ||
      this.deps.clients.clients.get(name) !== c ||
      c.playlist.next !== choice ||
      c.testCard !== testCard ||
      c.comparisonPhoto !== comparisonPhoto ||
      this.request(name, guid, card).key !== wanted.key ||
      c.tokenSha256 !== tokenHash ||
      this.deps.clients.hidden.rev !== hiddenRev ||
      playbackKey() !== decisionKey ||
      ((!card || comparisonPhoto) &&
        !this.playbackPhotos(name).some((p) => p.guid === guid))
    )
      throw new HttpError(
        503,
        "render_pending",
        "Frame changed while rendering; retry shortly",
      );
    if (!bmp) {
      // A third failure inside the grace still leaves time for JJN.
      if (!calibrated && this.fallback(wanted))
        return this.deliver(name, headers, head, request, probe, wake);
      const job = this.jobs.pending.get(variant.key);
      if (job) job.late = true;
      // Repeat the exact last offer for a button or a validator-less
      // request, including the original tag and Last-Modified. Never
      // substitute a newer variant of the old photo.
      const repeat = repeatSource
        ? await this.cache.get(repeatSource.key, repeatSource.geometry)
        : null;
      if (
        !request.active ||
        playbackKey() !== decisionKey ||
        this.deps.clients.clients.get(name) !== c
      )
        throw new HttpError(
          503,
          "render_pending",
          "Frame changed while waiting",
        );
      // A 304 keeps the physical panel untouched, even if the old entry
      // has been evicted. Do not acknowledge an offer, reset the schedule,
      // exit a card or consume a page choice. Remember a real button press
      // so its next timer still requests the successor, also in test mode.
      const retryAt = this.deps.clock.now();
      const transfer = repeat ? (validator ? BODY_TRANSFER_MS : TRANSFER_DRAW_MS) : 0;
      // Only a delivered body or a validator for an existing picture can
      // justify sleeping through a full paused interval.
      const holding = repeat || (validator && c.modified?.[validator] !== undefined);
      const retry = c.paused && holding ? this.sleepSeconds(name)
        : this.retrySeconds(name, this.jobs.failures.get(variant.key)?.count ?? 0);
      const sleep = this.deviceSleep(name, retry, transfer);
      if (!head && !probe) {
        const previous = {
          retryButton: c.retryButton,
          nextFetchAt: c.nextFetchAt,
          wake: c.wake,
        };
        if (telemetry.wakeup === "button") c.retryButton = true;
        c.nextFetchAt = retryAt + 1000 * sleep + transfer;
        if (wake) c.wake = { ...wake, expected: this.wakeKey(c) };
        try {
          await this.deps.clients.save();
        } catch (error) {
          Object.assign(c, previous);
          throw error;
        }
      }
      const tag = repeat && lastPicture ? lastPicture.etag
        : validator && c.modified?.[validator] !== undefined
          ? validator
          : WARMING_TAG;
      const second = c.modified?.[tag] ?? 0;
      return {
        pending: !repeat,
        repeat: !!repeat,
        bmp: repeat ?? Buffer.alloc(0),
        etag: tag,
        modified: new Date(second * 1000).toUTCString(),
        sleep,
      };
    }
    this.deps.clients.refreshOpenPaperMode(name);
    const resuming = state.resumeNormal || c.resumeNormal;
    const etag = tagOf(
      bmp,
      `${variant.kind}/${variant.key}/${c.etagRev ?? c.rev}`,
    );
    const old = {
      current: c.current,
      retryButton: c.retryButton,
      playlist: c.playlist,
      testCard: c.testCard,
      comparisonPhoto: c.comparisonPhoto,
      modified: c.modified,
      wake: c.wake,
      resumeNormal: c.resumeNormal,
      normalSince: c.normalSince,
      nextFetchAt: c.nextFetchAt,
      pictureActions: c.pictureActions,
      lastPicture: c.lastPicture,
      testMode: c.testMode,
    };
    // Firmware also compares Last-Modified with its stored validator (even
    // empty == empty). Keep an exact persisted ETag/date association, including
    // revisited photos and cards. Resolve same-second changes backwards so
    // dates are unique, valid HTTP dates and never ahead of the server clock.
    const modified = { ...c.modified };
    if (modified[etag] === undefined) {
      const used = new Set(Object.values(modified));
      let second = Math.floor(now / 1000);
      while (used.has(second)) second--;
      modified[etag] = second;
    }
    c.modified = modified;
    if (!head && !probe && !card) {
      if (button) c.retryButton = false;
      c.testCard = false;
      c.comparisonPhoto = null;
      this.deps.clients.deliveredOpenPaper(
        name,
        {
          guid,
          since:
            resuming ||
            change ||
            (c.lastPicture?.upgrade && !upgrade) ||
            (telemetry.wakeup === "timer" &&
              !acknowledged &&
              due !== null &&
              now >= due)
              ? wake?.offered?.guid === guid
                ? wake.offered.since
                : this.deps.clock.now()
              : (state.current?.since ?? now),
          etag,
          renderKey: variant.key,
          settingsRev: c.rev,
          taken: this.deps.album.photo(guid)?.taken,
        },
        change ? { ...plan.state, next: null } : state.playlist,
      );
    }
    if (!head && !probe) {
      if (c.testMode) c.testMode = { ...c.testMode, served: true };
      c.lastPicture = {
        etag,
        pictureRevision: c.pictureRevision ?? 0,
        hiddenRev,
        key: variant.key,
        ...(upgrade ? { upgrade: true } : {}),
      };
      // Only a real GET's validator proves the previous offered change was
      // fetched. A body-dropping probe, HEAD or failed download proves nothing.
      // Until one does, a change this answer carries is sent (PIXD-191), at
      // the time of this answer: the newest when it went out more than once.
      // A change confirmed here keeps the time it went out before, none when
      // the frame already held the picture (the first 304).
      c.pictureActions = (c.pictureActions ?? []).map((action) => {
        const deliveredAt =
          action.deliveredAt ??
          (etag === validator ||
          (action.etag !== null && action.etag === validator)
            ? now
            : null);
        return {
          ...action,
          deliveredAt,
          etag: action.deliveredAt === null ? etag : action.etag,
          sentAt: deliveredAt === null ? now : (action.sentAt ?? null),
        };
      });
      if (resuming && c.resumeNormal) {
        c.resumeNormal = false;
        c.normalSince = card ? now : (c.current?.since ?? now);
      }
    }
    const interval = upgrade && !c.paused ? this.retrySeconds(name, 0) : this.sleepSeconds(
      name,
      probe && (change || resuming) && !card ? now : undefined,
    );
    const transfer = etag === validator ? 0 : TRANSFER_DRAW_MS;
    const sleep = this.deviceSleep(name, interval, transfer);
    if (!head && !probe)
      c.nextFetchAt = this.deps.clock.now() + sleep * 1000 + transfer;
    if (!head && !probe && wake)
      c.wake = {
        ...wake,
        expected: this.wakeKey(c),
        ...(!card && c.current ? { offered: c.current } : {}),
      };
    const savedMode = {
      testMode: c.testMode,
      resumeNormal: c.resumeNormal,
      normalSince: c.normalSince,
    };
    if (!head && !probe) this.previousOffer.set(c, old.lastPicture);
    try {
      await this.deps.clients.save();
    } catch (error) {
      const { testMode, resumeNormal, normalSince, ...playback } = old;
      Object.assign(c, playback);
      // Page actions can end or extend the mode while this save is pending.
      if (c.testMode === savedMode.testMode) c.testMode = testMode;
      if (c.resumeNormal === savedMode.resumeNormal)
        c.resumeNormal = resumeNormal;
      if (c.normalSince === savedMode.normalSince) c.normalSince = normalSince;
      throw error;
    } finally {
      this.previousOffer.delete(c);
    }
    // The 8 s cover this write too: when it outlasted them, the frame was
    // told 503 and no picture went out with this answer. So nothing was
    // sent: every change it stamped gets back the etag and time it had
    // before (none, or those of an earlier answer, which a validator can
    // still name), and that is written down. `deliveredAt` stays as set
    // above: a validator that named an earlier answer is the frame's word,
    // whatever became of this answer. A change made on the page during the
    // write is not in `old` and carries no stamp.
    if (!request.active && !head && !probe) {
      // Keep the committed playback decision (current and wake) for
      // retries. A comparison that missed the deadline was never offered.
      if (card && comparisonPhoto) c.lastPicture = old.lastPicture;
      const before = new Map(
        (old.pictureActions ?? []).map((action) => [action.id, action]),
      );
      c.pictureActions = (c.pictureActions ?? []).map((action) => {
        const prior = before.get(action.id);
        return prior && prior.deliveredAt === null
          ? { ...action, etag: prior.etag, sentAt: prior.sentAt ?? null }
          : action;
      });
      await this.deps.clients.save();
    }
    this.prewarm(name);
    return {
      bmp,
      etag,
      modified: new Date(modified[etag] * 1000).toUTCString(),
      sleep,
    };
  }
  async stop() {
    this.stopped = true;
    this.startup.abort();
    for (const job of this.jobs.pending.values()) job.control.cancel?.(true);
    await Promise.allSettled([
      ...[...this.jobs.pending.values()].map((job) => job.work),
      ...this.locks.values(),
    ]);
  }
}
