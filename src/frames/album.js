/**
 * Album mirror: the photos of one public iCloud shared album, kept as a
 * folder for the photo frames.
 *
 * Sources resolve a link and return a complete listing with temporary links.
 *   - limits: every call is tried 3 times, 2 s and then 6 s apart: API calls
 *     on network errors, timeouts, HTTP 5xx and an unreadable 2xx answer;
 *     downloads on failure. Signed 401/403/410 restart the listing once
 *     with fresh credentials. An API call gets timeoutMs (40 s), a
 *     download 3 x timeoutMs (120 s). Only one sync runs at a time.
 *   - incremental: a photo is kept as photos/<guid>.<jpg|png> and never
 *     downloaded again while that file is there; only missing photos are
 *     asked for. One exception: a file that exists but cannot be read
 *     (`recheck`, PIXD-178) is fetched again, and replaced once the new
 *     bytes decode. When that does not help, the next try waits longer each
 *     time, a day at most. Leftover *.part files are removed after every sync.
 *   - file type: keep only JPEG or PNG. Try smaller candidates when the
 *     bytes are unsupported. Sources may also require a Sharp decode.
 *     A missing link or a failed download is not a reason to take a smaller
 *     derivative: that photo fails this sync and is tried again in the next.
 *
 * DELETION GUARD. Only files named <guid>.jpg or
 * <guid>.png in photos/ are ever deleted, and only after a listing that
 * returned at least one usable photo. A failed listing, an error answer, an
 * answer without a photo list (reported as an error) or an album that lists
 * no photos never empties the mirror; the photos already there stay, and the
 * index keeps listing them. One exception: files that belong to another
 * album (index.json names a different album, e.g. after source.json was
 * edited by hand) are not this album's and are replaced by its first sync.
 *
 * Every link change leaves the published index visible until its replacement
 * is ready. Only explicit clearing wipes it. A generation fences abandoned syncs.
 *
 * STORAGE under deps.dir: source.json {url, source?, previous?} (0600), index.json (the
 * photo list, paths relative to dir, plus a hash that identifies the album)
 * and photos/<guid>.<jpg|png>. Every write is a temporary file in the same
 * folder, renamed into place.
 *
 * THE LINK. A public album link: whoever has it sees the album. status()
 * hands it to the page (LAN; Markus 2026-12-02: a public link, the page shows
 * it). It is still never logged and never part of an error; messages say
 * "album", and anything taken from an exception is scrubbed of the token.
 *
 * TIME. Timers come from the injected clock (core/clock.js); its every() never
 * keeps the process alive. stop() cancels them; a sync that is running then
 * finishes and schedules nothing.
 *
 * Owner: frames worker.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { ExpiredAccess, isObject, SyncError } from "./album-source.js";
import { sharedstreams } from "./sharedstreams.js";
import { photosSharedAlbum } from "./photos-shared-album.js";
import { unreadable } from "./photo-layout.js";
export { parseAlbumToken, partitionHost } from "./sharedstreams.js";
import { systemClock } from "../core/clock.js";

/** @typedef {import("../types.js").Clock} Clock */
/** @typedef {import("../types.js").Logger} Logger */

/**
 * @typedef {object} AlbumPhoto
 * @property {string} guid stable photo key
 * @property {string} taken YYYY-MM-DD, the local date (process TZ) of capture
 * @property {number} width of the stored derivative
 * @property {number} height
 * @property {string} file absolute path
 * @property {number} bytes
 */

/**
 * @typedef {object} IndexEntry One photo in index.json.
 * @property {string} guid
 * @property {string} taken
 * @property {number} width
 * @property {number} height
 * @property {string} file "photos/<guid>.<jpg|png>", relative to dir
 * @property {number} bytes
 */

/**
 * @typedef {object} SyncResult
 * @property {boolean} ok the album was listed and every missing photo arrived
 * @property {number} photos photos in the mirror after the sync
 * @property {number} added
 * @property {number} removed
 * @property {string} [error] never contains the album link
 */

/**
 * @typedef {object} AlbumStatus
 * @property {boolean} set an album link is set
 * @property {string|null} source
 * @property {string|null} sourceLabel
 * @property {boolean} transitioning
 * @property {number|null} lastSyncAt epoch ms the last sync ended (ok or not)
 * @property {number|null} lastOkAt epoch ms of the last sync that was ok
 * @property {string|null} lastError
 * @property {number} photos
 * @property {boolean} syncing
 * @property {AlbumProgress|null} progress what the running sync is doing, null when none runs
 * @property {string|null} url  the album link, for the page (never logged)
 */

/**
 * @typedef {object} AlbumSyncDeps
 * @property {string} dir the mirror's folder, e.g. /data/frames/album
 * @property {typeof fetch} [fetch] default: the global fetch
 * @property {() => number} [now] epoch ms for the status; default clock.now
 * @property {Logger} logger
 * @property {number} [intervalMs] between syncs after start(), default 15 min
 * @property {number} [timeoutMs] per API call, default 40 s; a download gets three times as long
 * @property {Clock} [clock] timers; default the system clock
 * @property {(host: string) => string} [originFor] the origin for a host name; default https://<host>. Tests point every host at a loopback server
 * @property {number} [startDelayMs] first sync after start() or a new link, default 5 s
 * @property {number} [retryDelayMs] first wait before a retry, default 2 s (then x3)
 */

