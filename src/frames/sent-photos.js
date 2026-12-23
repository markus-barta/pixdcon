/**
 * Photos sent to one OpenPaper frame (PIXD-174): a single photo, uploaded on the page, that the frame shows at a
 * next fetch without its ever joining the album.
 *
 * A sent photo is one more photo with an id of its own ("sent-" and 32 random hex digits), and "Show next"
 * delivers it. `behind(album)` gives OpenPaper an album whose `photo(id)` knows it too, while `photos()` stays the
 * album alone: so key, crop, look, render, cache and preview work on it as on any photo, and the rotation, the
 * numbers, the chooser and every other frame never see it.
 *
 * THE FILES. <data>/frames/sent/<id>.jpg (folder 0700, file 0600), written beside its name and renamed. The frame's
 * record in clients.json names them (`sent`). A file is on disk before a record names it, and it is deleted only
 * after a clients.json that does not name it is on disk (`clean`): whatever stops pixdcon in between, no record is
 * left without its file. What no record names is deleted at start, but only beside a clients.json that could be
 * read: files found beside a missing or damaged one stay for good (`unclaimed` in clients.json), so its backup can
 * still be restored, and so does the file of a single record that was damaged. Damaged it is also when a frame shows or
 * waits for a sent photo it has no record of. What no record ever named (an upload as
 * it came, one half-written) goes at once; what cannot be deleted then is tried again (`#scrap`).
 *
 * WHAT THE OWNER DECIDES is in `SENT_POLICY` below, a value each: how long a sent photo stays on the frame, whether
 * its date is drawn on it, whether the last one is kept.
 *
 * HOW LONG IT STAYS. On the frame: as a chosen photo does, until the next regular change (a pause holds it), or until
 * it is removed (`stay`; openpaper.js). On disk, all of it in `#kept` below: the one chosen last, so it can be sent
 * again (`keepLast`), and any other the frame, a pending choice, a comparison or the current wake still names. A draft
 * (uploaded, never sent) goes when its page lets go of it (`discardDraft`), when newer drafts take its place, or after
 * a day, by a timer of its own.
 * "Remove" deletes at once. "Use again" is a new draft made from the file (`again`): what is changed on it never
 * touches the photo on the frame, and what is chosen last is always the newest record.
 *
 * WHAT IS TAKEN. A JPEG, PNG or WebP by its first bytes, its header and a full decode, never by its name or type.
 * No HEIC: the installed sharp reads its header but has no HEVC decoder (tested with a file from macOS, sharp
 * 0.35.5). What is kept is a new JPEG: upright, sRGB, on white, no larger than a frame can use, and without any
 * metadata, so no place and no date either. Only where the date is to be drawn (`caption`) is the day it was taken read
 * from the upload and kept, in the record and nowhere else: a pointer has none, and to a crop, a look or a face box the
 * photo is the same with and without it. Drawn no more, it goes at the next start, with the renders that show it.
 *
 * MEMORY. An upload is never held in memory: it goes to a file as it comes. Its pixels are decoded in the frames'
 * one render worker (render-pool.js), where one job runs at a time: so an upload and a render can never need their
 * memory together, and a frame's fetch goes first as it does for every other job of the page. What the container
 * has left is asked before the upload is taken and again when the worker gets to it.
 *
 * Owner: frames worker.
 */

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { HttpError } from "../core/errors.js";
import { undecodable } from "./clients.js";
import { PHOTO_DECODE_FAILED, withPhoto } from "./photo-layout.js";
import { availableMemory, MIN_RESEARCH_MEMORY } from "./render-guard.js";
import { POOL_UNAVAILABLE } from "./render-pool.js";
import { fingerprint } from "./smart-crop.js";

/** @typedef {import("./service.js").AlbumPhoto} AlbumPhoto */
/** @typedef {import("./clients.js").SentPhoto} SentPhoto */

