/** Offline OpenPaper delivery (PIXD-173). One persisted pointer per frame.
 * If-None-Match acknowledges the delivered image: a timer carrying an older
 * tag (or none after a failed first download) retries that pointer, even days
 * later. A late acknowledged timer advances once. Buttons and page choices
 * explicitly advance; motion/reset/HEAD never advance the schedule.
 * Timer drift allowance: 3% of interval, capped at 120 s, never across night.
 *
 * Every request answers four questions, each from its own source (PIXD-195).
 *
 * 1. Which leg of which wake? From the device's facts, nothing else.
 * Offline firmware sends a body-dropping, unconditional probe then a real
 * GET. Pair those within 10 s of arrival using only wake-fixed headers
 * (wakeup, battery, USB, charging, firmware and display). RSSI is sampled per
 * request and orientation can change or appear between legs, so neither
 * identifies a wake. Ten seconds covers the observed ~1 s pair and our 8 s
 * render budget. Remember each real GET's arrival and exact If-None-Match
 * (including absence). The retry window starts when that response is
 * prepared, before the final save, and is refreshed on each retry. After an
 * answer with a body it is 38 s: the firmware gives a body up 15 s after its
 * last byte and asks again 1–3 s later. With 3 s for the save that leaves
 * 17 s for the body, ~9 s on good Wi-Fi. No other wake comes that soon: a
 * successful 200 needs ~46 s to download, convert and draw, at least 40 s
 * with the fastest body. A 304 has no body to wait for, and the next press
 * can come sooner after it: 30 s. Every sleep is at least 60 s, in test mode
 * and after a failed update too (60 to 300 s first, then 15 and 60 min). A
 * new unconditional probe cannot match a real leg with a validator.
 * Double-press wakes need no press-time debounce.
 * The wake stays for the whole probe window: an orphan probe then
 * another pair must not step twice. A button acknowledging the newly offered
 * ETag proves a new wake and starts another at once. Indistinguishable
 * validator-less wakes inside the window share one decision. A lone probe
 * expires without consuming anything; restart preserves it.
 * No server state identifies a wake. A page edit, a hide on any frame, a
 * mode change, a restart or a migration between two legs can change what is
 * answered. It cannot make a retry a new wake, so it cannot step twice.
 *
 * 2. What should the frame show? (#decision) From the playback the wake
 * started with, what the page asks now, the wake's reason, the validator and
 * live eligibility. Never commit a probe's proposed pointer, choice, card
 * exit or interval. The real GET decides from the untouched state; only its
 * ETag can acknowledge a due timer.
 * A wake that answered with a photo repeats that photo on every later leg,
 * in the variant valid then, with its time and playlist. A missing body or a
 * pending upgrade never creates another step. Only a photo that stopped
 * being eligible, a card the page asked for since, or a choice the wake did
 * not start with selects again, from the same base. A press leaves only the
 * card it found.
 * The decision runs again after every await. A different answer starts over
 * inside the request's budget instead of failing the request.
 *
 * 3. Does the frame hold it already? Compare the validated offer with the
 * selected variant and its actual geometry before considering an emergency
 * render. Navigation can commit without a draw. Then 304 without bytes, in every mode
 * and for every wake reason: an evicted cache costs no render and no retry.
 * Anything else needs bytes, rendered within the budget.
 * Pending work leaves playback untouched. Buttons and unconditional legs
 * can repeat the last eligible BMP with its original validators. Without a
 * repeat, cold research photos and direction cards can start with
 * calibrated JJN and upgrade on a later wake. Otherwise a conditional GET
 * can keep its picture with 304. An unconditional GET could be recovery
 * after a lost probe and needs a BMP even when the worker is unavailable.
 * The waiting screen never counts as an offer.
 * Remember a real pending button across restart. Its timer retries the
 * step, motion does not.
 * Failed jobs back off per key. Three failures select JJN for that photo.
 * A photo that does not decode counts once per wake that asked for it, and
 * three such wakes skip it until its source changes. A file that cannot be
 * read says nothing about the photo. It ends in the same pending answer, and
 * three such wakes only pass it by: the server reads the file again after
 * each album sync, so no wake is spent on finding out.
 * A renderer with no room (pool or queue full, the job shed) is pending too,
 * never an HTTP error: it says nothing about the photo and counts nothing.
 * Render first, persist before answering; serialize requests per frame.
 *
 * 4. When does it wake next? By what is outstanding after the answer.
 * Nothing outstanding: the schedule (the picture's remaining time; a full
 * interval for a card or a paused frame; the night's end at night).
 * Work outstanding (a render not ready, a step owed, an upgrade, a frame
 * without a picture): the bounded retry, 60 s doubling with each failure up
 * to one interval. A motion or reset wake while a step is owed keeps that
 * retry, since only a timer pays the step. No eligible photo at all: one interval, since no render
 * will bring one. Test mode: 60 s. Each value is checked against the night
 * with the transfer, the draw and the final write.
 *
 * Test mode (PIXD-185) retains the same pairing/acknowledgement contract:
 * 60 s sleeps, no timer advance, nights ignored. Only page picture actions
 * extend its persisted 15 min deadline. After a real GET in test mode,
 * idle/low battery/manual exit anchors normal scheduling afresh and holds the
 * first normal real wake (and retries). An unused mode keeps the old schedule.
 * It also holds an acknowledged timer's picture across sensor and source
 * changes until a page action asks for a change.
 * Paused (PIXD-193; clients.js `paused`): no timer advances, however late,
 * and a permitted photo stays although it stopped matching the orientation.
 * Everything else is as without it: the validator still acknowledges, a page
 * choice, a look, a setting and a button still change the picture at that
 * wake or, when their render is not ready, a minute later, and the frame
 * otherwise sleeps a full interval (or to the night's end).
 * The pointer and its `since` stay, so after Resume a
 * picture whose time has passed changes at the next timer wake, and one
 * whose time has not keeps its time. The real GET decides by the pause as
 * it stands then (a probe commits nothing): paused between a wake's probe
 * and its real GET, the picture stays; resumed there, a due timer steps.
 *
 * Sent photo (PIXD-174; sent-photos.js): a photo for this frame alone. It is
 * a page choice like any other and adds no state here. It differs in what
 * `playback` finds (eligible, but never in the selection) and in what `plan`
 * goes on from: its pointer carries the album's `place`, and neither the
 * rounds nor that place move while it is chosen or shown.
 * How long it stays is the owner's (SENT_POLICY.stay): until its interval is
 * over, or until it is removed or left. The latter is the hold of a paused
 * frame, asked of the pointer instead of the frame (`stays`), so it is no
 * state either: once the pointer is on the album again, so is the schedule.
 */
import { fingerprint, smartInput } from "./smart-crop.js";
import sharp from "sharp";
import { RENDERER_VERSION, CALIBRATION_HASH, encodeBmp, WIDTH, HEIGHT } from "./spectra.js";
import { intoBuffer, PHOTO_DECODE_FAILED, PHOTO_PREPARE_FAILED, PHOTO_READ_FAILED, unreadable, withPhoto } from "./photo-layout.js";
import { pixelText } from "./pixel-font.js";
import { createHash } from "node:crypto";
import { FALLBACK_AFTER, geometryId, RenderJobs, researchRender } from "./render-jobs.js";
import { POOL_UNAVAILABLE } from "./render-pool.js";
import { LOOKS, RESEARCH, preset } from "./looks.js";
import { HttpError } from "../core/errors.js";
import { CLIENT_TYPES } from "./schema.js";
import { isSent, SENT_POLICY } from "./sent-photos.js";
import { OPENPAPER_TEST_MIN_MILLIVOLTS, OPENPAPER_TEST_SLEEP_SECONDS, pixelCaption, pruneModified } from "./clients.js";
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
/** What can be wrong with a photo's render. A wake never ends in an HTTP
 * error for one of these, whether or not the failure is on record. */
const PHOTO_FAULTS = [PHOTO_DECODE_FAILED, PHOTO_READ_FAILED, PHOTO_PREPARE_FAILED];
/** So many wakes ask for a photo in vain before it is skipped or passed by. */
const WAKES = 3;
/** @param {Buffer} bytes @param {string} identity */
const tagOf = (bytes, identity) =>
  `"${createHash("sha256").update(identity).update(bytes).digest("hex")}"`;
const WARMING_TAG = tagOf(Buffer.alloc(0), "warming");
/** What an answer that is being written set on a frame's record and takes back when it rolls back (deliver's `old`;
 * the other writers keep a copy of the whole record): the playback every view reads from `clients.beforeOffer`. */
const OFFERED = ["current", "retryButton", "playlist", "testCard", "comparisonPhoto", "modified", "wake", "resumeNormal", "normalSince", "nextFetchAt", "pictureActions", "lastPicture", "validatedPicture", "testMode"];
// Stable across restarts. Reserve seconds 1–4 after the neutral probe's
// epoch for the four buffer turns of the built-in waiting picture.
const WAITING_TAGS = [0, 90, 180, 270].map(turn => tagOf(Buffer.alloc(0), `waiting/v1/${turn}`));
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
/** After an answer with a body: 3 s save, a slow body, 15 s stall, 3 s gap. */
export const REAL_RETRY_WINDOW_MS = 38_000;
/** After a 304. */
export const BODYLESS_RETRY_WINDOW_MS = 30_000;
/** Successful 200 transfer, conversion and draw allowance (~46 s above). */
export const TRANSFER_DRAW_MS = 46_000;
/** A repeat with a matching validator downloads the body but skips the draw. */
const BODY_TRANSFER_MS = 9000;
/** The same body on weak Wi-Fi, the most the retry window allows for. */
const SLOW_BODY_MS = 17_000;
/** The final save's share of that window. A slower one starts over. */
const SAVE_MS = 3000;

/** Last resort when even the fast worker job has no slot. No source pixels,
 * renderer, claims or playback state. Keep the same tag until real content
 * is ready, so waiting another interval does not flash the panel again.
 * @param {import("./clients.js").ClientRecord} client */