/** @typedef {import("./album-source.js").Wanted} Wanted */
/** @typedef {import("./album-source.js").Source} Source */
/** @typedef {{name: string, bytes: number, kept?: IndexEntry}} Present */
/** @typedef {{count: number, until: number}} Repair */

const SOURCES = [sharedstreams, photosSharedAlbum];
/** The process ran out of something: says nothing about the file it wanted. */
const EXHAUSTED = ["EMFILE", "ENFILE", "ENOMEM"];

/** @param {unknown} url @param {unknown} [choice] @returns {Source} */
function resolve(url, choice) {
  for (const adapter of SOURCES) {
    const source = adapter(url);
    if (!source) continue;
    if (choice !== undefined && choice !== source.source)
      throw new Error(
        `This link requires ${source.label}. Select that source or paste its matching link.`,
      );
    return source;
  }
  if (choice !== undefined || (typeof url === "string" && url.includes("://")))
    throw new Error(
      "Unsupported album link. Use www.icloud.com/sharedalbum/#… or photos.icloud.com/shared/album/…",
    );
  throw new Error("invalid album link");
}

const GUID = /^[A-Za-z0-9-]{1,64}$/;
const PHOTO_FILE = /^([A-Za-z0-9-]{1,64})\.(jpg|png)$/;
const ENTRY_FILE = /^photos\/([A-Za-z0-9-]{1,64})\.(jpg|png)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BATCH = 25;
const TRIES = 3;
const MAX_PHOTO_BYTES = 64 * 1024 * 1024;
const DECODE = /** @type {const} */ ({ limitInputPixels: 100_000_000, failOn: "error" });
const INTERVAL_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 40_000;
const DOWNLOAD_FACTOR = 3;
const START_DELAY_MS = 5_000;
const RETRY_DELAY_MS = 2_000;
/** The longest wait before the same photo's file is replaced again. */
const REPAIR_MAX_MS = 24 * 60 * 60 * 1000;
const TIMED_OUT = Symbol("timed out");
/** mirrorAlbum after a mirror that could not be removed: equal to no album, so its files are foreign. */
const UNKNOWN_ALBUM = "-";

/** A photo larger than MAX_PHOTO_BYTES: not retried. */
class TooLarge extends SyncError {}
/** The source changed while the sync ran. */
class Abandoned extends Error {}

/** A short hash that tells albums apart in index.json without storing the token there. @param {string} token */
function albumId(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/** @param {number} ms @returns {string} YYYY-MM-DD in the process time zone */
function localDate(ms) {
  const date = new Date(ms);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** @param {Uint8Array} bytes @returns {"jpg"|"png"|null} */
function kindOf(bytes) {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return "jpg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((byte, i) => bytes[i] === byte))
    return "png";
  return null;
}

/** @param {unknown} value @returns {value is IndexEntry} */
function isEntry(value) {
  if (!isObject(value)) return false;
  const { guid, taken, width, height, file, bytes } = value;
  if (typeof guid !== "string" || !GUID.test(guid) || typeof file !== "string")
    return false;
  const match = ENTRY_FILE.exec(file);
  return (
    match !== null &&
    match[1] === guid &&
    typeof taken === "string" &&
    DATE.test(taken) &&
    [width, height, bytes].every(
      (n) => Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0,
    )
  );
}

/** @param {IndexEntry[]} entries */
function sorted(entries) {
  return [...entries].sort((a, b) =>
    a.taken < b.taken
      ? -1
      : a.taken > b.taken
        ? 1
        : a.guid < b.guid
          ? -1
          : a.guid > b.guid
            ? 1
            : 0,
  );
}

/** @param {unknown} error */
function errorCode(error) {
  return isObject(error) && typeof error.code === "string" ? error.code : null;
}

/** A short reason for an error, without the request's URL. @param {unknown} error */
function describe(error) {
  if (error instanceof SyncError) return error.message;
  if (error instanceof Error) {
    const code = errorCode(error.cause) ?? errorCode(error);
    if (code !== null)
      return `${error.name === "TypeError" ? "network error" : error.name} (${code})`;
    if (error.name === "AbortError") return "aborted";
    if (error.message === "fetch failed") return "network error";
    return error.message || error.name;
  }
  return String(error);
}

/** @param {string} text @param {string} token */
function redact(text, token) {
  let out = text.replace(/https?:\/\/[^\s]+/gi, "<url>");
  for (const form of new Set([token, encodeURIComponent(token)]))
    out = out.split(form).join("<album>");
  return out;
}

/** @param {string} body @returns {Record<string, unknown>|undefined} undefined when the text is no JSON object */
function parseJson(body) {
  if (body.trim() === "") return {};
  try {
    const parsed = JSON.parse(body);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** @param {Response} response */
async function readText(response) {
  return await response.text();
}

/** @param {Response} response @param {boolean} [signed] @returns {Promise<Buffer>} */
async function readPhoto(response, signed) {
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {}
    if (signed && ExpiredAccess.matches(response.status))
      throw new ExpiredAccess(`HTTP ${response.status}`);
    throw new SyncError(`HTTP ${response.status}`);
  }
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_PHOTO_BYTES) {
    try {
      await response.body?.cancel();
    } catch {}
    throw new TooLarge(`larger than ${MAX_PHOTO_BYTES} bytes`);
  }
  // Counted while it streams, so an answer without Content-Length (or with
  // a wrong one) is cut off at the limit, not buffered whole (PIXD-161).
  // Leaving the loop cancels the stream.
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  if (response.body)
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > MAX_PHOTO_BYTES)
        throw new TooLarge(`larger than ${MAX_PHOTO_BYTES} bytes`);
      chunks.push(chunk);
    }
  return Buffer.concat(chunks, total);
}