/** The largest upload. A phone's JPEG of 48 megapixels is 10 to 20 MB. */
export const MAX_SENT_BYTES = 32 * 1024 ** 2;
/** The largest picture: a phone's 50 megapixels (8160 × 6144). Decoding one took at most 535 MiB (a progressive JPEG
 * and an interlaced PNG, measured; a plain JPEG 250), less than the headroom asked for below. */
export const MAX_SENT_PIXELS = 52_000_000;
/** Its pixels as the file has them (16 bits a channel are twice as many). */
export const MAX_SENT_DECODED = 4 * MAX_SENT_PIXELS;
/** The long side of what is kept: twice the panel's, for a crop. */
export const SENT_SIDE = 3200;
const DAY_MS = 24 * 60 * 60_000;
/** How long an upload nobody sent is kept, and how many of them per frame: a few pages may each have one open. */
export const DRAFT_MS = DAY_MS;
export const MAX_DRAFTS = 4;
/**
 * What the owner decides about sent photos (PIXD-197). A change here is all it takes; the page's words follow.
 *  - `stay`: on the frame until the "interval" is over (its next regular change), or "until-removed": the frame stays
 *    on it as a paused one does (openpaper.js `stays`), until it is removed or another picture is chosen
 *  - `caption`: "none", or "taken": the day it was taken, as the frame writes the date on its photos, where the photo
 *    has one. Never a number: it has no place in the album
 *  - `keepLast`: the photo sent last is kept to be sent again; false: it is deleted once the frame has moved on and
 *    nothing names it any more
 * @typedef {{stay: "interval"|"until-removed", caption: "none"|"taken", keepLast: boolean}} SentPolicy
 */
export const SENT_POLICY = Object.freeze(/** @type {SentPolicy} */ ({ stay: "interval", caption: "none", keepLast: true }));
/** When a file that could not be deleted is tried again. */
export const DELETE_RETRY_MS = 10 * 60_000;

const ID = /^sent-[0-9a-f]{32}$/;
/** `.upload`: as it came, until it is decoded; `.jpg.tmp`: until it is written whole. */
const FILE = /^(sent-[0-9a-f]{32})\.(jpg|jpg\.tmp|upload)$/;

/** @param {string} guid */
export const isSent = (guid) => ID.test(guid);
const newId = () => `sent-${randomBytes(16).toString("hex")}`;

/** What a file is by its first bytes. Nothing else ever reaches the decoders (no SVG, TIFF or PDF).
 * @param {Buffer} bytes @returns {"jpeg"|"png"|"webp"|"heif"|null} */
