/**
 * Photos sent to one OpenPaper frame (PIXD-174): a single photo, uploaded on the page, that the frame shows at a
 * next fetch without its ever joining the album.
 *
 * A sent photo is one more photo with an id of its own ("sent-" and 32 random hex digits), and "Choose a photo"
 * delivers it. `behind(album)` gives OpenPaper an album whose `photo(id)` knows it too, while `photos()` stays the
 * album alone: so key, crop, look, render, cache and preview work on it as on any photo, and the rotation, the
 * numbers, the chooser and every other frame never see it.
 *
 * THE FILES. <data>/frames/sent/<id>.jpg (folder 0700, file 0600), written beside its name and renamed. The frame's
 * record in clients.json names them (`sent`, newest last). A file is there before the record names it, and what no
 * record names is deleted at start.
 *
 * HOW LONG IT STAYS. On the frame: as a chosen photo does, until the next regular change (openpaper.js; a pause
 * holds it). On disk, all of it in `#kept` below: the newest sent one, so it can be sent again, and any other the
 * frame, a pending choice, a comparison or the current wake still names. A draft (uploaded, never sent) goes when a
 * newer one comes, and after a day. "Remove" deletes at once.
 *
 * WHAT IS TAKEN. A JPEG, PNG or WebP by its first bytes, its header and a full decode, never by its name or type.
 * No HEIC: the installed sharp reads its header but has no HEVC decoder (tested with a file from macOS, sharp
 * 0.35.5). What is kept is a new JPEG: upright, sRGB, on white, no larger than a frame can use, and without any
 * metadata, so no place and no date either.
 *
 * Owner: frames worker.
 */

import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { HttpError } from "../core/errors.js";
import { availableMemory, MIN_RESEARCH_MEMORY } from "./render-guard.js";

/** @typedef {import("./service.js").AlbumPhoto} AlbumPhoto */
/** @typedef {import("./clients.js").SentPhoto} SentPhoto */

/** The largest upload. A phone's JPEG of 48 megapixels is 10 to 20 MB. */
export const MAX_SENT_BYTES = 32 * 1024 ** 2;
/** The largest picture: a phone's 50 megapixels (8160 × 6144). Decoding one took at most 535 MiB beside the upload
 * (a progressive JPEG and an interlaced PNG, measured; a plain JPEG 250), less than the headroom asked for below. */
export const MAX_SENT_PIXELS = 52_000_000;
/** Its pixels as the file has them (16 bits a channel are twice as many). */
export const MAX_SENT_DECODED = 4 * MAX_SENT_PIXELS;
/** The long side of what is kept: twice the panel's, for a crop. */
export const SENT_SIDE = 3200;
/** How long an upload nobody sent is kept. */
export const DRAFT_MS = 24 * 60 * 60_000;

const ID = /^sent-[0-9a-f]{32}$/;
const FILE = /^(sent-[0-9a-f]{32})\.jpg(\.tmp)?$/;

/** @param {string} guid */
export const isSent = (guid) => ID.test(guid);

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

/** The bytes of a request, counted as they come. @param {import("node:http").IncomingMessage} req */
async function receive(req) {
  const refuse = () => {
    req.resume(); // drain without retaining, so the 413 can reach the page
    return new HttpError(413, "photo_too_large", `The photo is larger than ${MAX_SENT_BYTES / 1024 ** 2} MB`);
  };
  if (Number(req.headers["content-length"]) > MAX_SENT_BYTES) throw refuse();
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_SENT_BYTES) throw refuse();
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "upload_incomplete", "The upload stopped before the photo was complete. Send it again.");
  }
  return Buffer.concat(chunks);
}

/** The photo as it is kept, or the reason it is refused. Every limit is checked on the header, before a pixel is
 * decoded. @param {Buffer} bytes @param {() => Promise<number>} memory */