function waitingPicture(client) {
  const { landscape, buffer } = openPaperOrientation(client);
  const w = landscape ? HEIGHT : WIDTH;
  const h = landscape ? WIDTH : HEIGHT;
  const { mask, width, height } = pixelText("Preparing picture", "small");
  const pixels = new Uint8Array(w * h).fill(6);
  const scale = 8;
  const left = (w - width * scale) / 2;
  const top = (h - height * scale) / 2;
  for (let y = 0; y < height * scale; y++)
    for (let x = 0; x < width; x++) {
      if (!mask[Math.floor(y / scale) * width + x]) continue;
      const start = (top + y) * w + left + x * scale;
      pixels.fill(0, start, start + scale);
    }
  return encodeBmp(intoBuffer(pixels, w, h, /** @type {0|90|180|270} */ (buffer), WIDTH, HEIGHT));
}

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

/** A wake-up for the battery record. The picture's tag is shortened: it only has to differ from another one's. Empty: it holds none yet.
 * @param {number} at @param {Record<string, unknown>} state @param {string} [tag] @returns {import("./power.js").Point} */
function wakePoint(at, { volts, usb, charging, rssi, wakeup }, tag) {
  return /** @type {import("./power.js").Point} */ ({
    at, volts, usb, charging, rssi, wakeup, tag: tag ? createHash("sha256").update(tag).digest("hex").slice(0, 8) : "",
  });
}