/**
 * Write a file through a temporary file in the same folder.
 *
 * @param {string} dir @param {string} name @param {Uint8Array} data
 * @param {number|null} mtimeMs modification time to give it
 * @param {() => void} check reject a source change before the atomic rename
 */
async function writeAtomic(dir, name, data, mtimeMs, check) {
  const temp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.part`);
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o644 });
    if (mtimeMs !== null) await utimes(temp, mtimeMs / 1000, mtimeMs / 1000);
    check();
    renameSync(temp, join(dir, name));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** The photos in the folder by guid; empty files do not count.
 * @param {string} dir @param {Map<string, IndexEntry>} known */
async function scanPhotos(dir, known) {
  /** @type {Map<string, Present>} */
  const present = new Map();
  const uncertain = new Set();
  const uninspected = [];
  for (const name of await readdir(dir)) {
    const match = PHOTO_FILE.exec(name);
    if (!match) continue;
    try {
      const info = await stat(join(dir, name));
      if (info.isFile() && info.size > 0 && !present.get(match[1])?.kept)
        present.set(match[1], { name, bytes: info.size });
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      // Protect even staged files from ordinary downloads. Only an exact match has a known size.
      uncertain.add(match[1]);
      uninspected.push(name);
      const old = known.get(match[1]);
      if (old?.file === `photos/${name}`) present.set(match[1], { name, bytes: old.bytes, kept: old });
    }
  }
  return { present, uncertain, uninspected };
}

/** @param {import("sharp").Sharp} image */
async function uprightSize(image) {
  const info = await image.metadata();
  return info.autoOrient ?? info;
}

/** Compare small upright RGB samples, allowing modest JPEG/resampling noise.
 * A local difference can matter even if the rest of the picture is identical.
 * @param {string} left @param {string} right */
async function samePicture(left, right) {
  const sample = (/** @type {string} */ file) =>
    sharp(file, DECODE).autoOrient().resize(32, 32, { fit: "fill" })
      .removeAlpha().toColourspace("srgb").raw().toBuffer();
  try {
    const a = await sample(left);
    const b = await sample(right);
    if (a.length !== b.length) return false;
    let squared = 0;
    for (let i = 0; i < a.length; i++) {
      const delta = a[i] - b[i];
      if (Math.abs(delta) > 16) return false;
      squared += delta * delta;
    }
    return squared <= 3 ** 2 * a.length;
  } catch {
    return false;
  }
}

/** Require the same isolated capture second on both sides. Include the
 * entire replacement listing: even a still-missing download can be a burst
 * neighbour. The old mirror stores capture time as the file's mtime.
 * @param {string} dir @param {IndexEntry[]} before @param {IndexEntry[]} after
 * @param {Map<string,Wanted>} wanted @param {() => void} check */
async function matchPhotos(dir, before, after, wanted, check) {
  /** @type {Map<number, IndexEntry|null>} */
  const old = new Map();
  /** @type {Map<number, IndexEntry|null>} */
  const next = new Map();
  const ready = new Map(after.map(entry => [entry.guid, entry]));
  for (const entry of before) {
    check();
    try {
      const { mtimeMs } = await stat(join(dir, entry.file));
      const key = Math.floor(mtimeMs / 1000);
      old.set(key, old.has(key) ? null : entry);
    } catch {
      // The missing photo could have been a neighbour of any candidate.
      return new Map();
    }
  }
  for (const { guid, created } of wanted.values()) {
    if (created === null) continue;
    const key = Math.floor(created / 1000);
    next.set(key, next.has(key) ? null : ready.get(guid) ?? null);
  }
  /** @type {Map<string,string>} */
  const matches = new Map();
  for (const [time, photo] of next) {
    check();
    const prior = old.get(time);
    if (!prior || !photo || prior.guid === photo.guid || prior.taken !== photo.taken) continue;
    if ([-2, -1, 1, 2].some(d => old.has(time + d) || next.has(time + d))) continue;
    if (!prior.width || !prior.height || !photo.width || !photo.height) continue;
    const ratio = (prior.width * photo.height) / (prior.height * photo.width);
    if (Math.abs(1 - ratio) >= 0.002) continue;
    if (await samePicture(join(dir, prior.file), join(dir, photo.file)))
      matches.set(prior.guid, photo.guid);
  }
  return matches;
}

/** @param {string} dir */
async function removeParts(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names)
    if (name.endsWith(".part")) await rm(join(dir, name), { force: true });
}

/**
 * @typedef {object} AlbumProgress
 * @property {"listing"|"downloading"|"finishing"} phase
 * @property {number} startedAt epoch ms
 * @property {number} total     photos to download in this sync
 * @property {number} done      downloaded
 * @property {number} failed    failed this time (tried again next sync)
 * @property {number} bytes     downloaded bytes
 * @property {number} albumPhotos photos the album lists
 * @property {number} videos    videos skipped
 * @property {number} rate      bytes per second so far
 * @property {number} elapsedMs
 */

/** @param {number|undefined} value @param {number} fallback @param {number} min */
function option(value, fallback, min) {
  return typeof value === "number" && Number.isFinite(value) && value >= min
    ? value
    : fallback;
}

export class AlbumSync {
  /** @param {AlbumSyncDeps} deps */
  constructor(deps) {
    this.deps = deps;
    this.dir = deps.dir;
    this.clock = deps.clock ?? systemClock();
    this.now = deps.now ?? (() => this.clock.now());
    this.intervalMs = option(deps.intervalMs, INTERVAL_MS, 1);
    this.timeoutMs = option(deps.timeoutMs, TIMEOUT_MS, 1);
    this.startDelayMs = option(deps.startDelayMs, START_DELAY_MS, 0);
    this.retryDelayMs = option(deps.retryDelayMs, RETRY_DELAY_MS, 0);
    this.originFor =
      deps.originFor ?? ((/** @type {string} */ host) => `https://${host}`);
    /** @type {Source|null} */
    this.source = null;
    /** @type {string|null} Previous index hash during migration. */
    this.previous = null;
    /** Counts source changes; a sync of an older generation is abandoned. */
    this.generation = 0;
    /** @type {IndexEntry[]} */
    this.entries = [];
    /** @type {Map<string, IndexEntry>} */
    this.byGuid = new Map();
    this.lastInspectionFailures = "";
    /** Photos whose mirrored file could not be read (recheck). @type {Set<string>} */
    this.doubted = new Set();
    /** Their photos downloaded again: how often in a row, and when the next time may be. @type {Map<string, Repair>} */
    this.repairs = new Map();
    /** @type {string|null} the album (albumId) the files on disk belong to, null when unknown */
    this.mirrorAlbum = null;
    /** @type {string|null} Adapter of the published index, independent of the pending link. */
    this.mirrorSource = null;
    /** @type {Promise<SyncResult>|null} */
    this.running = null;
    /** @type {object|null} identifies the run in `running` */
    this.runningTicket = null;
    this.runningGeneration = -1;
    /** @type {number|null} */
    this.lastSyncAt = null;
    /** @type {number|null} */
    this.lastOkAt = null;
    /** @type {string|null} */
    this.lastError = null;
    this.started = false;
    /** @type {((matches?: Map<string,string>) => void) | undefined} */
    this.afterMirror = undefined;
    /** @type {Omit<AlbumProgress, "rate"|"elapsedMs">|null} */
    this.progress = null;
    /** @type {{cancel: () => void}|null} */
    this.ticker = null;
    /** @type {{cancel: () => void}|null} */
    this.kick = null;
    this.loadSource();
    this.loadIndex();
  }

  /**
   * @param {string|null} url @param {unknown} [choice]
   */
  setSource(url, choice) {
    const source = url === null ? null : resolve(url, choice);
    const same = source?.identity === this.source?.identity;
    const previous = source && this.entries.length && this.mirrorAlbum !== albumId(source.identity)
      ? this.mirrorAlbum
      : null;
    if (same && (!source || choice === undefined)) return;
    if (!source) rmSync(join(this.dir, "source.json"), { force: true });
    else
      this.writeSource(
        source,
        same ? this.previous : previous,
        choice !== undefined,
      );
    if (same) return;
    this.previous = previous;
    this.source = source;
    this.generation += 1;
    this.lastSyncAt = null;
    this.lastOkAt = null;
    this.lastError = null;
    this.progress = null;
    if (source) {
      this.deps.logger.info(
        previous ? "[frames] album link set, keeping the previous mirror until ready" : "[frames] album link set",
      );
      if (this.started) this.kickSoon();
      return;
    }
    this.setEntries([]);
    this.mirrorSource = null;
    this.afterMirror?.();
    try {
      rmSync(join(this.dir, "photos"), { recursive: true, force: true });
      rmSync(join(this.dir, "index.json"), { force: true });
      this.mirrorAlbum = null;
    } catch (error) {
      this.mirrorAlbum = UNKNOWN_ALBUM;
      this.deps.logger.warn(
        `[frames] the previous album's photos could not be removed: ${describe(error)}`,
      );
    }
    this.deps.logger.info("[frames] album link removed, mirror cleared");
  }

  hasSource() {
    return this.source !== null;
  }

  /**
   * Mirror the album now. Never throws. While a sync runs, a second call gets
   * the running one; after a source change it waits for it and then syncs
   * the new album.
   *
   * @returns {Promise<SyncResult>}
   */
  syncNow() {
    if (this.running && this.runningGeneration === this.generation)
      return this.running;
    const previous = this.running;
    const generation = this.generation;
    const ticket = {};
    const run = (async () => {
      // Yield first, so that `running` is set before the finally block clears it.
      await previous;
      try {
        return await this.syncOnce(generation);
      } finally {
        if (this.runningTicket === ticket) {
          this.running = null;
          this.runningTicket = null;
        }
      }
    })();
    this.running = run;
    this.runningTicket = ticket;
    this.runningGeneration = generation;
    return run;
  }

  /** First sync after startDelayMs, then every intervalMs.
   * @param {(matches?: Map<string,string>) => void} [afterMirror] After publishing a final index or clearing the source, never during downloads. */
  start(afterMirror) {
    if (this.started) return;
    this.afterMirror = afterMirror;
    this.started = true;
    this.ticker = this.clock.every(() => {
      this.tick();
    }, this.intervalMs);
    if (this.source !== null) this.kickSoon();
  }

  /** Cancel the timers. A running sync finishes and schedules nothing. */
  stop() {
    this.started = false;
    this.afterMirror = undefined;
    this.ticker?.cancel();
    this.ticker = null;
    this.kick?.cancel();
    this.kick = null;
  }

  /** @returns {AlbumPhoto[]} sorted by taken, then guid */
  photos() {
    return this.entries.map((entry) => ({
      ...entry,
      file: join(this.dir, entry.file),
    }));
  }

  /** @param {string} guid @returns {AlbumPhoto|undefined} */
  photo(guid) {
    if (typeof guid !== "string" || !GUID.test(guid)) return undefined;
    const entry = this.byGuid.get(guid);
    return entry ? { ...entry, file: join(this.dir, entry.file) } : undefined;
  }

  /** Rendering could not read this photo's file: the next sync reads it, and
   * downloads the photo again if that fails too.
   * @param {string} guid */
  recheck(guid) {
    this.doubted.add(guid);
  }

  /** The file is about to be replaced. The disk or the album's own copy can be at fault, and then the new one is no
   * better: the next time waits, twice as long as the last. Half an interval less, as no sync is on the dot.
   * @param {string} guid @returns {Repair} */
  repair(guid) {
    const now = this.now();
    const last = this.repairs.get(guid);
    const count = last && now < last.until + REPAIR_MAX_MS ? last.count + 1 : 1;
    return { count, until: now + Math.min(REPAIR_MAX_MS, this.intervalMs * (2 ** count - 0.5)) };
  }

  /** @returns {AlbumStatus} */
  status() {
    return {
      set: this.source !== null,
      lastSyncAt: this.lastSyncAt,
      lastOkAt: this.lastOkAt,
      lastError: this.lastError,
      photos: this.entries.length,
      syncing: this.running !== null,
      progress: this.progressNow(),
      url: this.source?.url ?? null,
      source: this.source?.source ?? null,
      sourceLabel: this.source?.label ?? null,
      transitioning: this.previous !== null,
    };
  }

  /** @returns {AlbumProgress|null} */
  progressNow() {
    if (!this.progress || this.running === null) return null;
    const elapsedMs = Math.max(0, this.now() - this.progress.startedAt);
    return {
      ...this.progress,
      elapsedMs,
      rate:
        elapsedMs > 0
          ? Math.round((this.progress.bytes * 1000) / elapsedMs)
          : 0,
    };
  }

  // -------------------------------------------------------------------------
  // Timers
  // -------------------------------------------------------------------------

  kickSoon() {
    this.kick?.cancel();
    const kick = this.clock.every(() => {
      kick.cancel();
      if (this.kick === kick) this.kick = null;
      this.tick();
    }, this.startDelayMs);
    this.kick = kick;
  }

  tick() {
    if (this.started && this.source !== null) void this.syncNow();
  }

  // -------------------------------------------------------------------------
  // State on disk
  // -------------------------------------------------------------------------

  loadSource() {
    let text;
    try {
      text = readFileSync(join(this.dir, "source.json"), "utf8");
    } catch (error) {
      if (errorCode(error) !== "ENOENT")
        this.deps.logger.warn(
          `[frames] album source.json is unreadable (${errorCode(error) ?? "error"}); no album set`,
        );
      return;
    }
    try {
      const parsed = JSON.parse(text);
      if (!isObject(parsed)) throw new Error();
      this.source = resolve(
        parsed.url,
        parsed.source === undefined ? "sharedstreams" : parsed.source,
      );
      if (
        typeof parsed.previous === "string" &&
        /^[a-f0-9]{16}$/.test(parsed.previous)
      )
        this.previous = parsed.previous;
    } catch {
      this.deps.logger.warn(
        "[frames] album source.json holds no valid album link; no album set",
      );
    }
  }

  loadIndex() {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(this.dir, "index.json"), "utf8"));
    } catch (error) {
      if (errorCode(error) !== "ENOENT")
        this.deps.logger.warn(
          "[frames] album index.json is unreadable; the next sync rebuilds it",
        );
      return;
    }
    if (!isObject(parsed) || typeof parsed.album !== "string") return;
    this.mirrorAlbum = parsed.album;
    // Another album's index (or no album set): its photos are not shown.
    if (!this.source) return;
    if (parsed.album === albumId(this.source.identity)) this.previous = null;
    else if (parsed.album !== this.previous) return;
    // Older indexes predate the source field. Only a legacy mirror could
    // have been staged for replacement by the previous implementation.
    this.mirrorSource = typeof parsed.source === "string" ? parsed.source :
      this.previous ? "sharedstreams" : this.source.source;
    this.setEntries(
      Array.isArray(parsed.photos) ? parsed.photos.filter(isEntry) : [],
    );
  }

  /** @param {Source} source @param {string|null} previous @param {boolean} explicit */
  writeSource(source, previous, explicit) {
    const config = {
      url: source.url,
      source:
        explicit || source.source !== "sharedstreams"
          ? source.source
          : undefined,
      previous: previous ?? undefined,
    };
    mkdirSync(this.dir, { recursive: true });
    const temp = join(
      this.dir,
      `.source.json.${randomBytes(6).toString("hex")}.tmp`,
    );
    let renamed = false;
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeSync(fd, `${JSON.stringify(config)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, join(this.dir, "source.json"));
      renamed = true;
    } finally {
      if (!renamed) rmSync(temp, { force: true });
    }
  }

  /** @param {IndexEntry[]} entries */
  setEntries(entries) {
    this.entries = sorted(entries);
    this.byGuid = new Map(this.entries.map((entry) => [entry.guid, entry]));
  }

  /** @param {number} generation */
  check(generation) {
    if (this.generation !== generation) throw new Abandoned();
  }

  // -------------------------------------------------------------------------
  // Sync
  // -------------------------------------------------------------------------

  /** @param {number} generation @returns {Promise<SyncResult>} */
  async syncOnce(generation) {
    const source = this.source;
    const counts = { added: 0, removed: 0 };
    if (source === null || this.generation !== generation) {
      return {
        ok: false,
        photos: this.entries.length,
        ...counts,
        error: source === null ? "no album link set" : "the album link changed",
      };
    }
    this.progress = {
      phase: "listing",
      startedAt: this.now(),
      total: 0,
      done: 0,
      failed: 0,
      bytes: 0,
      albumPhotos: 0,
      videos: 0,
    };
    /** Repairs that received bytes, across both listings. @type {Set<string>} */
    const repaired = new Set();
    try {
      let result;
      try {
        result = await this.mirror(source, generation, counts, true, repaired);
      } catch (error) {
        if (!(error instanceof ExpiredAccess)) throw error;
        this.check(generation);
        // Never mix pages or derivative URLs from two listings. Reuse
        // completed files and keep a single refresh budget per sync.
        this.progress.phase = "listing";
        this.progress.failed = 0;
        result = await this.mirror(source, generation, counts, false, repaired);
      }
      const { failed, missing } = result;
      this.check(generation);
      this.lastSyncAt = this.now();
      if (failed === 0) {
        this.lastOkAt = this.lastSyncAt;
        this.lastError = null;
        return { ok: true, photos: this.entries.length, ...counts };
      }
      const error = `${failed} of ${missing} downloads failed`;
      this.lastError = error;
      this.deps.logger.warn(`[frames] album sync: ${error}`);
      return { ok: false, photos: this.entries.length, ...counts, error };
    } catch (caught) {
      if (caught instanceof Abandoned || this.generation !== generation) {
        return {
          ok: false,
          photos: this.entries.length,
          ...counts,
          error: "the album link changed during the sync",
        };
      }
      const error = redact(
        `album sync failed: ${describe(caught)}`,
        source.token,
      );
      this.lastSyncAt = this.now();
      this.lastError = error;
      this.deps.logger.warn(`[frames] ${error}`);
      return { ok: false, photos: this.entries.length, ...counts, error };
    } finally {
      // A bad candidate followed by an expired link still gets this sync's one refresh.
      if (generation === this.generation)
        for (const guid of repaired) this.repairs.set(guid, this.repair(guid));
      this.progress = null;
    }
  }

  /**
   * One pass: list, download what is missing, remove what is gone, write the index.
   *
   * @param {Source} source @param {number} generation
   * @param {{added: number, removed: number}} counts updated as it goes
   * @param {boolean} canRefresh @param {Set<string>} repaired
   * @returns {Promise<{failed: number, missing: number}>}
   */
  async mirror(source, generation, counts, canRefresh, repaired) {
    const { logger } = this.deps;
    const { token } = source;
    const id = albumId(source.identity);
    const warn = (/** @type {string} */ reason) =>
      logger.warn(
        `[frames] download links not available (${redact(reason, token)})`,
      );
    const { items, downloadUrls } = await source.list({
      originFor: this.originFor,
      warn,
      post: (url, headers, payload) => {
        this.check(generation);
        return this.post(url, headers, payload, source.signedRequests);
      },
    });
    this.check(generation);

    /** @type {Map<string, Wanted>} */
    const wanted = new Map();
    let videos = 0;
    let unusable = 0;
    for (const item of items) {
      if (item === null) {
        unusable += 1;
        continue;
      }
      if (item === "video") {
        videos += 1;
        continue;
      }
      const { guid, candidates } = item;
      if (
        typeof guid !== "string" ||
        !GUID.test(guid) ||
        candidates.length === 0 ||
        wanted.has(guid)
      ) {
        unusable += 1;
        continue;
      }
      wanted.set(guid, item);
    }
    logger.info(
      `[frames] album: ${items.length} items, ${wanted.size} photos, ${videos} videos skipped, ${unusable} unusable`,
    );

    const photosDir = join(this.dir, "photos");
    await mkdir(photosDir, { recursive: true });
    const foreign = this.mirrorAlbum !== null && this.mirrorAlbum !== id;
    const { present, uncertain, uninspected } = await scanPhotos(photosDir, foreign ? new Map() : this.byGuid);
    this.check(generation);
    const inspectionFailures = uninspected.toSorted().join(",");
    if (inspectionFailures !== this.lastInspectionFailures) {
      this.lastInspectionFailures = inspectionFailures;
      if (uninspected.length)
        logger.warn(`[frames] could not inspect album files (${uninspected.length}), first ${uninspected[0]}`);
    }
    const migrating = this.previous !== null;
    if (migrating && !wanted.size)
      throw new SyncError(
        "the new album lists no usable photos, keeping the previous album",
      );
    const guarded = wanted.size === 0 && !foreign;
    // A replaced file loses its photo's manual crops, so fetch one again only
    // when the file itself is at fault. It stays listed until then.
    const broken = new Set();
    for (const guid of [...this.doubted]) {
      const file = present.get(guid);
      if (!file && uncertain.has(guid)) continue;
      const why = file && wanted.has(guid) ? await unreadable(join(photosDir, file.name)) : null;
      if (why === null) this.doubted.delete(guid);
      else if (!EXHAUSTED.includes(why) && this.now() >= (this.repairs.get(guid)?.until ?? 0)) broken.add(guid);
    }
    this.check(generation);
    const missing = [...wanted.keys()].filter((guid) => (!present.has(guid) && !uncertain.has(guid)) || broken.has(guid));
    const stale = guarded
      ? []
      : [...present.keys()].filter((guid) => !wanted.has(guid) && !uncertain.has(guid));
    if (guarded && present.size > 0)
      logger.warn(
        `[frames] the album lists no photos; keeping the ${present.size} mirrored ones`,
      );
    logger.info(
      `[frames] mirror: ${present.size} present, ${missing.length} to download, ${stale.length} to remove`,
    );
    const total = counts.added + missing.length;
    if (this.progress)
      Object.assign(this.progress, {
        phase: "downloading",
        total,
        albumPhotos: wanted.size,
        videos,
      });
    // Photos join the index as they arrive, so the count and the page fill
    // while the sync runs; the final index below replaces this list.
    /** @type {Map<string, IndexEntry>} */
    const growing = new Map(foreign ? [] : this.byGuid);

    let failed = 0;
    /** @type {Map<string, {width: number, height: number}>} */
    const fresh = new Map();
    for (let start = 0; start < missing.length; start += BATCH) {
      const batch = missing.slice(start, start + BATCH);
      let links;
      try {
        links = await downloadUrls(batch);
      } catch (error) {
        this.check(generation);
        warn(describe(error));
        links = new Map();
      }
      for (const guid of batch) {
        this.check(generation);
        try {
          const saved = await this.download(
            photosDir,
            guid,
            /** @type {Wanted} */ (wanted.get(guid)),
            links,
            generation,
            source,
            broken.has(guid) ? repaired : undefined,
          );
          const old = present.get(guid);
          if (old && old.name !== saved.name)
            try {
              await rm(join(photosDir, old.name));
            } catch {}
          // setSource may have run while the file was written: publish nothing then.
          this.check(generation);
          this.doubted.delete(guid);
          present.set(guid, { name: saved.name, bytes: saved.bytes });
          fresh.set(guid, saved);
          counts.added += 1;
          const want = /** @type {Wanted} */ (wanted.get(guid));
          growing.set(guid, {
            guid,
            taken:
              want.created !== null
                ? localDate(want.created)
                : localDate(this.now()),
            width: saved.width,
            height: saved.height,
            file: `photos/${saved.name}`,
            bytes: saved.bytes,
          });
          if (!migrating) this.setEntries([...growing.values()]);
          if (this.progress) {
            this.progress.done += 1;
            this.progress.bytes += saved.bytes;
          }
        } catch (error) {
          if (
            error instanceof Abandoned ||
            (canRefresh && error instanceof ExpiredAccess)
          )
            throw error;
          failed += 1;
          if (this.progress) this.progress.failed += 1;
          logger.warn(
            `[frames] skipped one photo (${redact(describe(error), token)})`,
          );
        }
      }
      logger.debug(`[frames] downloaded ${counts.added} of ${total}`);
    }

    this.check(generation);
    if (this.progress) this.progress.phase = "finishing";
    await removeParts(photosDir);
    await removeParts(this.dir);
    if (guarded) return { failed, missing: missing.length };

    const before = this.mirrorAlbum === id ? this.byGuid : new Map();
    /** @type {IndexEntry[]} */
    const entries = [];
    for (const [guid, want] of wanted) {
      const file = present.get(guid);
      if (!file) continue;
      if (file.kept) {
        entries.push(file.kept); // Even a changed capture date would invalidate the crop fingerprint.
        continue;
      }
      const relative = `photos/${file.name}`;
      const old = before.get(guid);
      const size =
        fresh.get(guid) ??
        (old && old.file === relative
          ? old
          : source.verifyDecode
            ? await uprightSize(sharp(join(photosDir, file.name), DECODE))
            : want.candidates[0]);
      const taken =
        want.created !== null
          ? localDate(want.created)
          : (old?.taken ?? localDate(this.now()));
      entries.push({
        guid,
        taken,
        width: size.width,
        height: size.height,
        file: relative,
        bytes: file.bytes,
      });
    }
    this.check(generation);
    // Require 90% of usable photos. If most of a previously large album
    // became unreadable, count those unknown items too, up to its old size.
    const expected = Math.max(
      wanted.size,
      Math.min(this.entries.length, wanted.size + unusable),
    );
    if (migrating && entries.length < Math.ceil(expected * 0.9))
      throw new SyncError(
        `only ${entries.length} of ${expected} photos ready, keeping the previous album`,
      );
    const matches = migrating && this.mirrorSource !== source.source
      ? await matchPhotos(this.dir, this.entries, entries, wanted, () => this.check(generation))
      : undefined;
    this.check(generation);
    const text = `${JSON.stringify({ version: 1, album: id, source: source.source, photos: sorted(entries) }, null, 1)}\n`;
    await writeAtomic(this.dir, "index.json", Buffer.from(text), null, () =>
      this.check(generation),
    );
    this.check(generation);
    this.mirrorAlbum = id;
    this.mirrorSource = source.source;
    this.setEntries(entries);
    this.previous = null;
    this.afterMirror?.(matches);
    for (const guid of stale) {
      this.check(generation);
      const file = /** @type {Present} */ (present.get(guid));
      try {
        await rm(join(photosDir, file.name));
        present.delete(guid);
        counts.removed += 1;
      } catch {}
    }
    return { failed, missing: missing.length };
  }

  /**
   * Store one photo: the largest derivative that turns out to be a JPEG or PNG.
   *
   * @param {string} photosDir @param {string} guid @param {Wanted} want
   * @param {Map<string,string>} links @param {number} generation @param {Source} source
   * @param {Set<string>} [repair] it replaces a file that may still be whole: only with a picture that decodes
   * @returns {Promise<{name: string, bytes: number, width: number, height: number}>}
   */
  async download(photosDir, guid, want, links, generation, source, repair) {
    for (const derivative of want.candidates) {
      const url = links.get(derivative.checksum);
      if (!url) throw new SyncError("no download link");
      let bytes;
      try {
        bytes = await this.fetchBytes(url, source.signedRequests);
      } catch (error) {
        if (!source.signedRequests || error instanceof SyncError) throw error;
        throw new SyncError("image download failed");
      }
      // Counted once the bytes are here, whatever comes of them. A failed download is tried again at the next sync.
      repair?.add(guid);
      const kind = kindOf(bytes);
      if (kind === null) continue;
      if (source.verifyDecode || repair) {
        try {
          const image = sharp(bytes, DECODE);
          const info = await uprightSize(image);
          await image.resize(1, 1).raw().toBuffer();
          derivative.width = info.width;
          derivative.height = info.height;
        } catch {
          continue;
        }
      }
      this.check(generation);
      const name = `${guid}.${kind}`;
      await writeAtomic(photosDir, name, bytes, want.created, () =>
        this.check(generation),
      );
      return {
        name,
        bytes: bytes.length,
        width: derivative.width,
        height: derivative.height,
      };
    }
    throw new SyncError("not a JPEG or PNG");
  }

  /**
   * POST a JSON body to one of the album's endpoints. Returns the status and
   * the parsed answer for every status below 500; retries the rest.
   *
   * @param {string} url @param {Record<string,string>} headers @param {unknown} payload @param {boolean} [signed]
   * @returns {Promise<import("./album-source.js").Answer>}
   */
  async post(url, headers, payload, signed) {
    /** @type {RequestInit} */
    const init = {
      method: "POST",
      redirect: signed ? "error" : "follow",
      headers,
      body: JSON.stringify(payload),
    };
    let wait = this.retryDelayMs;
    let problem = "";
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      try {
        const { status, body } = await this.request(
          url,
          init,
          this.timeoutMs,
          readText,
        );
        if (status < 500) {
          const parsed = parseJson(body);
          if (parsed !== undefined) return { status, body: parsed };
          if (status < 200 || status >= 300) return { status, body: {} };
          problem = "unreadable answer";
        } else {
          problem = `HTTP ${status}`;
        }
      } catch (error) {
        problem = describe(error);
      }
      if (attempt === TRIES) break;
      await this.clock.sleep(wait);
      wait *= 3;
    }
    throw new SyncError(problem);
  }

  /** @param {string} url @param {boolean} [signed] @returns {Promise<Buffer>} */
  async fetchBytes(url, signed) {
    /** @type {RequestInit} */
    const init = {
      headers: { "User-Agent": "Mozilla/5.0" },
      redirect: signed ? "error" : "follow",
    };
    let wait = this.retryDelayMs;
    for (let attempt = 1; ; attempt++) {
      try {
        const { body } = await this.request(
          url,
          init,
          this.timeoutMs * DOWNLOAD_FACTOR,
          (response) => readPhoto(response, signed),
        );
        return body;
      } catch (error) {
        if (
          error instanceof TooLarge ||
          error instanceof ExpiredAccess ||
          attempt >= TRIES
        )
          throw error;
      }
      await this.clock.sleep(wait);
      wait *= 3;
    }
  }

  /**
   * One HTTP exchange, answer and body, within timeoutMs.
   *
   * @template T
   * @param {string} url @param {RequestInit} init @param {number} timeoutMs
   * @param {(response: Response) => Promise<T>} read
   * @returns {Promise<{status: number, body: T}>}
   */
  async request(url, init, timeoutMs, read) {
    const abort = new AbortController();
    const deadline = new AbortController();
    const options = { ...init, signal: abort.signal };
    const exchange = async () => {
      const response =
        typeof this.deps.fetch === "function"
          ? await this.deps.fetch(url, options)
          : await fetch(url, options);
      return { status: response.status, body: await read(response) };
    };
    try {
      // A late answer after the timeout is dropped: the race already settled.
      const outcome = await Promise.race([
        exchange(),
        this.expiry(timeoutMs, deadline.signal),
      ]);
      if (outcome === TIMED_OUT) {
        abort.abort();
        throw new SyncError(`timeout after ${timeoutMs} ms`);
      }
      return outcome;
    } finally {
      deadline.abort();
    }
  }

  /**
   * Resolves TIMED_OUT after ms; never settles when the signal aborts first.
   *
   * @param {number} ms @param {AbortSignal} signal
   * @returns {Promise<typeof TIMED_OUT>}
   */
  async expiry(ms, signal) {
    if (await this.clock.sleep(ms, signal)) return TIMED_OUT;
    return /** @type {Promise<typeof TIMED_OUT>} */ (new Promise(() => {}));
  }
}
