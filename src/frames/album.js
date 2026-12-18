/**
 * Album mirror: the photos of one public iCloud shared album, kept as a
 * folder for the photo frames.
 *
 * SOURCE. A shared album with "Public Website" switched on can be read
 * without an Apple login through the web interface behind
 * https://www.icloud.com/sharedalbum/#<token>. Apple does not document that
 * interface and may change it. Ported from omarchy-picture-frame
 * tablet/frame-sync.py, with the script's behaviour:
 *   - listing: POST https://pNN-sharedstreams.icloud.com/<token>/sharedstreams/webstream
 *     with {"streamCtag": null}. NN is the album's partition, read from the
 *     token in base 62 (the 2nd character when the token starts with "A",
 *     else the 2nd and 3rd). When the album lives on another partition Apple
 *     answers 330 with {"X-Apple-MMe-Host": "<host>"} and the listing is asked
 *     there again; at most 3 hosts, then the sync fails.
 *   - per photo the largest derivative (width x height) that has a checksum.
 *     Videos (mediaAssetType "video") are skipped; so is an item without a
 *     usable photoGuid or derivative. dateCreated, else batchDateCreated, is
 *     the taken date; it also becomes the file's modification time.
 *   - links: POST <same host>/<token>/sharedstreams/webasseturls with
 *     {"photoGuids": [...]}, 25 photos per call. The answer maps derivative
 *     checksums to {url_location, url_path}; the image is
 *     https://<url_location><url_path>.
 *   - limits: every call is tried 3 times, 2 s and then 6 s apart: API calls
 *     on network errors, timeouts, HTTP 5xx and an unreadable 2xx answer;
 *     downloads on any failure. An API call gets timeoutMs (40 s), a
 *     download 3 x timeoutMs (120 s). Only one sync runs at a time.
 *   - incremental: a photo is kept as photos/<guid>.<jpg|png> and never
 *     downloaded again while that file is there; only missing photos are
 *     asked for. Leftover *.part files are removed after every sync.
 *   - file type: the script keeps what the bytes say (JPEG or PNG) and fails
 *     anything else. The derivative metadata carries no type, so a HEIC is
 *     only seen once downloaded. Here the next smaller derivative is tried
 *     then, until one is a JPEG or PNG (the script fails the photo at once).
 *     A missing link or a failed download is not a reason to take a smaller
 *     derivative: that photo fails this sync and is tried again in the next.
 *
 * DELETION GUARD (the script's rule). Only files named <guid>.jpg or
 * <guid>.png in photos/ are ever deleted, and only after a listing that
 * returned at least one usable photo. A failed listing, an error answer, an
 * answer without a photo list (reported as an error) or an album that lists
 * no photos never empties the mirror; the photos already there stay, and the
 * index keeps listing them. One exception: files that belong to another
 * album (index.json names a different album, e.g. after source.json was
 * edited by hand) are not this album's and are replaced by its first sync.
 *
 * CHANGING THE SOURCE. setSource() with another album, or with null, removes
 * the mirror at once: that is the user's decision, not an album's answer, so
 * the guard does not apply, and the frames never show the old album under
 * the new link. The new album is downloaded by the next sync (soon, when
 * started). The same album again changes nothing. A sync that is running
 * when the source changes is abandoned at its next step and writes nothing
 * more.
 *
 * STORAGE under deps.dir: source.json {url} (mode 0600), index.json (the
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
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { systemClock } from "../core/clock.js";

/** @typedef {import("../types.js").Clock} Clock */
/** @typedef {import("../types.js").Logger} Logger */

/**
 * @typedef {object} AlbumPhoto
 * @property {string} guid iCloud photoGuid
 * @property {string} taken YYYY-MM-DD, the local date (process TZ) of dateCreated
 * @property {number} width of the stored derivative, from the album's metadata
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

/**
 * @typedef {object} Derivative
 * @property {string} checksum
 * @property {number} width
 * @property {number} height
 */

/** @typedef {{candidates: Derivative[], created: number|null}} Wanted */
/** @typedef {{name: string, bytes: number}} Present */