function kindOf(bytes) {
  const text = (/** @type {number} */ from, /** @type {number} */ to) => bytes.toString("latin1", from, to);
  if (text(0, 3) === "\xff\xd8\xff") return "jpeg";
  if (text(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "webp";
  if (text(4, 8) === "ftyp") return "heif";
  return null;
}

const busy = (/** @type {string} */ why) => new HttpError(503, "upload_busy", `${why} Try again shortly.`);
const broken = () => new HttpError(422, "broken_photo", "This photo is damaged or incomplete.");
const NO_MEMORY = "pixdcon is short of memory right now.";

/** The photo as it is kept. Runs in the render worker (render-worker.js), after `checked` below. Its errors say what
 * failed, as a render's do (photo-layout.js): only bytes that are no picture are the photo's fault.
 * @param {string} file @returns {Promise<Buffer>} */
export async function decodeSent(file) {
  return withPhoto(file, (bytes) =>
    sharp(bytes, { failOn: "error", limitInputPixels: MAX_SENT_PIXELS })
      .autoOrient()
      .resize({ width: SENT_SIDE, height: SENT_SIDE, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .toColourspace("srgb")
      .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
      .toBuffer());
}

/**
 * The day a photo was taken, from its EXIF (DateTimeOriginal), or "": the one thing that is ever read of it.
 *
 * @param {Buffer|undefined} exif as sharp hands it: a TIFF, with or without "Exif" before it
 * @param {number} now a day after tomorrow is a clock that was never set
 * @returns {string} YYYY-MM-DD, as the album says it
 */
export function takenDay(exif, now) {
  if (!exif) return "";
  const tiff = exif.toString("latin1", 0, 6) === "Exif\0\0" ? exif.subarray(6) : exif;
  const order = tiff.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") return "";
  const u16 = (/** @type {number} */ at) => (order === "II" ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (/** @type {number} */ at) => (order === "II" ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  /** Where a tag's value, or the offset of it, stands in the directory at `at`. */
  const value = (/** @type {number} */ at, /** @type {number} */ tag) => {
    for (let entry = at + 2, left = u16(at); left > 0; entry += 12, left--) if (u16(entry) === tag) return entry + 8;
    return null;
  };
  let text;
  try {
    const directory = value(u32(4), 0x8769);
    const date = directory === null ? null : value(u32(directory), 0x9003);
    if (date === null) return "";
    text = tiff.toString("latin1", u32(date), u32(date) + 19);
  } catch (error) {
    // An offset beyond its end: a damaged EXIF has no date, and is no fault of the photo.
    if (error instanceof RangeError) return "";
    throw error;
  }
  const [, year, month, day] = /^(\d{4}):(\d\d):(\d\d) \d\d:\d\d:\d\d$/.exec(text) ?? [];
  const taken = `${year}-${month}-${day}`;
  // "0000:00:00", a 30 February and a day to come are no days a photo was taken.
  const real = year >= "1900" && new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).toISOString().startsWith(taken);
  return real && taken <= new Date(now + DAY_MS).toISOString().slice(0, 10) ? taken : "";
}

/** May it be decoded? Every limit is checked on the header, before a pixel is.
 * @param {string} file @returns {Promise<import("sharp").Metadata>} the header */
async function checked(file) {
  const handle = await open(file, "r");
  let kind;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(16), 0, 16, 0);
    kind = kindOf(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
  if (kind === "heif")
    throw new HttpError(415, "unsupported_photo", "pixdcon cannot read HEIC photos. Send it as a JPEG.");
  if (!kind) throw new HttpError(415, "unsupported_photo", "Send a JPEG, PNG or WebP photo.");
  let meta;
  try {
    // The header alone. sharp's own pixel limit would only say that it failed; ours, below, says why.
    meta = await sharp(file, { failOn: "error", limitInputPixels: false }).metadata();
  } catch {
    throw broken();
  }
  if (meta.format !== kind || !meta.width || !meta.height) throw broken();
  const pixels = meta.width * meta.height;
  const depth = meta.depth === "uchar" ? 1 : meta.depth === "ushort" || meta.depth === "short" ? 2 : 4;
  if (pixels > MAX_SENT_PIXELS)
    throw new HttpError(413, "photo_too_large", `The photo has more than ${MAX_SENT_PIXELS / 1e6} megapixels`);
  if (pixels * (meta.channels ?? 4) * depth > MAX_SENT_DECODED)
    throw new HttpError(413, "photo_too_large",
      `The photo needs too much memory: ${8 * depth} bits per colour. Save it with 8 bits per colour, or smaller.`);
  return meta;
}

export class SentPhotos {
  /**
   * @param {{dir: string, clients: import("./clients.js").FrameClients, clock: import("../types.js").Clock,
   *   logger: import("../types.js").Logger, render: import("./service.js").RenderLike, memory?: () => Promise<number>,
   *   forget: (guid: string) => void|Promise<void>, sentPolicy?: SentPolicy}} deps
   *   `forget`: lets go of what else is kept of a photo (its renders, its small pictures, its face boxes)
   */
  constructor(deps) {
    this.deps = deps;
    this.policy = deps.sentPolicy ?? SENT_POLICY;
    this.dir = join(deps.dir, "sent");
    this.memory = deps.memory ?? availableMemory;
    /** One upload at a time. */
    this.receiving = false;
    this.stopped = false;
    /** Photos no record names any more, whose file is still to be deleted (`clean`). @type {Set<string>} */
    this.unwanted = new Set();
    /** Files no record ever named that could not be deleted (`#scrap`), by path. @type {Set<string>} */
    this.scraps = new Set();
    /** The sleep until a draft is a day old or a file is tried again. @type {AbortController|null} */
    this.timer = null;
    /** What was started here and nobody awaits. @type {Set<Promise<void>>} */
    this.deleting = new Set();
  }

  /** @param {string} guid */
  #file(guid) {
    return join(this.dir, `${guid}.jpg`);
  }

  /** The files and the records agree again after a stop at any point. */
  async start() {
    const { clients, logger } = this.deps;
    if (this.policy.caption === "none") {
      // The pictures with a day on them first, then the day: stopped in between, the next start does it again.
      for (const { sent = [] } of clients.clients.values())
        for (const { guid, taken } of sent) if (taken !== undefined) this.#track(Promise.resolve(this.deps.forget(guid)));
      await Promise.all(this.deleting);
      clients.forgetTaken();
    }
    /** @type {string[]} */
    let names = [];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
        logger.warn(`[Frames] the sent photos could not be listed: ${String(error)}`);
        return;
      }
    }
    const there = new Set(names);
    for (const [name, client] of clients.clients)
      for (const { guid } of client.sent ?? []) if (!there.has(`${guid}.jpg`)) this.#drop(name, guid);
    const kept = [];
    for (const file of names) {
      const match = FILE.exec(file);
      if (!match) continue;
      const [, guid, kind] = match;
      if (kind !== "jpg") await this.#scrap(join(this.dir, file));
      else if (this.photo(guid)) continue;
      // A clients.json that is missing or damaged, or this photo's record in it, says nothing about whose it is.
      else if (!clients.loaded || clients.unclaimed.has(guid)) kept.push(guid);
      else this.unwanted.add(guid);
    }
    if (kept.length)
      logger.warn(`[Frames] ${kept.length} sent photo(s) in ${this.dir} belong to no frame since clients.json was missing or damaged; they are kept`);
    clients.keepUnclaimed(kept);
    for (const name of clients.clients.keys()) this.#expire(name);
    await this.clean();
    this.#later();
  }

  async stop() {
    this.stopped = true;
    this.timer?.abort();
    this.timer = null;
    await Promise.all(this.deleting);
  }

  /** @param {string} guid @returns {AlbumPhoto|undefined} a sent photo as the frames code knows any photo; `frame` names the one it is for */
  photo(guid) {
    if (!isSent(guid)) return undefined;
    for (const [frame, client] of this.deps.clients.clients) {
      const photo = client.sent?.find((one) => one.guid === guid);
      if (photo)
        return { guid, taken: photo.taken ?? "", width: photo.width, height: photo.height, file: this.#file(guid), bytes: photo.bytes, frame };
    }
    return undefined;
  }

  /** The album with the sent photos behind it: found by id, listed nowhere.
   * @param {import("./service.js").AlbumLike} album @param {() => import("./service.js").AlbumPhoto[]} [photos] the album's list, as its owner reads it
   * @returns {import("./service.js").PhotoSource} */
  behind(album, photos = () => album.photos()) {
    return {
      photos,
      status: () => album.status(),
      photo: (guid) => album.photo(guid) ?? this.photo(guid),
      // The album's sync repairs the files of its own mirror. A sent photo is not in it: nothing may fetch or replace one.
      recheck: (guid) => { if (!isSent(guid)) album.recheck?.(guid); },
    };
  }

  /** An upload becomes a draft of this frame. Nothing changes for the frame until the page chooses it.
   * @param {string} name @param {import("node:http").IncomingMessage} req */
  async take(name, req) {
    // What is refused before it is taken is drained without retaining, so the answer can reach the page.
    const refuse = (/** @type {HttpError} */ error) => {
      req.resume();
      return error;
    };
    // The photo is for the frame that has the name now, not for one that is given it while the upload takes its time.
    const owner = this.deps.clients.get(name);
    if (owner.type !== "openpaper")
      throw new HttpError(409, "wrong_type", "Only an OpenPaper frame takes a sent photo");
    if (Number(req.headers["content-length"]) > MAX_SENT_BYTES) throw refuse(this.#tooLarge());
    if (this.receiving) throw refuse(busy("pixdcon is taking another photo right now."));
    this.receiving = true;
    const upload = join(this.dir, `${newId()}.upload`);
    try {
      if ((await this.memory()) < MIN_RESEARCH_MEMORY) throw refuse(busy(NO_MEMORY));
      await this.#receive(req, upload);
      const { exif } = await checked(upload);
      const taken = this.policy.caption === "taken" ? takenDay(exif, this.deps.clock.now()) : "";
      return await this.#add(name, owner, await this.#decode(upload), { taken });
    } finally {
      this.receiving = false;
      await this.#scrap(upload);
    }
  }

  #tooLarge() {
    return new HttpError(413, "photo_too_large", `The photo is larger than ${MAX_SENT_BYTES / 1024 ** 2} MB`);
  }

  /** The bytes of a request into a file, counted as they come. @param {import("node:http").IncomingMessage} req @param {string} file */
  async #receive(req, file) {
    let size = 0;
    let storing = false;
    try {
      storing = true;
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const handle = await open(file, "wx", 0o600);
      storing = false;
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > MAX_SENT_BYTES) throw this.#tooLarge();
          storing = true;
          await handle.appendFile(chunk);
          storing = false;
        }
      } finally {
        await handle.close();
      }
    } catch (error) {
      req.resume();
      if (error instanceof HttpError) throw error;
      if (storing) throw this.#notStored(error);
      throw new HttpError(400, "upload_incomplete", "The upload stopped before the photo was complete. Send it again.");
    }
  }

  /** @param {unknown} error */
  #notStored(error) {
    this.deps.logger.error(`[Frames] storing a sent photo failed: ${error instanceof Error ? error.message : String(error)}`);
    return new HttpError(500, "storage_failed", "pixdcon could not store the photo.");
  }

  /** Its turn in the render worker: behind a frame's fetch, which may also interrupt it (it then starts again).
   * @param {string} file @returns {Promise<Buffer>} the photo as it is kept
   * @throws {HttpError} 422 it is damaged; 503 it is not known, for want of memory or of the worker */
  async #decode(file) {
    const { render, logger } = this.deps;
    if (!render.sentPhoto) throw new Error("Photo decoder unavailable");
    try {
      return await render.sentPhoto(file, {
        background: false,
        progress() {},
        research: {
          start: async () => {
            if ((await this.memory()) < MIN_RESEARCH_MEMORY) throw busy(NO_MEMORY);
          },
          pause() {},
        },
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const code = /** @type {{code?: string}} */ (error)?.code;
      if (code === PHOTO_DECODE_FAILED) throw broken();
      // The worker had no room, ran out of time or of memory, or could not read the file: that says nothing about the photo.
      if (code !== POOL_UNAVAILABLE)
        logger.warn(`[Frames] decoding a sent photo failed: ${error instanceof Error ? error.message : String(error)}`);
      throw busy("pixdcon could not get to the photo.");
    }
  }

  /** A new draft of this frame. @param {string} name @param {import("./clients.js").ClientRecord} owner the frame of
   * that name when the page asked: removed meanwhile, there is no draft of it, whoever has its name now
   * @param {Buffer} data the JPEG as it is kept
   * @param {{taken?: string, like?: string}} from the day it was taken; or the sent photo it is made from: gone
   *   meanwhile, there is no draft of it
   * @returns {Promise<{guid: string, width: number, height: number, bytes: number, look: string|null, cropped: boolean}>}
   *   with what a draft made from another photo starts with: that one's look, and whether it has a crop of its own */
  async #add(name, owner, data, { taken = "", like }) {
    const { clients, clock } = this.deps;
    const present = () => !this.stopped && clients.clients.get(name) === owner && (!like || this.photo(like)?.frame === name);
    const { width, height } = await sharp(data).metadata();
    const guid = newId();
    try {
      await this.#write(guid, data);
    } catch (error) {
      throw this.#notStored(error);
    }
    if (!present()) {
      await this.#scrap(this.#file(guid));
      const there = clients.clients.get(name) === owner;
      throw new HttpError(404, there ? "unknown_photo" : "unknown_client", there ? "This photo was removed" : `The frame ${name} was removed meanwhile`);
    }
    clients.addSent(name, { guid, at: clock.now(), sentAt: null, width, height, bytes: data.length, ...(taken ? { taken } : {}) });
    const own = like
      ? clients.likeSent(name, { guid: like, source: fingerprint(this.photo(like)) }, { guid, source: fingerprint(this.photo(guid)) })
      : { look: null, cropped: false };
    this.sweep(name);
    this.#later();
    return { guid, width, height, bytes: data.length, ...own };
  }

  /** On disk as a whole or not at all. @param {string} guid @param {Buffer} data */
  async #write(guid, data) {
    const file = this.#file(guid);
    const temp = `${file}.tmp`;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
    } catch (error) {
      await this.#scrap(temp);
      throw error;
    }
  }

  /** "Use again": a new draft from a photo that is there, with its look and its crops. Its file may have been damaged
   * since it was stored, so it is decoded once before it is taken over as it is.
   * @param {string} name @param {string} guid */
  async again(name, guid) {
    this.#own(name, guid);
    const owner = this.deps.clients.get(name);
    const taken = this.photo(guid)?.taken;
    let data;
    try {
      data = await readFile(this.#file(guid));
    } catch (error) {
      this.deps.logger.warn(`[Frames] reading a sent photo failed: ${String(error)}`);
      throw new HttpError(503, "photo_unreadable", "This photo's file cannot be read right now. Try again later.");
    }
    try {
      await this.#decode(this.#file(guid));
    } catch (error) {
      this.#own(name, guid); // Removed meanwhile: that is why.
      throw error;
    }
    return this.#add(name, owner, data, { taken, like: guid });
  }

  /** @param {string} name @param {string} guid */
  #own(name, guid) {
    if (!this.deps.clients.get(name).sent?.some((photo) => photo.guid === guid))
      throw new HttpError(404, "unknown_photo", "This frame has no such sent photo");
  }

  /** "Remove". To the frame it is then a photo it may not show any more, like a hidden one: a choice of it is taken
   * back, and if it is on the frame the album goes on at the next fetch. That holds at once; the promise is of its
   * file. @param {string} name @param {string} guid @returns {Promise<{warning?: string}>} */
  async remove(name, guid) {
    this.#own(name, guid);
    this.#drop(name, guid);
    return this.#deleted([guid]);
  }

  /** The page lets go of a photo it opened. Whether it was ever chosen is known here alone (another page, or an
   * answer that got lost), and asked in the same step: a photo that was is kept.
   * @param {string} name @param {string} guid @returns {Promise<{discarded: boolean, warning?: string}>} */
  async discardDraft(name, guid) {
    const draft = this.deps.clients.get(name).sent?.find((photo) => photo.guid === guid);
    if (draft?.sentAt !== null) return { discarded: false };
    this.#drop(name, guid);
    return { discarded: true, ...(await this.#deleted([guid])) };
  }

  /** The frame is gone, and its photos with it. @param {SentPhoto[]} photos @returns {Promise<{warning?: string}>} */
  async discard(photos) {
    for (const { guid } of photos) this.#forget(guid);
    return this.#deleted(photos.map((photo) => photo.guid));
  }

  /** Let go of what is kept no longer: after a fetch, an upload and a choice; the timer and the start do it for all.
   * @param {string} name */
  sweep(name) {
    this.#expire(name);
    if (this.unwanted.size || this.scraps.size) void this.clean();
  }

  /** @param {string} name */
  #expire(name) {
    const client = this.deps.clients.clients.get(name);
    if (!client?.sent?.length) return;
    const kept = this.#kept(client, client.sent);
    for (const { guid } of [...client.sent]) if (!kept.has(guid)) this.#drop(name, guid);
  }

  /** How long a sent photo is kept, the one place that says so. One that could not be read stays until it is removed
   * or another is sent, whatever the policy: the page says so for as long. Removing the last one makes none before it
   * the last one again (`replaced`).
   * @param {import("./clients.js").ClientRecord} client @param {SentPhoto[]} sent */
  #kept(client, sent) {
    const kept = this.deps.clients.photosInUse(client);
    const latest = sent.findLast((photo) => photo.sentAt !== null && !photo.replaced);
    if (latest && (this.policy.keepLast || undecodable(client, latest.guid))) kept.add(latest.guid);
    const drafts = sent.filter((photo) => photo.sentAt === null && this.deps.clock.now() - photo.at < DRAFT_MS);
    for (const { guid } of drafts.slice(-MAX_DRAFTS)) kept.add(guid);
    return kept;
  }

  /** One sleep until the next draft is a day old, or a file is tried again. */
  #later() {
    this.timer?.abort();
    this.timer = null;
    if (this.stopped) return;
    const { clients, clock } = this.deps;
    const now = clock.now();
    const ends = [...clients.clients.values()].flatMap((client) =>
      (client.sent ?? []).filter((photo) => photo.sentAt === null).map((photo) => photo.at + DRAFT_MS - now));
    if (this.unwanted.size || this.scraps.size) ends.push(DELETE_RETRY_MS);
    if (!ends.length) return;
    const timer = (this.timer = new AbortController());
    void clock.sleep(Math.max(1000, Math.min(DRAFT_MS, ...ends)), timer.signal).then((elapsed) => {
      if (!elapsed || this.timer !== timer) return;
      this.timer = null;
      for (const name of clients.clients.keys()) this.#expire(name);
      // Also the files of a frame that is gone.
      void this.clean();
      this.#later();
    });
  }

  /** @param {string} name @param {string} guid */
  #drop(name, guid) {
    this.deps.clients.dropSent(name, guid);
    this.#forget(guid);
  }

  /** No record names it any more. @param {string} guid */
  #forget(guid) {
    this.#track(Promise.resolve(this.deps.forget(guid)));
    this.unwanted.add(guid);
  }

  /** Delete the files no record names, once clients.json on disk names them no more: a crash in between leaves a file
   * too many (deleted at the next start), never a record whose photo is gone. What fails stays in `unwanted`. */
  clean() {
    const work = this.#clean();
    this.#track(work);
    return work;
  }

  async #clean() {
    for (const file of [...this.scraps]) await this.#scrap(file);
    const guids = [...this.unwanted];
    if (!guids.length) return;
    try {
      await this.deps.clients.save();
      for (const guid of guids) if (await this.#unlink(this.#file(guid))) this.unwanted.delete(guid);
    } catch (error) {
      this.deps.logger.error(`[Frames] writing clients.json failed, the removed photos are deleted later: ${String(error)}`);
    }
    if (this.unwanted.size) this.#later();
  }

  /** Delete a file no record ever named: an upload as it came, with whatever its camera wrote into it (a place too),
   * or a photo that was not kept after all. It cannot be deleted now: it is tried again until it can.
   * @param {string} file */
  async #scrap(file) {
    if (await this.#unlink(file)) this.scraps.delete(file);
    else {
      this.scraps.add(file);
      this.#later();
    }
  }

  /** @param {string[]} guids @returns {Promise<{warning?: string}>} */
  async #deleted(guids) {
    await this.clean();
    return guids.some((guid) => this.unwanted.has(guid))
      ? { warning: "The photo is no longer shown, but pixdcon could not delete its file yet; it tries again shortly." } : {};
  }

  /** @param {string} file @returns {Promise<boolean>} it is gone */
  async #unlink(file) {
    try {
      await unlink(file);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
        this.deps.logger.warn(`[Frames] deleting a sent photo failed: ${String(error)}`);
        return false;
      }
    }
    return true;
  }

  /** @param {Promise<void>} work */
  #track(work) {
    const done = work
      .catch((error) => this.deps.logger.warn(`[Frames] forgetting a sent photo failed: ${String(error)}`))
      .finally(() => this.deleting.delete(done));
    this.deleting.add(done);
  }
}