async function readPhoto(bytes, memory) {
  const kind = kindOf(bytes);
  if (kind === "heif")
    throw new HttpError(415, "unsupported_photo", "pixdcon cannot read HEIC photos. Send it as a JPEG.");
  if (!kind) throw new HttpError(415, "unsupported_photo", "Send a JPEG, PNG or WebP photo.");
  const broken = () => new HttpError(422, "broken_photo", "This photo is damaged or incomplete.");
  let meta;
  try {
    // The header alone. sharp's own pixel limit would only say that it failed; ours, below, says why.
    meta = await sharp(bytes, { failOn: "error", limitInputPixels: false }).metadata();
  } catch {
    throw broken();
  }
  if (meta.format !== kind || !meta.width || !meta.height) throw broken();
  const pixels = meta.width * meta.height;
  const depth = meta.depth === "uchar" ? 1 : meta.depth === "ushort" || meta.depth === "short" ? 2 : 4;
  if (pixels > MAX_SENT_PIXELS || pixels * (meta.channels ?? 4) * depth > MAX_SENT_DECODED)
    throw new HttpError(413, "photo_too_large", `The photo has more than ${MAX_SENT_PIXELS / 1e6} megapixels`);
  // The renderer's own rule (render-guard.js): what the container has left, asked when it is needed.
  if ((await memory()) < MIN_RESEARCH_MEMORY)
    throw new HttpError(503, "upload_busy", "pixdcon is short of memory right now. Try again shortly.");
  try {
    const { data, info } = await sharp(bytes, { failOn: "error", limitInputPixels: MAX_SENT_PIXELS })
      .autoOrient()
      .resize({ width: SENT_SIDE, height: SENT_SIDE, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .toColourspace("srgb")
      .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch {
    throw broken();
  }
}

export class SentPhotos {
  /**
   * @param {{dir: string, clients: import("./clients.js").FrameClients, clock: import("../types.js").Clock,
   *   logger: import("../types.js").Logger, memory?: () => Promise<number>, forget: (guid: string) => void|Promise<void>}} deps
   *   `forget`: lets go of what else is kept of a photo (its renders, its face boxes)
   */
  constructor(deps) {
    this.deps = deps;
    this.dir = join(deps.dir, "sent");
    this.memory = deps.memory ?? availableMemory;
    /** One upload at a time: its bytes and its pixels are the most memory a page can ask for. */
    this.receiving = false;
    this.stopped = false;
    /** @type {Set<Promise<void>>} */
    this.deleting = new Set();
  }

  /** @param {string} guid */
  #file(guid) {
    return join(this.dir, `${guid}.jpg`);
  }

  /** The files and the records agree again after a stop at any point. */
  async start() {
    /** @type {string[]} */
    let names = [];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
        this.deps.logger.warn(`[Frames] the sent photos could not be listed: ${String(error)}`);
        return;
      }
    }
    const { clients } = this.deps.clients;
    const there = new Set(names);
    for (const [name, client] of clients)
      for (const { guid } of client.sent ?? []) if (!there.has(`${guid}.jpg`)) this.#drop(name, guid);
    const named = new Set([...clients.values()].flatMap((client) => (client.sent ?? []).map((photo) => photo.guid)));
    for (const file of names) {
      const match = FILE.exec(file);
      if (match && (match[2] || !named.has(match[1]))) this.#delete(join(this.dir, file));
    }
    for (const name of clients.keys()) this.sweep(name);
    await Promise.all(this.deleting);
  }

  async stop() {
    this.stopped = true;
    await Promise.all(this.deleting);
  }

  /** @param {string} guid @returns {AlbumPhoto|undefined} a sent photo as the frames code knows any photo; `frame` names the one it is for */
  photo(guid) {
    if (!isSent(guid)) return undefined;
    for (const [frame, client] of this.deps.clients.clients) {
      const photo = client.sent?.find((one) => one.guid === guid);
      if (photo)
        return { guid, taken: "", width: photo.width, height: photo.height, file: this.#file(guid), bytes: photo.bytes, frame };
    }
    return undefined;
  }

  /** The album with the sent photos behind it: found by id, listed nowhere.
   * @param {import("./service.js").AlbumLike} album @returns {import("./service.js").PhotoSource} */
  behind(album) {
    return {
      photos: () => album.photos(),
      status: () => album.status(),
      photo: (guid) => album.photo(guid) ?? this.photo(guid),
    };
  }

  /** An upload becomes this frame's draft. Nothing changes for the frame until the page chooses it.
   * @param {string} name @param {import("node:http").IncomingMessage} req */
  async take(name, req) {
    const { clients, logger, clock } = this.deps;
    const owner = clients.get(name);
    if (owner.type !== "openpaper")
      throw new HttpError(409, "wrong_type", "Only an OpenPaper frame takes a sent photo");
    if (this.receiving) {
      req.resume();
      throw new HttpError(503, "upload_busy", "pixdcon is taking another photo right now. Try again shortly.");
    }
    this.receiving = true;
    try {
      const { data, width, height } = await readPhoto(await receive(req), this.memory);
      const guid = `sent-${randomBytes(16).toString("hex")}`;
      const present = () => !this.stopped && clients.clients.get(name) === owner;
      const gone = () => new HttpError(404, "unknown_client", `No frame named ${name}`);
      if (!present()) throw gone();
      try {
        await this.#write(guid, data);
      } catch (error) {
        logger.error(`[Frames] storing a sent photo failed: ${error instanceof Error ? error.message : String(error)}`);
        throw new HttpError(500, "storage_failed", "pixdcon could not store the photo.");
      }
      if (!present()) {
        this.#delete(this.#file(guid));
        throw gone();
      }
      clients.addSent(name, { guid, at: clock.now(), sentAt: null, width, height, bytes: data.length });
      this.sweep(name);
      return { guid, width, height, bytes: data.length };
    } finally {
      this.receiving = false;
    }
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
      this.#delete(temp);
      throw error;
    }
  }

  /** "Remove": the file goes now. To the frame it is then a photo it may not show any more, like a hidden one: a
   * choice of it is taken back, and if it is on the frame the album goes on at the next fetch.
   * @param {string} name @param {string} guid */
  remove(name, guid) {
    const client = this.deps.clients.get(name);
    if (!client.sent?.some((photo) => photo.guid === guid))
      throw new HttpError(404, "unknown_photo", "This frame has no such sent photo");
    this.#drop(name, guid);
  }

  /** The frame is gone, and its photos with it. @param {SentPhoto[]} photos */
  discard(photos) {
    for (const { guid } of photos) this.#forget(guid);
  }

  /** Let go of what is kept no longer. Asked after a fetch, an upload and a choice, and at start.
   * @param {string} name */
  sweep(name) {
    const client = this.deps.clients.clients.get(name);
    if (!client?.sent?.length) return;
    const kept = this.#kept(client, client.sent);
    for (const { guid } of [...client.sent]) if (!kept.has(guid)) this.#drop(name, guid);
  }

  /** How long a sent photo is kept, the one place that says so.
   * @param {import("./clients.js").ClientRecord} client @param {SentPhoto[]} sent */
  #kept(client, sent) {
    const kept = this.deps.clients.photosInUse(client);
    const latest = sent.findLast((photo) => photo.sentAt !== null);
    if (latest) kept.add(latest.guid);
    const draft = sent.findLast((photo) => photo.sentAt === null);
    if (draft && this.deps.clock.now() - draft.at < DRAFT_MS) kept.add(draft.guid);
    return kept;
  }

  /** @param {string} name @param {string} guid */
  #drop(name, guid) {
    this.deps.clients.dropSent(name, guid);
    this.#forget(guid);
  }

  /** @param {string} guid */
  #forget(guid) {
    this.#track(Promise.resolve(this.deps.forget(guid)));
    this.#delete(this.#file(guid));
  }

  /** @param {string} file */
  #delete(file) {
    this.#track(unlink(file));
  }

  /** @param {Promise<void>} work */
  #track(work) {
    const done = work
      .catch((error) => {
        if (error?.code !== "ENOENT") this.deps.logger.warn(`[Frames] deleting a sent photo failed: ${String(error)}`);
      })
      .finally(() => this.deleting.delete(done));
    this.deleting.add(done);
  }
}