const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const TOKEN = /^[0-9A-Za-z_;-]{10,128}$/;
const GUID = /^[A-Za-z0-9-]{1,64}$/;
const PHOTO_FILE = /^([A-Za-z0-9-]{1,64})\.(jpg|png)$/;
const ENTRY_FILE = /^photos\/([A-Za-z0-9-]{1,64})\.(jpg|png)$/;
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEADERS = {
  "Content-Type": "text/plain",
  Origin: "https://www.icloud.com",
  "User-Agent": "Mozilla/5.0",
};
const BATCH = 25;
const TRIES = 3;
const HOSTS = 3;
const MAX_PHOTO_BYTES = 64 * 1024 * 1024;
const INTERVAL_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 40_000;
const DOWNLOAD_FACTOR = 3;
const START_DELAY_MS = 5_000;
const RETRY_DELAY_MS = 2_000;
const TIMED_OUT = Symbol("timed out");
/** mirrorAlbum after a mirror that could not be removed: equal to no album, so its files are foreign. */
const UNKNOWN_ALBUM = "-";

/** An expected failure; its message is safe to show. */
class SyncError extends Error {}
/** A photo larger than MAX_PHOTO_BYTES: not retried. */
class TooLarge extends SyncError {}
/** The source changed while the sync ran. */
class Abandoned extends Error {}

/**
 * The album token of a share link (https://www.icloud.com/sharedalbum/#<token>,
 * also with a locale in the path) or of a bare token.
 *
 * @param {unknown} url
 * @returns {string}
 */
export function parseAlbumToken(url) {
  const invalid = () => new Error("invalid album link");
  if (typeof url !== "string") throw invalid();
  const text = url.trim();
  const hash = text.indexOf("#");
  let token = text;
  if (hash >= 0) {
    token = text.slice(hash + 1);
    const page = text.slice(0, hash);
    if (page !== "" && !isAlbumPage(page)) throw invalid();
  }
  token = token.trim().replace(/^\/+|\/+$/g, "");
  if (!TOKEN.test(token)) throw invalid();
  if (![...partitionDigits(token)].every((char) => ALPHABET.includes(char)))
    throw invalid();
  return token;
}

/**
 * The sharedstreams host the album is asked on first.
 *
 * @param {string} token a token from parseAlbumToken
 * @returns {string}
 */
export function partitionHost(token) {
  let partition = 0;
  for (const char of partitionDigits(token))
    partition = partition * 62 + ALPHABET.indexOf(char);
  return `p${String(partition).padStart(2, "0")}-sharedstreams.icloud.com`;
}

/** @param {string} token */
function partitionDigits(token) {
  return token[0] === "A" ? token.slice(1, 2) : token.slice(1, 3);
}

/** @param {string} page the part of a link before "#" */
function isAlbumPage(page) {
  let link;
  try {
    link = new URL(page);
  } catch {
    return false;
  }
  return (
    (link.protocol === "https:" || link.protocol === "http:") &&
    /^(www\.)?icloud\.com$/i.test(link.hostname) &&
    link.username === "" &&
    link.password === "" &&
    link.pathname.startsWith("/sharedalbum")
  );
}