export class OpenPaperFrames {
  /** `album` also finds a photo sent to one frame by its id (sent-photos.js); its photos() are the album's alone.
   * @param {{dir: string, clients: import('./clients.js').FrameClients, album: import('./service.js').PhotoSource, render: import('./service.js').RenderLike, clock: import('../types.js').Clock, logger: import('../types.js').Logger, zone: string,
   * geometry: (photo: import('./service.js').AlbumPhoto, smart?: import('./smart-crop.js').SmartInput, control?:import('./render-pool.js').RenderControl) => Promise<object>,
   * knownGeometry: (photo: import('./service.js').AlbumPhoto, smart?: import('./smart-crop.js').SmartInput) => object|undefined,
   * sentPolicy?: import('./sent-photos.js').SentPolicy}} deps */
  constructor(deps) {
    this.deps = deps;
    this.sentPolicy = deps.sentPolicy ?? SENT_POLICY;
    /** @type {Map<string, Promise<unknown>>} */
    this.locks = new Map();
    this.jobs = new RenderJobs(deps, `${RENDERER_VERSION}/${CALIBRATION_HASH}`);
    this.cache = this.jobs.cache;
    /** @type {Map<string, {fingerprint: string, aspect: number}>} */
    this.aspects = new Map();
    // Photos whose file could not be read, by frame: the file's version, the
    // wakes that asked for it, and whether rotation passes it by for now. In
    // memory: nothing here is for good, and a restart starts over.
    /** @type {WeakMap<import('./clients.js').ClientRecord, Map<string, {fingerprint: string, wakes: number[], passed: boolean}>>} */
    this.unread = new WeakMap();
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
  /** File identity changes when sync replaces the bytes, even at the same path/size.
   * @param {string} guid
   */
  fingerprint(guid) {
    return fingerprint(this.deps.album.photo(guid));
  }
  /** Three wakes could not decode the very file. @param {string} name @param {string} guid */
  #broken(name, guid) {
    const failure = this.client(name).decodeFailures?.[guid];
    return !!failure && failure.count >= WAKES && failure.fingerprint === this.fingerprint(guid);
  }
  /** @param {string} name */
  skipped(name) {
    return this.deps.album.photos().filter((p) => this.#broken(name, p.guid));
  }
  /** This frame's own sent photos it may show (PIXD-174). Never part of
   * the selection, so never of the order, the numbers or the chooser.
   * @param {string} name */
  sent(name) {
    return (this.client(name).sent ?? []).map((p) => p.guid).filter((guid) => !this.#broken(name, guid));
  }
  /** Does the frame stay on this picture until somebody changes it? Paused,
   * on any. Otherwise only on a photo sent to it, if the owner wants that
   * (SENT_POLICY.stay): then all that a pause does holds for as long as the
   * pointer is on it, and nothing else asks for either of the two.
   * @param {string} name @param {string|null} [guid] what its pointer names */
  stays(name, guid = this.client(name).current?.guid) {
    return !!this.client(name).paused ||
      (this.sentPolicy.stay === "until-removed" && !!guid && this.sent(name).includes(guid));
  }
  /** A photo of the album, or one sent to this very frame.
   * @param {string} name @param {string} guid */
  photoFor(name, guid) {
    const photo = this.deps.album.photo(guid);
    return photo && (photo.frame === undefined || photo.frame === name) ? photo : undefined;
  }
  /** May this frame show the photo? Of the album what it is permitted, and
   * what was sent to it. @param {string} name @param {string} guid */
  eligible(name, guid) {
    return this.permitted(name).some((p) => p.guid === guid) || this.sent(name).includes(guid);
  }
  /** A wake asked for this photo and it does not decode. Each wake counts
   * once per photo, whichever of its legs saw it, however late the job ended
   * and whichever wake counted meanwhile. Three wakes skip the photo until
   * its source changes.
   * @param {string} name @param {string} guid @param {string} fingerprint @param {number} wake the wake's first arrival */
  async decodeFailed(name, guid, fingerprint, wake) {
    const c = this.client(name);
    c.decodeFailures ??= {};
    const previous = c.decodeFailures[guid];
    const known = previous?.fingerprint === fingerprint ? previous : null;
    // A record from before the wakes were kept has a count alone.
    const wakes = Array.isArray(known?.wakes) ? known.wakes : [];
    if (wakes.includes(wake)) return;
    const count = Math.min(WAKES, (known?.count ?? 0) + 1);
    c.decodeFailures[guid] = { fingerprint, count, wakes: [...wakes, wake].slice(-WAKES) };
    if (count === WAKES && (known?.count ?? 0) < WAKES) {
      const sent = this.deps.clients.withdrawSent(name, guid);
      this.deps.logger.warn(
        `[Frames] ${name}: skipping photo ${guid} after 3 failed decodes; ${sent ? "it was sent to this frame and has to be sent again" : "retry after album sync changes it"}`,
      );
    }
    await this.deps.clients.save();
  }
  /** A wake asked for this photo and its file could not be read. That says
   * nothing about the photo, but it must not hold the slideshow either: after
   * three wakes rotation passes it by for now, chosen on the page, sent to
   * the frame or neither. Unlike a photo that does not decode, a sent one
   * is not taken back: its choice waits until the file can be read.
   * @param {string} name @param {string} guid @param {string} fingerprint @param {number} wake the wake's first arrival */
  #unreadable(name, guid, fingerprint, wake) {
    const c = this.client(name);
    const photos = this.unread.get(c) ?? new Map();
    this.unread.set(c, photos);
    const known = photos.get(guid);
    const entry = known?.fingerprint === fingerprint ? known : { fingerprint, wakes: [], passed: false };
    photos.set(guid, entry);
    if (!entry.wakes.includes(wake)) entry.wakes = [...entry.wakes, wake].slice(-WAKES);
    if (entry.wakes.length < WAKES) return;
    // Its comparison ends for good, not only until the file is back.
    if (c.testCard && c.comparisonPhoto === guid) this.deps.clients.openPaperCard(name, false);
    if (entry.passed) return;
    entry.passed = true;
    this.deps.logger.warn(
      `[Frames] ${name}: passing by photo ${guid}, its file could not be read in 3 wakes; tried again after each album sync`,
    );
  }
  /** The photos rotation passes by for now. A replaced file is a new one.
   * @param {string} name */
  passedBy(name) {
    const passed = new Set();
    for (const [guid, entry] of this.unread.get(this.client(name)) ?? [])
      if (entry.passed && entry.fingerprint === this.fingerprint(guid)) passed.add(guid);
    return passed;
  }
  /** Album sync published its index. Try the passed-by files here: a wake
   * that finds out for itself can get its answer before the failure and would
   * hold the slideshow again after every sync. The wakes stay on record, so
   * one more unreadable answer passes the photo by at once. */
  async synced() {
    const passed = [...this.deps.clients.clients.values()]
      .flatMap((client) => [...(this.unread.get(client) ?? [])])
      .filter(([, entry]) => entry.passed);
    const recheck = new Set(passed.map(([guid]) => guid));
    // Even a speculative render can have left a read delay before any wake asked.
    for (const failure of this.jobs.failures.values()) if (failure.unread) recheck.add(failure.guid);
    for (const guid of recheck) {
      const photo = this.deps.album.photo(guid);
      if (!photo) continue;
      // Of a sent photo there is no other copy to fetch (sent-photos.js).
      if (await unreadable(photo.file)) {
        this.deps.album.recheck?.(guid);
        continue;
      }
      // That it could not be read holds its next render back no more.
      for (const [key, failure] of [...this.jobs.failures])
        if (failure.guid === guid && failure.unread) await this.jobs.readable(key);
      for (const [other, entry] of passed) if (other === guid) entry.passed = false;
    }
    this.prewarmAll();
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
      const read = async (/** @type {string|Buffer} */ input) => {
        const meta = await sharp(input, { failOn: "error" }).metadata();
        aspect =
          (meta.autoOrient?.width ?? meta.width ?? photo.width) /
          (meta.autoOrient?.height ?? meta.height ?? photo.height);
      };
      try {
        try {
          await read(photo.file);
        } catch {
          // Sharp reads the header alone, but does not say what failed.
          await withPhoto(photo.file, read);
        }
      } catch (error) {
        /* A decode failure is counted by the renderer, not metadata inspection.
         * A file that cannot be read now is asked again the next time. */
        if (/** @type {{code?:string}} */ (error).code === PHOTO_READ_FAILED) {
          this.aspects.delete(photo.guid);
          continue;
        }
      }
      this.aspects.set(photo.guid, { fingerprint, aspect });
    }
  }
  /** @param {string} name */
  permitted(name) {
    if (!this.deps.album.status().set) return [];
    const left = this.deps.clients.hiddenFor(name);
    const skipped = new Set(this.skipped(name).map((p) => p.guid));
    return this.deps.album
      .photos()
      .filter((p) => !left.has(keyOf(p.guid)) && !skipped.has(p.guid));
  }
  /** `all` may be shown, `open` can be read as far as is known, `photos` are
   * those to choose from: they suit the frame's orientation as well, and
   * passing by never leaves the frame without one to try. `passed`: how many
   * of them it takes from the choice.
   * @param {string} name @param {import('./smart-crop.js').ReviewShape} [review] */
  selection(name, review) {
    const all = this.permitted(name);
    const passed = this.passedBy(name);
    const open = all.filter((p) => !passed.has(p.guid));
    const tried = open.length ? open : all;
    const c = this.client(name);
    if (!c.settings.match_orientation) return { all, open, photos: tried, passed: all.length - tried.length, fallback: false };
    const landscape = review
      ? review === "landscape"
      : openPaperOrientation(c).landscape;
    const matching = tried.filter((p) => {
      const aspect = this.aspects.get(p.guid)?.aspect ?? p.width / p.height;
      return (
        !Number.isFinite(aspect) ||
        aspect <= 0 ||
        (aspect >= 0.9 && aspect <= 1.1) ||
        (landscape ? aspect > 1.1 : aspect < 0.9)
      );
    });
    return {
      all,
      open,
      photos: matching.length ? matching : tried,
      passed: all.length - tried.length,
      fallback: all.length > 0 && matching.length === 0,
    };
  }
  /** @param {string} name */
  photos(name) {
    return this.selection(name).photos;
  }
  /** Orientation limits navigation. A paused photo and a comparison each
   * have their own hold, subject to removal, hiding and decode exclusions. A
   * comparison ends too when its photo is passed by. A paused photo stays.
   * A sent photo was chosen for this frame as it hangs: the orientation does
   * not filter it. It is passed by like the album's photos while its file
   * cannot be read, and like them only while the album has one that can.
   * @param {string} name @param {import("./clients.js").Playback} [c] */
  playback(name, c = this.client(name)) {
    const { all, open, photos } = this.selection(name);
    const sent = this.sent(name);
    const passed = this.passedBy(name);
    const readable = open.some(p => !passed.has(p.guid)) ? sent.filter(guid => !passed.has(guid)) : sent;
    const permitted = new Set([...all.map(p => p.guid), ...sent]);
    const visible = new Set([...photos.map(p => p.guid), ...readable]);
    const current = c.current && (this.stays(name, c.current.guid) ? permitted : visible).has(c.current.guid)
      ? c.current.guid : null;
    const choice = c.playlist.next && visible.has(c.playlist.next) ? c.playlist.next : null;
    const compared = c.comparisonPhoto;
    const card = c.testCard && (!compared || (sent.includes(compared) && !passed.has(compared)) || open.some(p => p.guid === compared))
      ? compared ?? "test-card" : null;
    return { permitted, visible, current, choice, card };
  }
  /** The preview, look samples and comparison must agree even if a pending
   * choice has fallen out of the selection since it was queued.
   * @param {string} name */
  previewPhoto(name) {
    const { card, choice, current } = this.playback(name);
    return (card && this.client(name).comparisonPhoto) ?? choice ?? current ?? this.plan(name).items[0]?.guid;
  }
  /** @param {string} name @param {number} [since] @param {string|null} [guid] the picture it is asked of */
  nextAt(
    name,
    since = this.client(name).testCard
      ? this.deps.clock.now()
      : this.client(name).current?.since,
    guid = this.client(name).current?.guid,
  ) {
    const c = this.client(name);
    if (c.testMode && c.testMode.until > this.deps.clock.now()) return null;
    // Paused, or on a photo it stays on: no change is due. (Its sleep is a full interval from the request, as for
    // any pointer without one.)
    if (this.stays(name, guid)) return null;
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
  /** @param {string} name @param {number} [since] @param {string} [guid] the picture it is asked of */
  sleepSeconds(name, since = undefined, guid = undefined) {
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
    const idle = this.stays(name, guid)
      ? framePosition({ shownAt: now, now, intervalMin: interval, night, tz: this.deps.zone }).nextAt
      : null;
    const at =
      inNight(p.hour * 60 + p.minute, night) && night
        ? nextLocalTime(now, night.end, this.deps.zone, 0)
        : (this.nextAt(name, since, guid) ?? idle ?? now + interval * 60_000);
    return Math.max(60, Math.min(86400, Math.ceil((at - now) / 1000)));
  }
  /** Where a frame stands in the album: at the photo of its pointer, or,
   * while a sent photo is up, at the album photo before it.
   * @param {Pick<import('./clients.js').ClientRecord, 'current'>} c @returns {import('./clients.js').AlbumPlace|null} */
  #place({ current }) {
    return current?.place !== undefined ? current.place : (current ?? null);
  }
  /** Keep a removed photo's place as a left-out tombstone, so its successor
   * is still next in both date and saved random rounds.
   * @param {import('./clients.js').AlbumPlace|null} place */
  #albumAround(place) {
    const all = [...this.deps.album.photos()];
    if (place && !all.some((p) => p.guid === place.guid))
      all.push({
        guid: place.guid,
        taken: place.taken ?? "",
        width: 0,
        height: 0,
        file: "",
        bytes: 0,
      });
    return all;
  }
  /** What comes next, and the rounds after it. A sent photo leaves the
   * rounds and the place in them alone: the album goes on after it as if
   * it had not been there. With no album photo to follow, it stays.
   * @param {string} name @param {string|null} [chosen] @param {Pick<import('./clients.js').ClientRecord, 'current'|'playlist'>} [c] @param {Set<string>} [visible]
   * @returns {{items: Array<{guid: string, taken: string}>, state: import('./playlist.js').PlaylistState}} */
  plan(name, chosen = null, c = this.client(name), visible = this.playback(name).visible) {
    const own = new Set(this.sent(name));
    const stay = (/** @type {string} */ guid) => ({ items: [{ guid, taken: "" }], state: c.playlist });
    if (chosen && own.has(chosen)) return stay(chosen);
    const place = this.#place(c);
    const all = this.#albumAround(place);
    const next = buildPlaylist({
      photos: all,
      leftOut: new Set(
        all.filter((p) => !visible.has(p.guid)).map((p) => p.guid),
      ),
      order: this.client(name).settings.order === "random" ? "random" : "date",
      state: c.playlist,
      lastShown: chosen === place?.guid ? null : (place?.guid ?? null),
      count: 1,
      startAt: chosen,
    });
    return !next.items.length && c.current && own.has(c.current.guid) && visible.has(c.current.guid)
      ? stay(c.current.guid) : next;
  }
  /** @param {string} name @param {{step?: unknown, photo?: unknown}} body */
  choose(name, body) {
    const c = this.client(name);
    const photos = this.photos(name);
    const own = this.sent(name);
    let guid = /** @type {string|null} */ (null);
    if (body.photo === null) guid = null;
    else if (typeof body.photo === "string" && own.includes(body.photo)) {
      if (!this.playback(name).visible.has(body.photo))
        throw new HttpError(503, "photo_unreadable", "This photo's file cannot be read right now. Try again later.");
      guid = body.photo;
      this.deps.clients.markSent(name, guid);
    } else if (typeof body.photo === "string" && isSent(body.photo)) {
      // Not of the album, so not "no such photo in the album".
      if (c.sent?.some((photo) => photo.guid === body.photo))
        throw new HttpError(422, "broken_photo", "pixdcon cannot read this photo any more. Send it again from your device.");
      throw new HttpError(404, "unknown_photo", "pixdcon no longer has this photo. Choose it on your device again.");
    } else if (typeof body.photo === "string") {
      const p = this.deps.album
        .photos()
        .find((p) => keyOf(p.guid) === keyOf(String(body.photo)));
      if (!p)
        throw new HttpError(404, "unknown_photo", "No such photo in the album");
      if (!photos.some((q) => q.guid === p.guid))
        throw new HttpError(
          409,
          "left_out",
          "This photo is left out, cannot be read right now or does not match the frame orientation",
        );
      guid = p.guid;
    } else if (body.step === 1 || body.step === -1) {
      if (!photos.length)
        throw new HttpError(404, "no_images", "No photos for this frame");
      const { choice, current } = this.playback(name);
      // From a sent photo a step goes back into the album, to the photos
      // either side of the gap it stands in, also once it was removed.
      const behind = c.current?.place !== undefined;
      const sent = choice ? own.includes(choice) : behind;
      const place = this.#place(c);
      const from = sent ? (place?.guid ?? null) : (choice ?? current);
      if (body.step === 1 && (sent || from === current))
        guid = this.plan(name).items[0]?.guid ?? null;
      else {
        const order = buildPlaylist({
          photos: sent ? this.#albumAround(place) : this.deps.album.photos(), state: c.playlist,
          lastShown: behind ? (place?.guid ?? null) : current,
          order: c.settings.order === "random" ? "random" : "date", count: 0,
        }).state.rounds[0];
        const at = Math.max(0, from ? order.indexOf(from) : 0);
        for (let n = sent ? 0 : 1; n <= order.length; n++) {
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
    this.deps.clients.openPaperAction(name, body.step === 1 ? "Next photo" : body.step === -1 ? "Previous photo"
      : guid && own.includes(guid) ? "Sent photo" : "Choose photo");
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
      ...(photo.frame === undefined ? {} : { sent: true }),
    };
  }
  /** What the frame was handed last, and whether it has said so since (PIXD-219): all the page may say is on the frame.
   * `showing` is the pointer's photo as today's settings render it, which a sleeping frame does not have after a
   * change; and a card that was asked for is not the card the frame holds. The render pixdcon gave it says which
   * picture that was and in which look, while the cache has it; the frame confirms it when it names it at its next
   * fetch (its validator). A photo that is gone (a sent photo that was removed, an album photo that left the album)
   * is not named again and its render is not pointed to: it is on the panel until the frame fetches, not in the page.
   * Nor is a render that the cache holds under the same key in another crop by now (a refreshed focus): those are
   * other pixels than the frame got, and what the frame confirmed is not theirs.
   * @param {string} name @param {import("./clients.js").Playback} [c] the committed state (not an offer that may still roll back), as every view reads it
   * @returns {{kind: "photo"|"card"|"comparison"|null, guid: string|null, taken?: string, sent?: true, key: string|null, geometry: string|null, look: string|null, mixing: string|null, confirmedAt: number|null}|null}
   *   null: nothing was handed yet. kind null: a card whose render is not kept any more. guid null: a card, or a photo that
   *   is gone. key null (with geometry, look and mixing): the render is not kept any more as the frame got it, or is of
   *   a photo that is gone. geometry: the crop of that render, by its id; with the key it names one picture
   *   (GET …/renders/<key>.webp?g=<geometry>). */
  handed(name, c = this.deps.clients.beforeOffer.get(this.client(name)) ?? this.client(name)) {
    // An old store has only its photo pointer.
    const last = c.lastPicture ?? (c.current ? { etag: c.current.etag, key: c.current.renderKey, geometry: undefined } : null);
    if (!last) return null;
    const entry = last.key ? this.cache.entries.get(last.key) : undefined;
    const pointed = c.current?.etag === last.etag ? c.current : null;
    const kind = /** @type {"photo"|"card"|"comparison"|null} */ (entry?.kind ?? (pointed ? "photo" : null));
    const of = kind === "card" ? undefined : (entry?.guid ?? pointed?.guid);
    const photo = of === undefined ? undefined : this.photoFor(name, of);
    // Its render, while pixdcon keeps it as the frame got it (the same crop; an old store did not write that down)
    // and the photo it is of is still the frame's.
    const kept = entry && (of === undefined || photo) && (!last.geometry || entry.geometry === last.geometry) ? entry : undefined;
    return {
      kind,
      guid: photo ? photo.guid : null,
      ...(photo ? (photo.frame === undefined ? { taken: photo.taken } : { sent: /** @type {const} */ (true) }) : {}),
      key: kept ? kept.key : null,
      geometry: kept?.geometry ?? null,
      look: kept?.look ?? null,
      mixing: kept?.mixing ?? null,
      confirmedAt: c.validatedPicture?.etag === last.etag ? (c.validatedPicture.validatedAt ?? null) : null,
    };
  }
  /**
   * What the frame's next timer wake brings, as things stand (PIXD-219 round 3): what the page says beside "Up
   * next", so that it guesses nothing. It is the decision that wake itself makes (#decision), asked ahead of it
   * with what such a wake brings along: the time the frame said it fetches next, a timer as its reason, and as its
   * validator the picture it was handed last. On top of that the two cases in which a wake is answered with 304
   * to that validator (deliver): the render it would get is the one it has, by key and crop, or test mode holds
   * what it has until the page asks for something.
   *
   * Nothing is selected, committed, rendered or saved here, and no wake asks this. What it cannot know is what the
   * wake brings itself: a sensor turn, another power reading than its last (which decides whether test mode
   * holds), a frame that lost its picture or never got the last answer (no validator, or an older one), a render
   * that is not there in time (the frame then keeps its picture and asks again).
   * test/frames/openpaper.test.js holds it against the real following wake of every row of its wake matrix.
   *
   * @param {string} name
   * @returns {{kind: "photo"|"card"|"comparison"|null, guid: string|null, taken?: string, sent?: true, key: string|null, job: string|null, standIn: string|null,
   *   geometry: string|null, chosen: boolean, change: boolean, why: "none"|"same"|"paused"|"stays"|"test"|"card"|"choice"|"first"|"step"|"gone"|"anew"}}
   *   kind null: there is no picture it may show, and it keeps what it has. guid null: a test card (or none). key: the
   *   render it is to get. job: the render that is made for it, as the render job is named (`renderStatus`'s id): the
   *   same but while a stand-in goes out for a render that failed three times. standIn: the render it gets first
   *   while `key`'s is not made yet, and `key` at the fetch after (a frame that names no picture, at its first
   *   fetch, with a research method); null where none can go out. geometry: the crop that render is in, as it is
   *   known now. chosen: it is the photo chosen in the page (the playlist's own `next`), also when that is the photo
   *   the frame has: then no change comes, but that wake takes the choice and the photo's time starts anew. change
   *   false: that wake is answered with 304 and the panel stays as it is. why, without a change: none (no picture to
   *   show), paused, stays (a sent photo that stays until it is removed), test (test mode holds it: a photo, or a
   *   card that waits), same (the picture it has is the one it gets); with one: card, choice, first (its first
   *   photo), step (its order goes on), gone (the photo of its pointer is no longer its to show, removed or hidden:
   *   the next one takes its place), anew (the photo of its pointer again: in another render, or after a card).
   */
  upcoming(name) {
    const c = this.client(name);
    // An answer that is still being written set the playback it carries, and that can roll back: until it is on
    // disk every view reads the playback before it (clients.beforeOffer; `handed` too), and so does this. What is
    // then said is the wake that is being answered.
    const before = /** @type {Record<string, any>|undefined} */ (this.deps.clients.beforeOffer.get(c));
    const committed = before ? Object.fromEntries(OFFERED.filter((key) => Object.hasOwn(before, key)).map((key) => [key, before[key]])) : {};
    const at = Math.max(this.deps.clock.now(), (before && Object.hasOwn(before, "nextFetchAt") ? before.nextFetchAt : c.nextFetchAt) ?? 0);
    // One thing changes of itself until that wake: test mode that is over by then ends as it comes in, before
    // anything is decided (clients.js refreshOpenPaperMode: a mode the frame fetched in leaves `resumeNormal` and a
    // new `normalSince`). So does test mode of a frame on batteries too weak for it: the wake goes by the reading it
    // brings, and this by the one the frame sent last (plugged in since, it would keep the mode).
    const mode = /** @type {import("./clients.js").ClientRecord["testMode"]} */ (before && Object.hasOwn(before, "testMode") ? before.testMode : c.testMode);
    const power = /** @type {{usb?: unknown, volts?: unknown}} */ (c.state ?? {});
    const weak = power.usb === false && typeof power.volts === "number" && power.volts * 1000 < OPENPAPER_TEST_MIN_MILLIVOLTS;
    const ended = mode && (at >= mode.until || weak) ? { testMode: null, ...(mode.served ? { normalSince: at, resumeNormal: true } : {}) } : {};
    return this.#as(c, { ...committed, ...ended }, () => this.#foretold(name, c, at));
  }

  /**
   * Ask something of a frame's record as it stands in another respect: with the playback that is committed, with
   * test mode ended. The wake's decision reads all of that off the record itself. So while `ask` runs, and only
   * then, the record carries `fields`; it is what it was when this returns, also when `ask` throws. `ask` waits
   * for nothing: no wake, no save and no answer can come in between, and nothing is marked for saving.
   *
   * @template T @param {import("./clients.js").ClientRecord} c @param {Record<string, unknown>} fields @param {() => T} ask @returns {T}
   */
  #as(c, fields, ask) {
    const record = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (c));
    const was = Object.keys(fields).map((key) => /** @type {const} */ ([key, Object.hasOwn(record, key), record[key]]));
    Object.assign(record, fields);
    try {
      return ask();
    } finally {
      for (const [key, own, value] of was) {
        if (own) record[key] = value;
        else delete record[key];
      }
    }
  }

  /**
   * `upcoming`, of the record as the wake at `at` finds it (#as).
   * @param {string} name @param {import("./clients.js").ClientRecord} c @param {number} at
   * @returns {ReturnType<OpenPaperFrames["upcoming"]>}
   */
  #foretold(name, c, at) {
    // As a wake starts: from the playback as it stands (current()).
    const base = { current: c.current, playlist: c.playlist, choiceId: c.choiceId, cardId: c.cardId,
      testCard: c.testCard, comparisonPhoto: c.comparisonPhoto, resumeNormal: c.resumeNormal };
    // (Old test-mode stores can use their photo pointer once, as deliver reads it.)
    const lastPicture = c.lastPicture ??
      (!c.testCard && c.current && c.current.settingsRev === c.rev ? { etag: c.current.etag, pictureRevision: 0 } : null);
    const validator = lastPicture?.etag;
    const decision = this.#decision(name, /** @type {any} */ ({ at, base }), "timer", validator, false, at);
    const { guid, card } = decision;
    if (!guid) return { kind: null, guid: null, key: null, job: null, standIn: null, geometry: null, chosen: false, change: false, why: "none" };
    // (The album in its order once, for both requests: each would sort it for itself.)
    const as = { numbering: this.numbering() };
    const wanted = this.request(name, guid, card, false, as);
    const failed = this.fallback(wanted);
    const fast = () => this.request(name, guid, card, true, as);
    const effective = failed ? fast() : wanted;
    const shape = this.geometryFor(name, guid, card);
    // A frame that names no picture (its first fetch) gets the method until now at once while the render of a
    // research method is not made yet, and that render at its next fetch (deliver's `upgrade`).
    const standIn = !validator && !failed && wanted.kind !== "comparison" && RESEARCH.includes(wanted.mixing) ? fast().key : null;
    // The validator of what it was handed makes that picture the validated one as the wake comes in (current()).
    const named = !validator ? null : validator === c.lastPicture?.etag ? c.lastPicture
      : validator === c.validatedPicture?.etag ? c.validatedPicture : null;
    const known = !!validator && c.modified?.[validator] !== undefined;
    const same = known && named?.key === effective.key && !!shape && shape === named.geometry && !named.upgrade;
    const testing = !!c.testMode;
    const held = known && !same && decision.held && testing && !c.resumeNormal && !c.lastPicture?.upgrade &&
      (card || lastPicture?.etag === c.current?.etag) && lastPicture?.pictureRevision === (c.pictureRevision ?? 0);
    const change = !same && !held;
    const { choice, current } = this.playback(name);
    // The playlist's own choice, whether or not it is another picture than the frame has: chosen again, the photo
    // it has brings no change, but that wake takes the choice and the photo's time starts anew.
    const chosen = !card && choice !== null && guid === choice;
    const moved = decision.playlist !== c.playlist;
    const why = card ? (change ? "card" : held ? "test" : "same")
      : !change ? (c.paused ? "paused" : this.stays(name, guid) ? "stays" : testing ? "test" : "same")
        : chosen ? "choice" : !c.current ? "first" : !moved ? "anew" : current === null ? "gone" : "step";
    const photo = wanted.kind === "card" ? undefined : this.photoFor(name, guid);
    return {
      kind: wanted.kind,
      guid: photo ? photo.guid : null,
      ...(photo ? (photo.frame === undefined ? { taken: photo.taken } : { sent: /** @type {const} */ (true) }) : {}),
      key: effective.key,
      job: wanted.key,
      standIn,
      geometry: shape ?? null,
      chosen,
      change,
      why,
    };
  }
  numbering() {
    return [...this.deps.album.photos()].sort(
      (a, b) => a.taken.localeCompare(b.taken) || a.guid.localeCompare(b.guid),
    );
  }
  /** While a button write is in flight, the page can still inspect or
   * release the committed comparison. Its key must keep the labels and
   * comparison kind even if the tentative playback has already left it.
   * @param {string} name */
  comparisonPhoto(name) {
    const c = this.client(name);
    return (this.deps.clients.beforeOffer.get(c) ?? c).comparisonPhoto;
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
    const photo = this.deps.album.photo(guid);
    // A sent photo has no place in the album, so it never has a number, and a date only where one was kept
    // (SENT_POLICY.caption), whatever is set for them: its key says so, and a change of what it does not show is no
    // change of its picture.
    const own = photo?.frame !== undefined;
    if (own) raw.number = "off";
    if (own && !photo.taken) raw.date = "off";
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
    if (!pixelCaption(raw, card, card && !!this.comparisonPhoto(name))) delete letters.caption_font;
    if (letters.caption_font === undefined) delete letters.caption_edge;
    const undated = own && (card || raw.date === "off");
    if (undated && !card) delete letters.caption_inset;
    return {
      ...settings,
      ...(c.settings.fit === "smart"
        ? {
            smart: smartInput(
              c,
              photo,
              orientation.buffer,
            ),
          }
        : {}),
      orientation: orientation.buffer,
      ...(card ? { orientation_label: orientation.label } : {}),
      ...(calibrated ? CALIBRATED : {}),
      number:
        raw.number === "x"
          ? `#${index}`
          : raw.number === "x/y"
            ? `${index}/${all.length}`
            : "",
      taken: undated ? "" : (photo?.taken ?? ""),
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
    /** @type {"photo"|"card"|"comparison"} */
    const kind = card
      ? this.comparisonPhoto(name)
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
  /** The logical key may outlive the face analysis behind the actual crop.
   * @param {string} name @param {string} guid @param {boolean} card */
  geometryFor(name, guid, card) {
    const client = this.client(name);
    if (card && !this.comparisonPhoto(name)) return geometryId({});
    const photo = this.deps.album.photo(guid);
    if (!photo) return;
    const smart = client.settings.fit === "smart"
      ? smartInput(client, photo, openPaperOrientation(client).buffer) : undefined;
    const known = this.deps.knownGeometry(photo, smart);
    return known && geometryId(known);
  }
  /** @param {string} guid */
  variants(guid) {
    const matches = new Map();
    for (const [name, client] of this.deps.clients.clients) {
      if (client.type !== "openpaper") continue;
      const { visible, current, card } = this.playback(name);
      if (!visible.has(guid) && current !== guid && card !== guid) continue;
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
    if (!this.photoFor(name, guid))
      throw new HttpError(404, "unknown_photo", "No such photo in the album");
    if (look !== null && (typeof look !== "string" || !LOOKS.includes(look)))
      throw new HttpError(400, "invalid_setting", "Unknown look");
    const previous = client.photoLooks?.[guid] ?? null;
    if (previous !== look) {
      client.photoLooks = { ...client.photoLooks };
      if (look === null) delete client.photoLooks[guid];
      else client.photoLooks[guid] = look;
      if (this.deps.clients.idleSent(name, guid)) return { guid, look };
      this.deps.clients.openPaperSettingsChanged(name, ["look"]);
      this.prewarm(name);
    }
    return { guid, look };
  }
  /** @param {string} name */
  renderStatus(name) {
    const c = this.client(name);
    const { current, choice, card } = this.playback(name);
    const due = this.nextAt(name);
    // Keep an active fallback visible until the next picture is due.
    const holding = current && this.fallback(this.request(name, current));
    const next =
      c.retryButton ||
      (!c.testMode &&
        !c.resumeNormal &&
        due !== null &&
        !c.lastPicture?.upgrade &&
        Math.max(this.deps.clock.now(), holding ? 0 : (c.nextFetchAt ?? 0)) >= due);
    const activeCard = !c.retryButton && card;
    const guid = activeCard || choice || (!next && current) || this.plan(name).items[0]?.guid;
    if (!guid) return null;
    const request = this.request(name, guid, !!activeCard);
    const status = this.jobs.status(request);
    return this.fallback(request) ? { ...status, fallback: true } : status;
  }

  /** @param {import("./render-jobs.js").Request} request */
  fallback({ key, kind, calibrated }) {
    return kind === "photo" && !calibrated &&
      this.jobs.methodFailures(key) >= FALLBACK_AFTER;
  }

  /** What the frame should show, decided before looking at render
   * availability and again after every await of the request. Inputs: the
   * playback the wake started from (`wake.base`), what the page asks now
   * (card, choice), the wake's reason, the validator and live eligibility.
   * A wake that already answered with a photo repeats that photo. Only a
   * photo that stopped being eligible, a card the page asked for since, or a
   * choice the wake did not start with selects anew, from the same base, so
   * no press and no due timer is taken twice.
   * @param {string} name @param {import('./clients.js').ClientRecord['wake']} wake
   * @param {unknown} reason @param {string|undefined} validator @param {boolean} head @param {number} now */
  #decision(name, wake, reason, validator, head, now) {
    const c = this.client(name);
    const state = wake?.base ?? c;
    const { visible, permitted, current, choice, card } = this.playback(name);
    const offered = wake?.offered;
    const timer = !head && reason === "timer";
    // A step owed by an earlier press is paid by a timer, never by motion.
    const button = !head && (reason === "button" || (timer && !!c.retryButton));
    // A press leaves only the card it found. Once this wake answered with a
    // photo, a card on the record was asked for after that answer.
    const leaves = button && !offered && state.testCard && state.cardId === c.cardId &&
      state.comparisonPhoto === c.comparisonPhoto;
    if (card && !leaves)
      return { guid: card, card: true, playlist: c.playlist, since: now,
        replay: false, button: false, held: true };

    const acknowledged = !!validator && (validator === state.current?.etag ||
      (offered?.guid === state.current?.guid && validator === offered?.etag));
    const due = state.current ? this.nextAt(name, state.current.since, state.current.guid) : null;
    // An orphan unconditional leg can have repeated the base photo. Only
    // the later validator can promote that hold to an acknowledged due step.
    const timerStep = timer && acknowledged && !state.resumeNormal && this.#timerDue(c, due, now);
    const promote = timerStep && !button && !state.playlist.next &&
      offered?.guid === state.current?.guid && c.wake?.real?.validator === null;
    // A filtered choice the wake started with is older than its answer.
    const chosenSince = choice !== null && (choice !== state.playlist.next || state.choiceId !== c.choiceId);
    if (offered && !promote && !chosenSince && offered.guid === c.current?.guid && permitted.has(offered.guid))
      return { guid: offered.guid, card: false, playlist: c.playlist, since: offered.since,
        replay: true, button: false, held: false };

    const testHold = timer && c.testMode && c.current && permitted.has(c.current.guid) &&
      c.lastPicture?.pictureRevision === (c.pictureRevision ?? 0);
    const keep = testHold ? c.current?.guid : current;
    const move = !keep || button || timerStep || (!head && choice !== null);
    const plan = move ? this.plan(name, choice, state, visible) : null;
    const guid = plan ? plan.items[0]?.guid : keep;
    // An ineligible explicit choice is still pending. Navigation, a card
    // or a new match must not silently consume it.
    const playlist = plan ? { ...plan.state, next: choice ? null : c.playlist.next } : c.playlist;
    const overdue = timer && !acknowledged && due !== null && now >= due;
    const since = move || overdue ? now : (state.current?.since ?? now);
    return { guid, card: false, playlist, since, replay: false, button,
      held: !move && !c.testCard };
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
   * request deadline. Before a body it has less: a slower save calculates
   * the alarm again. The body can take as long as the retry window allows
   * for. Guard both ends of the possible wake window, from immediate sleep
   * to the full write, download and draw allowance (< 1 min).
   * @param {string} name @param {number} seconds @param {number} [transfer] */
  deviceSleep(name, seconds, transfer = 0) {
    const c = this.client(name);
    const now = this.deps.clock.now();
    if (c.testMode && c.testMode.until > now) return OPENPAPER_TEST_SLEEP_SECONDS;
    const night = /** @type {{start:string,end:string}|null} */ (c.settings.night);
    if (!night) return seconds;
    const zone = this.deps.zone;
    const allowance = transfer ? transfer + SLOW_BODY_MS - BODY_TRANSFER_MS + SAVE_MS : RENDER_BUDGET_MS;
    // Night boundaries and zone transitions are on whole minutes. The
    // allowance is shorter than one minute, so these checks cover the span.
    const dark = (/** @type {number} */ at) => {
      const local = localParts(at, zone);
      return inNight(local.hour * 60 + local.minute, night);
    };
    const safe = (/** @type {number} */ delay) => {
      const at = now + delay * 1000;
      return delay >= 60 && delay <= 86400 && !dark(at) && !dark(at + allowance);
    };
    if (safe(seconds)) return seconds;
    const until = (/** @type {number} */ at) => Math.ceil((at - now) / 1000);
    const at = now + seconds * 1000;
    for (const from of [dark(at) ? at : at + allowance, now + 60_000]) {
      const morning = until(nextLocalTime(from, night.end, zone, 0));
      if (safe(morning)) return morning;
    }
    // A spring gap can swallow the entire daylight window. An autumn
    // overlap can put morning beyond the 24 h firmware limit. Search actual
    // minutes, latest first, so even a short remaining window is usable.
    const limit = now + 86_400_000;
    for (let minute = Math.floor(limit / 60_000) * 60_000; minute > now + 60_000; minute -= 60_000) {
      const delay = until(minute);
      if (safe(delay)) return delay;
    }
    if (safe(60)) return 60;
    this.deps.logger.warn(
      `[Frames] ${name}: no safe daylight alarm within 24 h for night ${night.start}–${night.end} in ${zone}`,
    );
    return 86400;
  }

  /** @param {string} name @param {string} guid @param {boolean} [card] @param {boolean} [background] @param {boolean} [calibrated] @param {As} [as] */
  async rendered(name, guid, card = false, background = false, calibrated = false, as = {}) {
    const wanted = this.request(name, guid, card, false, as);
    calibrated ||= this.fallback(wanted);
    const request = calibrated ? this.request(name, guid, card, true, as) : wanted;
    const failure = this.jobs.failures.get(request.key);
    if (failure && !this.jobs.active(request.key) &&
        this.deps.clock.now() - failure.last < 1000 * this.retrySeconds(name, failure.count - 1))
      throw Object.assign(new HttpError(503, "render_pending", "Render retry deferred"),
        { unread: this.jobs.lastUnread(request.key) });
    const source = this.fingerprint(guid);
    const photo = this.deps.album.photo(guid);
    const options = this.options(name, guid, card, calibrated, as);
    const work = this.jobs.run(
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
      },
      photo ? (control) => this.deps.geometry(photo, options.smart, control) : undefined,
    );
    try {
      return await work;
    } catch (error) {
      // Look-ahead can find out long before a wake asks: a sync between
      // them has the file repaired by then.
      if (/** @type {{code?:string}} */ (error)?.code === PHOTO_READ_FAILED) this.deps.album.recheck?.(guid);
      throw error;
    }
  }
  /** The render a leg of a wake waits for. Only here does a photo that does
   * not decode count, or one whose file cannot be read (PIXD-178): on the
   * wake that asked, not on whoever started the job. Rendering ahead, a
   * preview or a sample never counts. A decode count is on disk before the
   * leg answers; a leg that stopped waiting leaves it to the job's end. A
   * retry held back since the file could not be read is one more such answer:
   * look-ahead after each album sync could hold back every wake's own try.
   * @param {number|undefined} wake its first arrival; none for a HEAD
   * @param {string} name @param {string} guid @param {boolean} card @param {boolean} background @param {boolean} calibrated */
  async #fetched(wake, name, guid, card, background, calibrated) {
    const owner = this.client(name);
    const source = this.fingerprint(guid);
    try {
      const bmp = await this.rendered(name, guid, card, background, calibrated, { reason: "fetch" });
      this.unread.get(owner)?.delete(guid);
      return bmp;
    } catch (error) {
      const { code, unread } = /** @type {{code?:string, unread?:boolean}} */ (error ?? {});
      if (wake !== undefined && this.deps.clients.clients.get(name) === owner && this.fingerprint(guid) === source) {
        if (code === PHOTO_DECODE_FAILED) await this.decodeFailed(name, guid, source, wake);
        else if (code === PHOTO_READ_FAILED || unread) this.#unreadable(name, guid, source, wake);
      }
      throw error;
    }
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
    const { visible, current: held, card, choice } = this.playback(name);
    const changed = (c.current || card) && (c.pictureRevision ?? 0) > (c.lastPicture?.pictureRevision ?? 0);
    if (card && !c.retryButton) {
      if (deferResearch && !changed && (c.comparisonPhoto || RESEARCH.includes(String(c.settings.dither))) && this.#deferResearch()) return;
      this.jobs.retain(name, new Set([this.request(name, card, true).key]));
      void this.rendered(name, card, true, !interactiveCard).catch(() => {});
      return;
    }
    if (!this.deps.album.status().set && !held && !choice) return;
    const initial = this.plan(name, null, c, visible);
    const current = held ?? initial.items[0]?.guid;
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
    const next = choice ?? nextPlan.items[0]?.guid;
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
    const advance = c.retryButton || choice ||
      (changed && deferResearch && this.#timerDue(c, this.nextAt(name), Math.min(expectedAt, this.warmAfter)));
    const priority = changed ? (advance ? next : current) : null;
    for (const guid of wanted) {
      if (!guid) continue;
      if (deferResearch && guid !== priority && RESEARCH.includes(String(this.options(name, guid).dither)) && this.#deferResearch()) continue;
      void this.rendered(name, guid, false, true, false, { reason: guid === current ? "current" : "next" }).catch(() => {});
    }
  }
  /** @param {string} name @param {string|null} [guid] @param {string|null} [hangs] see FramesService.preview */
  async preview(name, guid = null, hangs = null) {
    await this.refreshAspects(name);
    // From here to the render's own options nothing waits: they are for the way read here.
    if (hangs !== null && hangs !== String(openPaperOrientation(this.client(name)).buffer))
      throw new HttpError(409, "turned", "The frame hangs another way now");
    if (guid && this.deps.album.photo(guid) && !this.photoFor(name, guid))
      throw new HttpError(404, "unknown_photo", "No such photo for this frame");
    const card = !guid && this.playback(name).card;
    const wanted = guid || card || this.previewPhoto(name);
    if (!wanted)
      throw new HttpError(404, "no_images", "No photos for this frame");
    if (!this.deps.render.spectraPreview)
      throw new Error("Spectra preview unavailable");
    const sent = this.deps.album.photo(wanted)?.frame !== undefined;
    try {
      const bmp = await this.rendered(
        name,
        wanted,
        !!card,
        false,
        false,
        { reason: "preview" },
      );
      const png = await this.deps.render.spectraPreview(bmp);
      // Removed meanwhile: nobody gets to see it any more.
      if (sent && !this.photoFor(name, wanted))
        throw new HttpError(404, "unknown_photo", "This photo was removed");
      return png;
    } catch (error) {
      // The page asks again: a full renderer, or a comparison taken back
      // while its preview waited, is no server error.
      if (/** @type {{code?: string}} */ (error)?.code === POOL_UNAVAILABLE)
        throw new HttpError(503, "render_pending", "The renderer is busy; try again shortly");
      throw error;
    }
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
            // The device's own facts say which wake a request belongs to:
            // the signature, the probe window, and for retries of the real
            // GET the same validator within the retry window. What the page
            // or a restart changed meanwhile selects the answer (#decision),
            // it never makes a retry a new wake.
            const sameWake =
              pending &&
              pending.signature === signature &&
              ((arrivedAt >= pending.at &&
                arrivedAt - pending.at <= WAKE_WINDOW_MS) ||
                (pending.real &&
                  Number.isFinite(pending.real.at) &&
                  pending.real.validator === validator &&
                  arrivedAt >= pending.real.at &&
                  arrivedAt - (pending.real.preparedAt ?? pending.real.at) <=
                    (pending.real.body ? REAL_RETRY_WINDOW_MS : BODYLESS_RETRY_WINDOW_MS)));
            // The one device fact that separates two wakes inside a window:
            // a press that names this wake's own offer has drawn it.
            const newButton =
              sameWake &&
              headers["x-openpaper-wakeup"] === "button" &&
              pending.offered &&
              validator === pending.offered.etag &&
              pending.offered.etag !== pending.base.current?.etag;
            if (!sameWake || newButton) {
              probe = !validator;
              wake = {
                at: arrivedAt,
                signature,
                base: structuredClone({
                  current: c.current,
                  playlist: c.playlist,
                  choiceId: c.choiceId,
                  cardId: c.cardId,
                  testCard: c.testCard,
                  comparisonPhoto: c.comparisonPhoto,
                  resumeNormal: c.resumeNormal,
                }),
              };
            } else wake = pending;
            c.wake = wake;
            // A real validator attests to an earlier answer independently
            // of what can be selected or rendered for this request. Persist
            // that fact with pairing, before waiting for a replacement.
            const before = { ...c };
            if (validator && headers["x-openpaper-display"] !== "epd7") {
              this.deps.clients.beforeOffer.set(c, before);
              if (validator === c.lastPicture?.etag) c.validatedPicture = {
                ...c.lastPicture,
                validatedAt: c.validatedPicture?.etag === validator ? c.validatedPicture.validatedAt ?? arrivedAt : arrivedAt,
              };
              c.pictureActions = before.pictureActions?.map(action =>
                !action.cancelled && action.deliveredAt === null && action.etag === validator
                  ? { ...action, deliveredAt: arrivedAt } : action);
            }
            try {
              await this.deps.clients.save();
            } catch (error) {
              c.wake = pending;
              c.validatedPicture = before.validatedPicture;
              if (this.deps.clients.beforeOffer.has(c)) c.pictureActions = before.pictureActions;
              throw error;
            } finally {
              this.deps.clients.beforeOffer.delete(c);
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
  /** Save the answer and its alarm together. A page edit may land while
   * the file is being replaced. Recompute from the current schedule and
   * persist any correction before sending either a deferred or a ready BMP.
   * The original 8 s deadline covers corrections too. A slow write that
   * uses up its 3 s of the retry window (3 + 17 + 15 + 3) needs a fresh
   * preparation time, including across restart.
   * @param {string} name @param {boolean} real @param {number} transfer
   * @param {()=>number} seconds @param {()=>void} rollback */
  async #saveAnswer(name, real, transfer, seconds, rollback) {
    const c = this.client(name);
    const now = this.deps.clock.now;
    const deadline = (real && c.wake?.real ? c.wake.real.at : now()) + RENDER_BUDGET_MS;
    const schedule = () => JSON.stringify([c.settings.night, c.settings.interval_min,
      this.stays(name), !!c.testMode && c.testMode.until > now()]);
    for (;;) {
      const settings = schedule();
      const sleep = this.deviceSleep(name, seconds(), transfer);
      const prepared = now();
      const leg = real && c.wake?.real;
      if (real) {
        c.nextFetchAt = prepared + sleep * 1000 + transfer;
        if (leg && prepared > leg.at) leg.preparedAt = prepared;
        // Only a body can stall. A leg answered anew replaces what it noted.
        if (leg && transfer) leg.body = true;
        else if (leg) delete leg.body;
      }
      try {
        await this.deps.clients.save();
      } catch (error) {
        // Roll back in this continuation, before a queued page save
        // serializes the record. An extra promise hop would be too late.
        rollback();
        // A previous pass may already be on disk. A stop flushes this
        // correction even if the earlier coalesced save has run.
        this.deps.clients.saveSoon();
        throw error;
      }
      if (now() >= deadline) return sleep;
      if (settings === schedule() && (!leg || now() - prepared < SAVE_MS)) return sleep;
    }
  }
  /** Answer without changing the offered picture, its actions or the
   * playlist: the frame keeps what it has (304 with its own validator),
   * gets the last eligible BMP again (`repeat`), or, with no validator and
   * nothing to repeat, the waiting picture. Only a real outstanding button
   * can leave a step for the next timer.
   * `leg.settled`: nothing is outstanding (no eligible photo, or a probe of
   * a picture that stands), so the frame sleeps by its schedule. Otherwise
   * work is outstanding and it asks again with the render backoff. Pause
   * has no say in either.
   * @param {string} name @param {import('./clients.js').ClientRecord['wake']} wake
   * @param {{head:boolean, probe:boolean, button:boolean, validator?:string, failures:number, settled:boolean}} leg
   * @param {{bmp:Buffer, guid:string, kind:string, etag:string}|null} [repeat]
   * @returns {Promise<{bmp:Buffer, etag:string, modified:string, sleep:number, pending:boolean, repeat:boolean}>} */
  async #defer(name, wake, leg, repeat = null) {
    const c = this.client(name);
    const { validator, button, head, probe, failures, settled } = leg;
    const real = !head && !probe;
    const waiting = !head && !validator && !repeat ? waitingPicture(c) : null;
    const transfer = waiting ? TRANSFER_DRAW_MS
      : repeat ? (validator === repeat.etag ? BODY_TRANSFER_MS : TRANSFER_DRAW_MS) : 0;
    const seconds = () => settled
      ? this.sleepSeconds(name, this.deps.clock.now())
      : this.retrySeconds(name, failures);
    let sleep;
    if (real) {
      const before = { ...c };
      this.deps.clients.beforeOffer.set(c, before);
      if (button) c.retryButton = true;
      if (wake) c.wake = wake;
      const rollback = () => {
        c.retryButton = before.retryButton;
        c.nextFetchAt = before.nextFetchAt;
        c.wake = before.wake;
      };
      try {
        sleep = await this.#saveAnswer(name, real, transfer, seconds, rollback);
      } finally {
        this.deps.clients.beforeOffer.delete(c);
      }
      if (repeat && repeat.kind !== "card" && !this.eligible(name, repeat.guid))
        return this.#defer(name, wake, leg);
    } else sleep = this.deviceSleep(name, seconds(), transfer);
    const known = validator && (c.modified?.[validator] !== undefined || WAITING_TAGS.includes(validator));
    const etag = repeat?.etag ?? (waiting ? WAITING_TAGS[openPaperOrientation(c).buffer / 90]
      : known ? validator : WARMING_TAG);
    const second = c.modified?.[etag] ?? (WAITING_TAGS.indexOf(etag) + 1);
    return {
      pending: !repeat && !waiting,
      repeat: !!repeat,
      bmp: repeat?.bmp ?? waiting ?? Buffer.alloc(0),
      etag,
      modified: new Date(second * 1000).toUTCString(),
      sleep,
    };
  }
  /** @param {string} name @param {import('node:http').IncomingHttpHeaders} headers @param {boolean} head @param {{active: boolean,arrivedAt:number,changes?:number}} request @param {boolean} probe @param {import('./clients.js').ClientRecord['wake']} wake @returns {Promise<{bmp: Buffer, etag: string, modified: string, sleep: number,pending?:boolean,repeat?:boolean}>} */
  async deliver(name, headers, head, request, probe, wake) {
    const c = this.client(name);
    const tokenHash = c.tokenSha256;
    const checkOwner = () => {
      if (!request.active || this.stopped || this.deps.clients.clients.get(name) !== c || c.tokenSha256 !== tokenHash)
        throw new HttpError(503, "render_pending", "Frame changed while rendering; retry shortly");
    };
    const state = wake?.base ?? c;
    const telemetry = openPaperTelemetry(headers);
    if (!head) this.deps.clients.seenOpenPaper(name, telemetry);
    if (!head && !probe && wake) this.deps.clients.power.woke(name, wakePoint(wake.at, telemetry, headers["if-none-match"]));
    this.deps.clients.refreshOpenPaperMode(name, head ? {} : telemetry);
    if (telemetry.display === "epd7") {
      if (!head) await this.deps.clients.save();
      throw new HttpError(
        409,
        "wrong_display",
        "OpenPaper L needs display epd13",
      );
    }
    await this.refreshAspects(name);
    checkOwner();
    const now = this.deps.clock.now();
    const validator = headers["if-none-match"];
    const decide = () => this.#decision(name, wake, telemetry.wakeup, validator, head, now);
    let decision = decide();
    const { guid, card, replay } = decision;
    const leg = () => ({ head, probe, validator, failures: 0, settled: false,
      button: decision.button && telemetry.wakeup === "button" });
    if (!guid) {
      // No eligible replacement. Never send excluded bytes or destroy a
      // retained picture, and never ask again in a minute for what no render
      // will bring. First delivery without an album is still an error.
      if (!head && (c.lastPicture || c.current || validator))
        return this.#defer(name, wake, { ...leg(), settled: true });
      throw new HttpError(404, "no_images", "No photos for this frame");
    }
    const comparisonPhoto = c.comparisonPhoto;
    const wanted = this.request(name, guid, card);
    // Old test-mode stores can use their photo pointer once.
    const lastPicture = c.lastPicture ??
      (!c.testCard && c.current && c.current.settingsRev === c.rev
        ? { etag: c.current.etag, pictureRevision: 0 } : null);
    const key = c.lastPicture?.key;
    const prior = key ? this.cache.entries.get(key) : undefined;
    const timer = !head && telemetry.wakeup === "timer";
    const geometry = () => this.geometryFor(name, guid, card);
    const shape = geometry();
    const fallback = this.fallback(wanted);
    const fast = this.request(name, guid, card, true);
    const effective = fallback ? fast : wanted;
    // A move can wrap to the very same picture. Check the intended result
    // before picking an emergency variant. An old store without geometry
    // goes through the byte check once. Test timers also intentionally hold
    // across sensor and source updates until a page action (PIXD-185).
    const named = validator === c.validatedPicture?.etag ? c.validatedPicture : null;
    const identical = named?.key === effective.key && shape && shape === named.geometry;
    const heldInTest = timer && decision.held && c.testMode && !state.resumeNormal && !c.resumeNormal &&
      (card || lastPicture?.etag === c.current?.etag) && lastPicture?.pictureRevision === (c.pictureRevision ?? 0);
    const confirmed = !head && !probe && validator && c.modified?.[validator] !== undefined
      ? identical && !named.upgrade ? named
        : heldInTest && !c.lastPicture?.upgrade && validator === lastPicture?.etag ? lastPicture : null
      : null;
    // A lost probe makes an unconditional real GET indistinguishable from
    // a discarded leg. Serve the current cached pixels first. An older
    // repeat or the waiting picture always leaves a short retry.
    const speculative = probe && !!lastPicture && decision.held;
    const cacheOnly = probe && !!lastPicture && (key === effective.key ||
      (decision.held && (this.stays(name) || lastPicture.pictureRevision === (c.pictureRevision ?? 0))));
    const repeatSource = prior &&
      (prior.kind === "card" || this.eligible(name, prior.guid)) &&
      (!validator || WAITING_TAGS.includes(validator) || replay ||
        (validator === lastPicture?.etag && telemetry.wakeup === "button"))
      ? prior : null;
    const ready = (/** @type {string} */ id, expected = shape) =>
      !!expected && this.cache.entries.get(id)?.geometry === expected;
    const empty = !validator || WAITING_TAGS.includes(validator);
    const recovering = empty && !replay && (!probe || cacheOnly);
    // A legacy validator may name the desired full-quality picture without
    // proving its geometry. Verify those bytes before risking a downgrade.
    const upgrade = !fallback && !head && !confirmed && named?.key !== wanted.key && wanted.kind !== "comparison" &&
      (empty || telemetry.wakeup === "button") && (!repeatSource || (recovering && ready(fast.key))) &&
      RESEARCH.includes(wanted.mixing) && !ready(wanted.key);
    const calibrated = fallback || upgrade;
    const variant = calibrated ? fast : wanted;
    const permitted = () => wanted.kind === "card" || this.eligible(name, guid);
    // After every await: is this still the answer? Then go on with the
    // decision as it stands now (its playlist, its time, its button). A page
    // request, a hide or a sync that selects something else starts over.
    const stillSelected = () => {
      checkOwner();
      const again = decide();
      if (again.guid !== guid || again.card !== card || again.replay !== replay ||
          this.request(name, guid, card).key !== wanted.key)
        return false;
      decision = again;
      return true;
    };
    const reselect = () => {
      // Re-read live eligibility on the original budget. Bound repeated
      // invalidations even on an album that changes on every read.
      request.changes = (request.changes ?? 0) + 1;
      if (request.changes <= 3 && this.deps.clock.now() < request.arrivedAt + RENDER_BUDGET_MS)
        return this.deliver(name, headers, head, request, probe, wake);
      // Out of time. A page request may have superseded the button while
      // the old job used up the allowance: only a step still owed is kept.
      decision = decide();
      return this.#defer(name, wake, { ...leg(), settled: !decision.guid });
    };
    let bmp;
    const wait = new AbortController();
    try {
      const slow = researchRender(variant) && !ready(variant.key);
      const remaining = request.arrivedAt + FAST_GRACE_MS - this.deps.clock.now();
      const grace = Math.max(0, Math.min(remaining, slow || speculative ? SLOW_GRACE_MS : FAST_GRACE_MS));
      if (confirmed) bmp = Buffer.alloc(0);
      // Re-selection shares the original deadline. Once only the short
      // grace remains, take ready bytes but don't launch a second slow job.
      else if (cacheOnly || (request.changes && remaining <= SLOW_GRACE_MS))
        bmp = ready(variant.key) ? await this.cache.get(variant.key, shape) : null;
      else bmp = await Promise.race([
        // Auto may change orientation between legs. Let the real GET
        // promote this job or preempt the probe's speculative variant.
        this.#fetched(wake?.at, name, guid, card, probe && slow, calibrated),
        this.deps.clock.sleep(grace, wait.signal).then(() => null),
      ]);
    } catch (error) {
      if (!stillSelected()) return reselect();
      // A photo's faults have their own counters. On the third wake
      // stillSelected above already excluded it and selected again. The
      // failure record may be gone, or never made, when the cache was cleared
      // under the job.
      const fault = PHOTO_FAULTS.includes(String(/** @type {{code?:string}} */ (error)?.code));
      if (!fault && !this.jobs.failures.has(variant.key) && !noRoom(error)) throw error;
      bmp = null;
    } finally {
      wait.abort();
    }
    if (!stillSelected()) return reselect();
    const renderedShape = this.cache.entries.get(variant.key)?.geometry;
    if (bmp && !confirmed && renderedShape && renderedShape !== geometry()) return reselect();
    if (!bmp) {
      // A third failure inside the grace still leaves time for JJN.
      if (!calibrated && this.fallback(wanted))
        return this.deliver(name, headers, head, request, probe, wake);
      const job = this.jobs.pending.get(variant.key);
      if (job) job.late = true;
      const failures = this.jobs.failures.get(variant.key)?.count ?? 0;
      /** @param {Buffer} [repeat] */
      const pending = async (repeat) => {
        const answer = await this.#defer(name, wake, { ...leg(), failures },
          repeat && repeatSource && lastPicture ? {
            guid: repeatSource.guid, kind: repeatSource.kind, bmp: repeat, etag: lastPicture.etag,
          } : null);
        if (head || probe || !request.active) return answer;
        // A render can finish during the last write. Recheck before
        // leaving a frame on a 304, repeat or placeholder through night.
        checkOwner();
        const latest = geometry();
        return latest && (ready(effective.key, latest) || (upgrade && ready(fast.key, latest))) ? reselect() : answer;
      };
      if (!repeatSource || !lastPicture) return pending();
      // A cache entry can disappear during the read. Reselect without it
      // so the device can still get a fast calibrated render.
      const repeat = await this.cache.get(repeatSource.key, repeatSource.geometry);
      if (!stillSelected() || !repeat || (repeatSource.kind !== "card" &&
          !this.eligible(name, repeatSource.guid)))
        return reselect();
      // Another render may now occupy the same logical key (e.g. a
      // refreshed face box). Never attach the old ETag to different bytes.
      if (tagOf(repeat, `${repeatSource.kind}/${repeatSource.key}/${c.etagRev ?? c.rev}`) !== lastPicture.etag)
        return pending();
      return pending(repeat);
    }
    this.deps.clients.refreshOpenPaperMode(name);
    const resuming = state.resumeNormal || c.resumeNormal;
    const button = decision.button;
    const etag = confirmed?.etag ?? tagOf(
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
      validatedPicture: c.validatedPicture,
      testMode: c.testMode,
    };
    // Firmware also compares Last-Modified with its stored validator (even
    // empty == empty). Keep the date for referenced and recent tags.
    // Resolve same-second changes backwards so
    // dates are unique, valid HTTP dates and never ahead of the server clock.
    const modified = { ...c.modified };
    let second = modified[etag];
    if (second === undefined) {
      const used = new Set(Object.values(modified));
      second = Math.floor(now / 1000);
      while (used.has(second)) second--;
    }
    // Refresh recency even for a repeated HEAD or probe. Prune before
    // replacing playback so a failed body can still name the prior offer.
    delete modified[etag];
    modified[etag] = second;
    c.modified = modified;
    pruneModified(c);
    const commitPhoto = !card && (!confirmed || !decision.held || resuming || etag !== c.current?.etag);
    if (!head && !probe && commitPhoto) {
      if (button) c.retryButton = false;
      c.testCard = false;
      c.comparisonPhoto = null;
      const photo = this.deps.album.photo(guid);
      const place = this.#place(state);
      this.deps.clients.deliveredOpenPaper(
        name,
        {
          guid,
          since: !replay && (resuming || (!this.stays(name, guid) && c.lastPicture?.upgrade && !upgrade))
            ? this.deps.clock.now() : decision.since,
          etag,
          renderKey: variant.key,
          settingsRev: c.rev,
          // The day of a sent photo is in its record alone (sent-photos.js).
          ...(photo?.frame === undefined ? { taken: photo?.taken }
            : { place: place && { guid: place.guid, taken: place.taken } }),
        },
        decision.playlist,
      );
    }
    if (!head && !probe) {
      if (c.testMode) c.testMode = { ...c.testMode, served: true };
      if (confirmed && c.lastPicture) {
        // The effective variant is unchanged. Test mode must remember the
        // acknowledged revision across a later sensor turn or Resume.
        c.lastPicture = { ...(named ?? c.lastPicture), pictureRevision: c.pictureRevision ?? 0 };
      } else if (!confirmed) c.lastPicture = {
        etag,
        pictureRevision: c.pictureRevision ?? 0,
        hiddenRev: this.deps.clients.hidden.rev,
        key: variant.key,
        geometry: renderedShape,
        ...(upgrade ? { upgrade: true } : {}),
      };
      // Only a real GET's validator proves the previous offered change was
      // fetched. A body-dropping probe, HEAD or failed download proves nothing.
      // Until one does, a change this answer carries is sent (PIXD-191), at
      // the time of this answer: the newest when it went out more than once.
      // A change confirmed here keeps the time it went out before, none when
      // the frame already held the picture (the first 304).
      c.pictureActions = (c.pictureActions ?? []).map((action) => {
        if (action.cancelled || action.deliveredAt !== null) return action;
        // A filtered or card-covered choice keeps waiting. A superseded
        // offer that went unacknowledged cannot transfer to another photo.
        const target = action.target;
        if (!target && action.etag !== null && action.etag !== etag)
          return { ...action, cancelled: true }; // old store, only its original ETag is known
        if (target && (target.kind !== variant.kind || (target.guid !== null && target.guid !== guid))) {
          if (target.kind === "photo" && target.guid && c.playlist.next === target.guid)
            return action;
          return { ...action, cancelled: true };
        }
        const deliveredAt = etag === validator ? now : null;
        return {
          ...action,
          // Settings and "Photo again" apply to the effective picture.
          // Once sent, they can be retried only with that content.
          target: { kind: variant.kind, guid },
          deliveredAt,
          etag,
          sentAt: deliveredAt === null ? now : (action.sentAt ?? null),
        };
      });
      if (resuming && c.resumeNormal) {
        c.resumeNormal = false;
        c.normalSince = replay || card ? now : (c.current?.since ?? now);
      }
    }
    // A calibrated first picture leaves its upgrade outstanding, and a
    // motion or reset wake cannot pay a step a press is owed: ask again
    // soon, paused or not. Everything else sleeps by the schedule.
    const owed = c.retryButton && !button;
    // A probe commits nothing: what it would move to is not the pointer yet.
    const ahead = () => probe && (!decision.held || resuming) && !card;
    const interval = () => upgrade || owed ? this.retrySeconds(name, 0)
      : ahead() ? this.sleepSeconds(name, decision.since, guid) : this.sleepSeconds(name);
    const transfer = etag === validator ? 0 : TRANSFER_DRAW_MS;
    let sleep;
    if (!head && !probe && wake)
      c.wake = {
        ...wake,
        ...(commitPhoto && c.current ? { offered: c.current } : {}),
      };
    const savedMode = {
      testMode: c.testMode,
      resumeNormal: c.resumeNormal,
      normalSince: c.normalSince,
    };
    const rollback = () => {
      // Only a real GET owns playback. A failed HEAD or probe owns
      // just its provisional Last-Modified mapping.
      if (head || probe) {
        c.modified = old.modified;
        return;
      }
      const { testMode, resumeNormal, normalSince, ...playback } = old;
      Object.assign(c, playback);
      // Page actions can end or extend the mode while this save is pending.
      if (c.testMode === savedMode.testMode) c.testMode = testMode;
      if (c.resumeNormal === savedMode.resumeNormal)
        c.resumeNormal = resumeNormal;
      if (c.normalSince === savedMode.normalSince) c.normalSince = normalSince;
    };
    if (!head && !probe) this.deps.clients.beforeOffer.set(c, old);
    try {
      sleep = await this.#saveAnswer(name, !head && !probe, transfer, interval, rollback);
    } finally {
      this.deps.clients.beforeOffer.delete(c);
    }
    // Saving is another await. A hide or a new focus behind the same
    // logical key invalidates the answer and its prospective stamps.
    if (request.active) {
      checkOwner();
      const checkedShape = confirmed ? shape : renderedShape;
      if (!permitted() || (!heldInTest && checkedShape && checkedShape !== geometry() &&
          this.request(name, guid, card).key === wanted.key)) {
        rollback();
        await this.deps.clients.save();
        checkOwner();
        return reselect();
      }
    }
    // The 8 s cover this write too: when it outlasted them, the frame was
    // told 503 and no picture went out with this answer. So nothing was
    // sent: every change it stamped gets back the etag and time it had
    // before (none, or those of an earlier answer, which a validator can
    // still name), and that is written down. `deliveredAt` stays as set
    // above: a validator that named an earlier answer is the frame's word,
    // whatever became of this answer. Edits made during the write also
    // reached the rollback copy, without the provisional stamps.
    if (!request.active && !head && !probe) {
      // Keep the committed playback decision (current and wake) for
      // retries. A comparison that missed the deadline was never offered.
      if (card && comparisonPhoto) c.lastPicture = old.lastPicture;
      const before = new Map(
        (old.pictureActions ?? []).map((action) => [action.id, action]),
      );
      c.pictureActions = (c.pictureActions ?? []).map((action) => {
        const prior = before.get(action.id);
        return prior && prior.deliveredAt === null && action.deliveredAt === null
          ? prior
          : action;
      });
      await this.deps.clients.save();
    }
    if (!confirmed && !cacheOnly) this.prewarm(name);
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