/** A short hash that tells albums apart in index.json without storing the token there. @param {string} token */
function albumId(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function toInt(value) {
  const number =
    typeof value === "number"
      ? value
      : Number.parseInt(String(value ?? ""), 10);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

/** @param {number} ms @returns {string} YYYY-MM-DD in the process time zone */
function localDate(ms) {
  const date = new Date(ms);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** @param {Record<string, unknown>} item @returns {number|null} epoch ms */
function createdAt(item) {
  for (const stamp of [item.dateCreated, item.batchDateCreated]) {
    if (typeof stamp !== "string" || stamp === "") continue;
    const ms = Date.parse(stamp);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * The item's derivatives that have a checksum, largest area first; equal
 * areas keep the album's order (the script takes the first of those).
 *
 * @param {Record<string, unknown>} item
 * @returns {Derivative[]}
 */
function candidatesOf(item) {
  if (!isObject(item.derivatives)) return [];
  /** @type {Derivative[]} */
  const list = [];
  for (const derivative of Object.values(item.derivatives)) {
    if (!isObject(derivative)) continue;
    const { checksum } = derivative;
    if (typeof checksum !== "string" || checksum === "") continue;
    list.push({
      checksum,
      width: toInt(derivative.width),
      height: toInt(derivative.height),
    });
  }
  return list.sort((a, b) => b.width * b.height - a.width * a.height);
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
  let out = text;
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

/** @param {Response} response @returns {Promise<Buffer>} */
async function readPhoto(response) {
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {}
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
 */
async function writeAtomic(dir, name, data, mtimeMs) {
  const temp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.part`);
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o644 });
    if (mtimeMs !== null) await utimes(temp, mtimeMs / 1000, mtimeMs / 1000);
    await rename(temp, join(dir, name));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** The photos in the folder by guid; empty files do not count. @param {string} dir */
async function scanPhotos(dir) {
  /** @type {Map<string, Present>} */
  const present = new Map();
  for (const name of await readdir(dir)) {
    const match = PHOTO_FILE.exec(name);
    if (!match) continue;
    try {
      const info = await stat(join(dir, name));
      if (info.isFile() && info.size > 0)
        present.set(match[1], { name, bytes: info.size });
    } catch {}
  }
  return present;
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
    /** @type {string|null} */
    this.token = null;
    /** Counts source changes; a sync of an older generation is abandoned. */
    this.generation = 0;
    /** @type {IndexEntry[]} */
    this.entries = [];
    /** @type {Map<string, IndexEntry>} */
    this.byGuid = new Map();
    /** @type {string|null} the album (albumId) the files on disk belong to, null when unknown */
    this.mirrorAlbum = null;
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
    /** @type {(() => void) | undefined} */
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
   * Set the album, or clear it with null. Throws Error("invalid album link")
   * for anything parseAlbumToken refuses, and leaves everything as it was.
   * Another album (or null) removes the mirror at once; see the header.
   *
   * @param {string|null} url
   */
  setSource(url) {
    const token = url === null ? null : parseAlbumToken(url);
    if (token === this.token) return;
    if (token === null) rmSync(join(this.dir, "source.json"), { force: true });
    else this.writeSource(`https://www.icloud.com/sharedalbum/#${token}`);
    this.token = token;
    this.generation += 1;
    this.lastSyncAt = null;
    this.lastOkAt = null;
    this.lastError = null;
    this.setEntries([]);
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
    this.deps.logger.info(
      token === null
        ? "[frames] album link removed, mirror cleared"
        : "[frames] album link set, mirror cleared",
    );
    if (this.started && token !== null) this.kickSoon();
  }

  hasSource() {
    return this.token !== null;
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
   * @param {() => void} [afterMirror] After publishing a final index or clearing the source, never during downloads. */
  start(afterMirror) {
    if (this.started) return;
    this.afterMirror = afterMirror;
    this.started = true;
    this.ticker = this.clock.every(() => {
      this.tick();
    }, this.intervalMs);
    if (this.token !== null) this.kickSoon();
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

  /** @returns {AlbumStatus} */
  status() {
    return {
      set: this.token !== null,
      lastSyncAt: this.lastSyncAt,
      lastOkAt: this.lastOkAt,
      lastError: this.lastError,
      photos: this.entries.length,
      syncing: this.running !== null,
      progress: this.progressNow(),
      url: this.token === null ? null : `https://www.icloud.com/sharedalbum/#${this.token}`,
    };
  }

  /** @returns {AlbumProgress|null} */
  progressNow() {
    if (!this.progress || this.running === null) return null;
    const elapsedMs = Math.max(0, this.now() - this.progress.startedAt);
    return {
      ...this.progress,
      elapsedMs,
      rate: elapsedMs > 0 ? Math.round((this.progress.bytes * 1000) / elapsedMs) : 0,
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
    if (this.started && this.token !== null) void this.syncNow();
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
      this.token = parseAlbumToken(isObject(parsed) ? parsed.url : undefined);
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
    if (this.token === null || parsed.album !== albumId(this.token)) return;
    this.setEntries(
      Array.isArray(parsed.photos) ? parsed.photos.filter(isEntry) : [],
    );
  }

  /** @param {string} url */
  writeSource(url) {
    mkdirSync(this.dir, { recursive: true });
    const temp = join(
      this.dir,
      `.source.json.${randomBytes(6).toString("hex")}.tmp`,
    );
    let renamed = false;
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ url })}\n`);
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
    const token = this.token;
    const counts = { added: 0, removed: 0 };
    if (token === null || this.generation !== generation) {
      return {
        ok: false,
        photos: this.entries.length,
        ...counts,
        error: token === null ? "no album link set" : "the album link changed",
      };
    }
    this.progress = { phase: "listing", startedAt: this.now(), total: 0, done: 0, failed: 0, bytes: 0, albumPhotos: 0, videos: 0 };
    try {
      const { failed, missing } = await this.mirror(token, generation, counts);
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
      if (caught instanceof Abandoned) {
        return {
          ok: false,
          photos: this.entries.length,
          ...counts,
          error: "the album link changed during the sync",
        };
      }
      const error = redact(`album sync failed: ${describe(caught)}`, token);
      this.lastSyncAt = this.now();
      this.lastError = error;
      this.deps.logger.warn(`[frames] ${error}`);
      return { ok: false, photos: this.entries.length, ...counts, error };
    } finally {
      this.progress = null;
    }
  }

  /**
   * One pass: list, download what is missing, remove what is gone, write the index.
   *
   * @param {string} token @param {number} generation
   * @param {{added: number, removed: number}} counts updated as it goes
   * @returns {Promise<{failed: number, missing: number}>}
   */
  async mirror(token, generation, counts) {
    const { logger } = this.deps;
    const id = albumId(token);
    const { host, items } = await this.listAlbum(token);
    this.check(generation);

    /** @type {Map<string, Wanted>} */
    const wanted = new Map();
    let videos = 0;
    let unusable = 0;
    for (const item of items) {
      if (!isObject(item)) {
        unusable += 1;
        continue;
      }
      if (item.mediaAssetType === "video") {
        videos += 1;
        continue;
      }
      const guid = item.photoGuid;
      const candidates = candidatesOf(item);
      if (
        typeof guid !== "string" ||
        !GUID.test(guid) ||
        candidates.length === 0 ||
        wanted.has(guid)
      ) {
        unusable += 1;
        continue;
      }
      wanted.set(guid, { candidates, created: createdAt(item) });
    }
    logger.info(
      `[frames] album: ${items.length} items, ${wanted.size} photos, ${videos} videos skipped, ${unusable} unusable`,
    );

    const photosDir = join(this.dir, "photos");
    await mkdir(photosDir, { recursive: true });
    const present = await scanPhotos(photosDir);
    const foreign = this.mirrorAlbum !== null && this.mirrorAlbum !== id;
    const guarded = wanted.size === 0 && !foreign;
    const missing = [...wanted.keys()].filter((guid) => !present.has(guid));
    const stale = guarded
      ? []
      : [...present.keys()].filter((guid) => !wanted.has(guid));
    if (guarded && present.size > 0)
      logger.warn(
        `[frames] the album lists no photos; keeping the ${present.size} mirrored ones`,
      );
    logger.info(
      `[frames] mirror: ${present.size} present, ${missing.length} to download, ${stale.length} to remove`,
    );
    if (this.progress)
      Object.assign(this.progress, { phase: "downloading", total: missing.length, albumPhotos: wanted.size, videos });
    // Photos join the index as they arrive, so the count and the page fill
    // while the sync runs; the final index below replaces this list.
    /** @type {Map<string, IndexEntry>} */
    const growing = new Map(foreign ? [] : this.byGuid);

    let failed = 0;
    /** @type {Map<string, {width: number, height: number}>} */
    const fresh = new Map();
    for (let start = 0; start < missing.length; start += BATCH) {
      const batch = missing.slice(start, start + BATCH);
      const links = await this.assetUrls(host, token, batch);
      for (const guid of batch) {
        this.check(generation);
        try {
          const saved = await this.download(
            photosDir,
            guid,
            /** @type {Wanted} */ (wanted.get(guid)),
            links,
            generation,
          );
          // setSource may have run while the file was written: publish nothing then.
          this.check(generation);
          present.set(guid, { name: saved.name, bytes: saved.bytes });
          fresh.set(guid, saved);
          counts.added += 1;
          const want = /** @type {Wanted} */ (wanted.get(guid));
          growing.set(guid, {
            guid,
            taken: want.created !== null ? localDate(want.created) : localDate(this.now()),
            width: saved.width,
            height: saved.height,
            file: `photos/${saved.name}`,
            bytes: saved.bytes,
          });
          this.setEntries([...growing.values()]);
          if (this.progress) {
            this.progress.done += 1;
            this.progress.bytes += saved.bytes;
          }
        } catch (error) {
          if (error instanceof Abandoned) throw error;
          failed += 1;
          if (this.progress) this.progress.failed += 1;
          logger.warn(
            `[frames] skipped one photo (${redact(describe(error), token)})`,
          );
        }
      }
      logger.debug(`[frames] downloaded ${counts.added} of ${missing.length}`);
    }

    this.check(generation);
    if (this.progress) this.progress.phase = "finishing";
    for (const guid of stale) {
      const file = /** @type {Present} */ (present.get(guid));
      try {
        await rm(join(photosDir, file.name));
        present.delete(guid);
        counts.removed += 1;
      } catch {}
    }
    await removeParts(photosDir);
    await removeParts(this.dir);
    if (guarded) return { failed, missing: missing.length };

    const before = this.mirrorAlbum === id ? this.byGuid : new Map();
    /** @type {IndexEntry[]} */
    const entries = [];
    for (const [guid, want] of wanted) {
      const file = present.get(guid);
      if (!file) continue;
      const relative = `photos/${file.name}`;
      const old = before.get(guid);
      const size =
        fresh.get(guid) ??
        (old && old.file === relative ? old : want.candidates[0]);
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
    const text = `${JSON.stringify({ version: 1, album: id, photos: sorted(entries) }, null, 1)}\n`;
    await writeAtomic(this.dir, "index.json", Buffer.from(text), null);
    if (this.generation !== generation) {
      // setSource ran during the write: this index belongs to the old album.
      await rm(join(this.dir, "index.json"), { force: true });
      throw new Abandoned();
    }
    this.mirrorAlbum = id;
    this.setEntries(entries);
    this.afterMirror?.();
    return { failed, missing: missing.length };
  }

  /**
   * The album's items, following Apple's move to another partition host.
   *
   * @param {string} token
   * @returns {Promise<{host: string, items: unknown[]}>}
   */
  async listAlbum(token) {
    let host = partitionHost(token);
    for (let hop = 0; hop < HOSTS; hop++) {
      const { status, body } = await this.post(host, token, "webstream", {
        streamCtag: null,
      });
      if (status === 330) {
        const next = body["X-Apple-MMe-Host"];
        if (typeof next !== "string" || !HOST.test(next))
          throw new SyncError("album listing moved to an unusable host");
        host = next;
        continue;
      }
      if (status !== 200) {
        const hint =
          status === 401 || status === 403 || status === 404
            ? " (is the album shared as a public website?)"
            : "";
        throw new SyncError(`album listing answered HTTP ${status}${hint}`);
      }
      if (!Array.isArray(body.photos))
        throw new SyncError("album listing has no photo list");
      return { host, items: body.photos };
    }
    throw new SyncError("album listing kept moving to other hosts");
  }

  /**
   * Download links for these photos, by derivative checksum; empty when the
   * call fails (each photo then fails with "no download link").
   *
   * @param {string} host @param {string} token @param {string[]} guids
   * @returns {Promise<Record<string, unknown>>}
   */
  async assetUrls(host, token, guids) {
    try {
      const { status, body } = await this.post(host, token, "webasseturls", {
        photoGuids: guids,
      });
      if (status === 200 && isObject(body.items)) return body.items;
      this.deps.logger.warn(
        `[frames] download links not available (HTTP ${status})`,
      );
    } catch (error) {
      this.deps.logger.warn(
        `[frames] download links not available (${redact(describe(error), token)})`,
      );
    }
    return {};
  }

  /**
   * Store one photo: the largest derivative that turns out to be a JPEG or PNG.
   *
   * @param {string} photosDir @param {string} guid @param {Wanted} want
   * @param {Record<string, unknown>} links @param {number} generation
   * @returns {Promise<{name: string, bytes: number, width: number, height: number}>}
   */
  async download(photosDir, guid, want, links, generation) {
    for (const derivative of want.candidates) {
      const link = links[derivative.checksum];
      const url = isObject(link)
        ? this.assetUrl(link.url_location, link.url_path)
        : null;
      if (url === null) throw new SyncError("no download link");
      const bytes = await this.fetchBytes(url);
      const kind = kindOf(bytes);
      if (kind === null) continue;
      this.check(generation);
      const name = `${guid}.${kind}`;
      await writeAtomic(photosDir, name, bytes, want.created);
      return {
        name,
        bytes: bytes.length,
        width: derivative.width,
        height: derivative.height,
      };
    }
    throw new SyncError("not a JPEG or PNG");
  }

  /** @param {unknown} location @param {unknown} path @returns {string|null} */
  assetUrl(location, path) {
    if (typeof location !== "string" || !HOST.test(location)) return null;
    if (typeof path !== "string" || !path.startsWith("/") || /\s/.test(path))
      return null;
    return `${this.originFor(location)}${path}`;
  }

  /**
   * POST a JSON body to one of the album's endpoints. Returns the status and
   * the parsed answer for every status below 500; retries the rest.
   *
   * @param {string} host @param {string} token @param {string} endpoint @param {unknown} payload
   * @returns {Promise<{status: number, body: Record<string, unknown>}>}
   */
  async post(host, token, endpoint, payload) {
    const url = `${this.originFor(host)}/${token}/sharedstreams/${endpoint}`;
    const init = {
      method: "POST",
      headers: HEADERS,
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

  /** @param {string} url @returns {Promise<Buffer>} */
  async fetchBytes(url) {
    const init = { headers: { "User-Agent": HEADERS["User-Agent"] } };
    let wait = this.retryDelayMs;
    for (let attempt = 1; ; attempt++) {
      try {
        const { body } = await this.request(
          url,
          init,
          this.timeoutMs * DOWNLOAD_FACTOR,
          readPhoto,
        );
        return body;
      } catch (error) {
        if (error instanceof TooLarge || attempt >= TRIES) throw error;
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
