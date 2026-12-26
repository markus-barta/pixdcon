/**
 * Photo frames service: the album mirror, face boxes, rendered pictures,
 * playlists and the frame clients, behind one object the routes use
 * (PIXD-136; contract: PAIMOS knowledge `guideline photo-frame-client-api`).
 *
 * Data directory (<dataDir>/frames, on hsb1 inside the writable /data mount):
 *   album/            the album mirror (album.js): source.json, index.json, photos/
 *   clients.json      frames, settings, pairing (clients.js)
 *   sent/             photos sent to one OpenPaper frame (sent-photos.js)
 *   faces.json        detections and smart crops by source fingerprint and aspect
 *   render/<client>/  rendered PNGs of the current playlists, pruned after each sync
 *
 * Rendering is lazy and cached: a sync warms the cache in the background,
 * one picture at a time; a request for a picture that is not ready renders
 * it at once. An image id is "<photoGuid without dashes>-<6 hex of the
 * render settings>", so a frame that keeps pictures by id gets a new id when
 * fit, orientation, date or gamma change.
 *
 * Owner: frames worker.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "../core/errors.js";
import { OpenPaperFrames, openPaperOrientation } from "./openpaper.js";
import { OpenPaperAdmin, looksView } from "./openpaper-admin.js";
import { FrameClients } from "./clients.js";
import { SentPhotos } from "./sent-photos.js";
import { POOL_UNAVAILABLE, promote } from "./render-pool.js";
import {
  buildPlaylist,
  changesBetween,
  framePosition,
  MAX_PLAYLIST,
  nextLocalTime,
  posixTz,
  serverZone,
} from "./playlist.js";
import { captionText } from "./caption-text.js";
import { PHOTO_READ_FAILED } from "./photo-layout.js";
import { applyManual, SmartCropCache, fingerprint, manualRect, smartInput } from "./smart-crop.js";
import { CLIENT_TYPES } from "./schema.js";

/** Bump when the renderer's output changes for the same settings: every image id changes. */
export const RENDER_VERSION = 2;
/** The settings that change a picture itself; a frame that draws captions gets pictures made of these alone. */
const PICTURE_KEYS = Object.freeze(["fit", "orientation", "gamma"]);
const IPAD_SYNC_S = 60;
const ID = /^([0-9A-Fa-f]{32}|[A-Za-z0-9_]{1,33})-([0-9a-f]{6})$/;

/** @typedef {import("../types.js").Clock} Clock */
/** @typedef {import("../types.js").Logger} Logger */
/** @typedef {import("./render-pool.js").RenderControl} Control */
/** @typedef {{x: number, y: number, w: number, h: number}} Box */
/** @typedef {import("./smart-crop.js").SmartInput} SmartInput */
/** @typedef {import("./smart-crop.js").ReviewShape} ReviewShape */
/** @typedef {import("./smart-crop.js").Decision} Decision */
/** @typedef {{box: Box|null, faces: number, detections?: import("./faces.js").Face[], failed?: boolean, source?: string, decisions?: Record<string, Decision>}} FaceEntry */
/** @typedef {{guid: string, taken: string, width: number, height: number, file: string, bytes: number, frame?: string}} AlbumPhoto `frame`: only on a sent photo (sent-photos.js), the one frame it is for */
/** @typedef {{guid: string, scope: "all"|"frame", frame: string|null, at: number, taken: string|null}} HiddenRow a left-out photo as the page gets it: in the album's spelling, where it is left out, since when, and the day it was taken (null: no longer in the album) */

/**
 * @typedef {object} AlbumLike what album.js AlbumSync offers
 * @property {(url: string|null, source?: unknown) => void|Promise<void>} setSource
 * @property {() => boolean} hasSource
 * @property {() => Promise<{ok: boolean, photos: number, added: number, removed: number, error?: string}>} syncNow
 * @property {(afterMirror?: (matches?: Map<string,string>) => void) => void} start
 * @property {(guid: string) => void} [recheck] this photo's file could not be read: the next sync looks after it
 * @property {() => void|Promise<void>} stop
 * @property {() => AlbumPhoto[]} photos
 * @property {(guid: string) => AlbumPhoto|undefined} photo
 * @property {() => Record<string, unknown>} status
 */

/** Where OpenPaper finds photos: the album's, and by id those sent to one frame (sent-photos.js).
 * @typedef {Pick<AlbumLike, "photos"|"photo"|"status"|"recheck">} PhotoSource */

/**
 * @typedef {object} RenderLike what render-pool.js offers (faces.js and eink.js in a worker thread)
 * @property {(input: string, options: Record<string, unknown>, control?: Control) => Promise<Buffer>} renderEink
 * @property {(options: Record<string, unknown>) => Promise<Buffer>} renderWedge
 * @property {(input: string, control?: Control) => Promise<Buffer>} [sentPhoto] an uploaded photo as it is kept (sent-photos.js decodeSent)
 * @property {(input: string, width: number, height: number, control?: Control) => Promise<FaceEntry>} focus
 * @property {(input: string, options: Record<string, unknown>, control?:import("./render-pool.js").RenderControl) => Promise<Buffer>} [renderSpectra]
 * @property {(options: Record<string, unknown>, control?:import("./render-pool.js").RenderControl) => Promise<Buffer>} [renderSpectraCard]
 * @property {(input: string, options: Record<string, unknown>, control?:import("./render-pool.js").RenderControl) => Promise<Buffer>} [renderSpectraComparison]
 * @property {(bmp: Buffer, control?:import("./render-pool.js").RenderControl) => Promise<Buffer>} [spectraPreview]
 * @property {(input: string, width: number) => Promise<Buffer>} thumbnail JPEG for the page
 */

/** Pictures waiting to be rendered ahead, per frame at most one playlist. */
const MAX_WARM_PER_FRAME = 400;
/** Previews kept per frame (the one shown, and the next ones the page steps through). */
const PREVIEWS_KEPT = 6;
/** Newest album photos the page shows. */
const RECENT_PHOTOS = 24;
/** Photos one step of the page may name (PIXD-212): twice a full iCloud album (5000), as "swap shown and hidden" names
 * every photo; their ids stay inside the server's 1 MiB. */
export const MAX_HIDDEN_PHOTOS = 10_000;
/** Log lines of one step that name a photo each; a larger step ends with how many more it changed. */
const LOGGED_MOVES = 20;
/** Steps of the page pixdcon remembers, to answer a repeat with the first answer and to undo one. */
export const MAX_HIDDEN_STEPS = 64;
/** The id a page gives a step: its own making, letters, digits and dashes. */
const STEP_ID = /^[A-Za-z0-9-]{8,64}$/;
/** The key a sent photo's guid ("sent-" and 32 hex digits, sent-photos.js) has in the left-out lists, whatever its
 * spelling: such a photo is one frame's alone and no photo of these lists. */
const SENT_KEY = /^SENT[0-9A-F]{32}$/;

/** @param {string} guid */
const compact = (guid) => guid.replace(/-/g, "");

/** @param {string} guid @returns {string} a photo's key in the left-out lists: its photoGuid without dashes, in capitals */
const keyOfGuid = (guid) => compact(guid).toUpperCase();

/**
 * A photo's key from what a frame or the page sends (PIXD-139): a photoGuid
 * (dashed or not, any case), or an inkplate's image id ("<photoGuid without
 * dashes>-<6 hex>"). Any id the frames' paths take is taken here too; null
 * only for what is no photo id at all.
 *
 * @param {unknown} id
 * @returns {string|null}
 */
export function photoKeyOf(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return null;
  if (/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(id)) return keyOfGuid(id);
  // An inkplate's image id: a UUID without dashes and 6 hex digits of its render. Any other name is a photo's
  // own name, never read as an image id (so "legacy-abcdef" is never "legacy").
  const image = /^([0-9A-Fa-f]{32})-[0-9a-f]{6}$/.exec(id);
  if (image) return image[1].toUpperCase();
  const key = keyOfGuid(id);
  return key.length >= 1 && key.length <= 64 ? key : null;
}

export class FramesService {
  /** The last steps of the page, by their id: what was asked, word for word, the answer, and what it moved, for Undo.
   * @type {Map<string, {asked: string, answer: any, moves: import("./clients.js").HiddenMove[]}>} */
  #hiddenSteps = new Map();
  /** The album's list for what an overview computes right now: its one reading (#once). @type {AlbumPhoto[]|null} */
  #held = null;
  /** Warn once per unreadable Inkplate photo until a render succeeds or it leaves the album. @type {Set<string>} */
  #warnedReads = new Set();

  /**
   * @param {{dir: string, clock: Clock, logger: Logger, album: AlbumLike, render: RenderLike, zone?: string, memory?: () => Promise<number>, sentPolicy?: import("./sent-photos.js").SentPolicy}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.zone = deps.zone ?? serverZone();
    this.clients = new FrameClients({ dir: deps.dir, clock: deps.clock, logger: deps.logger });
    this.sent = new SentPhotos({ ...deps, clients: this.clients, forget: (guid) => this.#forgetPhoto(guid) });
    /** Any photo by its id. Everything that lists photos, and every frame but an OpenPaper, asks the album itself. */
    this.photos = this.sent.behind(deps.album, () => this.#photos());
    this.openpaper = new OpenPaperFrames({
      ...deps, album: this.photos, clients: this.clients, zone: this.zone,
      geometry: (photo, smart, control) => this.#geometry(photo, smart, control),
      knownGeometry: (photo, smart) => this.#knownGeometry(photo, smart),
    });
    // A card stays until somebody ends it: as good as one photo.
    this.clients.power.choices = (name) => (this.clients.get(name).testCard ? 1 : this.openpaper.photos(name).length);
    /** What the page asks of the OpenPaper renders (PIXD-190): samples, the cache by photo, a comparison's state. */
    this.renders = new OpenPaperAdmin(this.openpaper);
    this.facesFile = join(deps.dir, "faces.json");
    /** @type {Map<string, {work: Promise<FaceEntry>, control: Control}>} */
    this.detecting = new Map();
    this.smartCrops = new SmartCropCache(() => this.#saveFaces());
    this.facesQueued = false;
    /** @type {Record<string, FaceEntry>} */
    this.faces = {};
    /** @type {Map<string, {work: Promise<Buffer>, control: Control}>} */
    this.inflight = new Map();
    /** The latest playlist of each frame that is still to be rendered ahead; a new sync replaces it. @type {Map<string, string[]>} */
    this.warmQueue = new Map();
    this.warming = false;
    this.stopped = false;
    /** Pictures being written to render/ (stop waits for these, not for renders). @type {Set<Promise<void>>} */
    this.writing = new Set();
    /** The last page previews of each frame that draws captions itself, newest first. @type {Map<string, Array<{key: string, png: Buffer}>>} */
    this.previews = new Map();
    /** @type {Promise<void>} */
    this.facesSaving = Promise.resolve();
    /** Failed face detections per source, in memory: retried, given up after 3. @type {Map<string, {guid:string, count:number}>} */
    this.faceFailures = new Map();
  }

  async start() {
    await mkdir(join(this.deps.dir, "render"), { recursive: true });
    await this.clients.load();
    await this.openpaper.jobs.start();
    try {
      this.faces = JSON.parse(await readFile(this.facesFile, "utf8"));
    } catch {
      this.faces = {};
    }
    await this.sent.start();
    this.deps.album.start((matches) => {
      if (matches?.size) {
        const forward = this.deps.album.status().source === "photos-shared-album";
        this.clients.migrateHidden(forward ? matches : new Map([...matches].map(([a, b]) => [b, a])));
      }
      this.#pruneCrops();
      void this.openpaper.synced();
    });
    this.openpaper.prewarmAll();
  }

  async stop() {
    this.stopped = true;
    this.warmQueue.clear();
    await this.deps.album.stop();
    this.renders.stop();
    await this.openpaper.stop();
    await this.sent.stop();
    await this.clients.stop();
    // Renders still running are not waited for: one that waits for its face
    // box could hold up the shutdown until the render pool gives up. The pool
    // is stopped next (main.js) and fails them. A picture already being
    // written is finished (no temp file left), and none starts after this.
    await Promise.allSettled([...this.writing]);
    await this.facesSaving;
  }

  // --- what a frame fetches --------------------------------------------------

  /** @param {number} ms */
  #seconds(ms) {
    return Math.floor(ms / 1000);
  }

  /**
   * The answer to sync and state: settings, revision and timing.
   *
   * @param {string} name
   */
  answer(name) {
    const client = this.clients.get(name);
    const now = this.deps.clock.now();
    const nextSyncAt =
      client.type === "inkplate"
        ? nextLocalTime(now, String(client.settings.sync_at ?? "03:30"), this.zone)
        : now + IPAD_SYNC_S * 1000;
    const timing = {
      api: 1,
      now: this.#seconds(now),
      tz: posixTz(this.zone),
      tz_name: this.zone,
      next_sync_in: Math.max(5, this.#seconds(nextSyncAt - now)),
      next_sync_at: this.#seconds(nextSyncAt),
    };
    // A frame that owns its settings gets none back: what it reports is the truth. It steps through the album
    // itself, so it gets the left-out photos (contract 2.3.0): every frame's and its own, with their revision.
    if (CLIENT_TYPES[client.type].settingsBy !== "frame") return { ...timing, settings: client.settings, settings_rev: client.rev };
    return { ...timing, ...this.hiddenAnswer(name) };
  }

  /**
   * GET /sync.
   *
   * @param {string} name
   * @param {URLSearchParams} query
   */
  sync(name, query) {
    const client = this.clients.get(name);
    /** @type {Record<string, unknown>} */
    const reported = {};
    const volts = Number(query.get("battery"));
    const pct = Number(query.get("pct"));
    if (query.has("battery") && Number.isFinite(volts)) reported.battery_v = volts;
    if (query.has("pct") && Number.isFinite(pct)) reported.battery_pct = pct;
    const release = query.get("release") ?? query.get("fw");
    if (release) reported.release = release;
    // The photo the frame shows now (it may have stepped on by itself since
    // its last state report): the playlist continues after it.
    const photo = query.get("photo");
    if (photo && /^[A-Za-z0-9_-]{1,64}$/.test(photo)) reported.showing = photo;
    if (Object.keys(reported).length) this.clients.report(name, reported);
    this.clients.synced(name);
    if (CLIENT_TYPES[client.type].capabilities.includes("images")) {
      // Contract 2.1.0: a frame that draws date and number itself says so.
      const caps = String(query.get("caps") ?? "").split(",").map((cap) => cap.trim());
      this.clients.drawsCaptions(name, caps.includes("captions"));
    }
    const answer = this.answer(name);
    if (!CLIENT_TYPES[client.type].capabilities.includes("images")) return answer;
    // No album set: no playlist at all, and the frame keeps the pictures it has (contract 2.3.0). An album with
    // nothing left for this frame (everything left out) is an empty one.
    if (!this.deps.album.status().set) return answer;
    const images = this.#playlist(name);
    return client.captions ? { ...answer, total: this.#numbering().size, images } : { ...answer, images };
  }

  /** Shared by sync and paused navigation. A shuffle may enter a new
   * seeded round when the last visible photo is passed.
   * @param {string} name @param {string|null} lastShown
   * @returns {import("./playlist.js").PlaylistInput} */
  #round(name, lastShown) {
    const client = this.clients.get(name);
    const state = client.playlist.resume ?? client.playlist;
    const photos = this.deps.album.photos();
    const left = this.#leftOut(name);
    return {
      photos, lastShown, state, count: 0,
      leftOut: new Set(photos.filter(photo => left(photo.guid)).map(photo => photo.guid)),
      order: client.settings.order === "random" ? "random" : "date",
      elapsed: state.handedAt
        ? changesBetween(state.handedAt, this.deps.clock.now(), Number(client.settings.interval_min) || 60,
            /** @type {any} */ (client.settings.night) ?? null, this.zone)
        : 0,
    };
  }

  /**
   * The playlist of an inkplate, from the photo after the one it showed last.
   *
   * Paused (PIXD-193): the list is one picture, so the frame has nothing to
   * step to until its next sync: the photo it shows now, or the photo chosen
   * in the page (it comes at the frame's next change, as every choice), or,
   * when the photo shown is left out or unknown, the next of its order. The
   * round, and where the frame stands in it, are kept as they are; the sync
   * after a resume goes on from there with a whole round again. The rendered
   * pictures of that round are kept meanwhile.
   *
   * @param {string} name
   */
  #playlist(name) {
    const client = this.clients.get(name);
    // What this frame leaves out (every frame's and its own) is not in its playlist until it is shown again.
    const round = this.#round(name, null);
    const all = round.photos;
    const photos = all.filter(photo => !round.leftOut?.has(photo.guid));
    const byCompact = new Map(all.map((photo) => [compact(photo.guid), photo]));
    const shown = String(/** @type {any} */ (client.state?.photo)?.id ?? "");
    // The photo shown is looked up in the whole album: one left out keeps its place, and the list goes on from it
    // as it would without the hide (playlist.js leftOut).
    const shownGuid =
      byCompact.get(shown.split("-")[0])?.guid ??
      all.find((photo) => photo.guid === shown)?.guid ??
      null;
    // One whole round of the album (contract 2.0.2): the frame keeps every
    // picture on its card and downloads only the ids it does not have yet.
    const count = Math.min(MAX_PLAYLIST, photos.length);
    const now = this.deps.clock.now();
    // A choice taken back before the frame moved on: go on from the
    // playlist as it was before it (its list, and when that went out).
    const base = round.state;
    // A photo chosen in the page comes first and the photo shown now is
    // left out, so the frame's next change is the chosen one (playlist.js).
    const chosen = client.playlist.next && client.playlist.next !== shownGuid &&
      photos.some((photo) => photo.guid === client.playlist.next) ? client.playlist.next : null;
    const paused = client.paused === true;
    // Paused on the photo it shows: nothing is handed beyond it (count 0 gives the round it is in, untouched).
    const stays = paused && chosen === null ? photos.find(photo => photo.guid === shownGuid) : undefined;
    const built = buildPlaylist({
      ...round,
      lastShown: shownGuid,
      count: stays ? 0 : count,
      startAt: chosen,
    });
    const items = stays ? [{ guid: stays.guid, taken: stays.taken }] : paused ? built.items.slice(0, 1) : built.items;
    const state = !paused
      ? built.state
      : { ...built.state, handed: stays ? [{ guid: stays.guid, round: 0 }] : built.state.handed.slice(0, 1), paused: true };
    this.clients.rememberPlaylist(name, {
      ...state,
      // The choice holds until the frame shows it has moved on (clients.js
      // report); every sync before that hands the same list. When it first
      // went out, and from which photo, stay as they were.
      next: chosen,
      nextHanded: chosen !== null,
      nextFrom: chosen === null ? null : client.playlist.nextHanded === true && client.playlist.next === chosen ? (client.playlist.nextFrom ?? null) : shownGuid,
      nextHandedAt: chosen === null ? null : client.playlist.nextHanded === true && client.playlist.next === chosen && client.playlist.nextHandedAt ? client.playlist.nextHandedAt : now,
      // The playlist before the choice first went out, to go on from if it is taken back.
      beforeChoice:
        chosen === null
          ? null
          : client.playlist.nextHanded === true && client.playlist.next === chosen
            ? (client.playlist.beforeChoice ?? null)
            : { seed: base.seed, order: base.order, rounds: base.rounds, seeds: base.seeds, handed: base.handed, at: base.at ?? null, handedAt: base.handedAt },
      resume: null,
      handedAt: now,
      // What the frame steps by until it syncs again (showing estimates with it).
      schedule: {
        intervalMin: Number(client.settings.interval_min) || 60,
        night: /** @type {any} */ (client.settings.night) ?? null,
      },
    });
    const numbering = this.#numbering();
    const images = items.map((item) => {
      const id = this.#idOf(name, item.guid, numbering);
      const image = {
        id,
        url: `/api/v2/clients/${name}/images/${id}.png`,
        taken: item.taken,
      };
      if (!client.captions) return image;
      // The frame draws them: the date line as set, and the photo's place.
      const mode = /** @type {import("./caption-text.js").DateMode} */ (client.settings.date ?? "month");
      return { ...image, caption: captionText(mode, item.taken).slice(0, 40), index: numbering.get(item.guid) ?? 0 };
    });
    // Paused, the list is one picture of a round that goes on after the resume: what is rendered of it stays.
    if (!paused)
      void this.#prune(name, new Set(images.map((image) => image.id))).catch((error) =>
        this.deps.logger.warn(`[Frames] pruning ${name}'s pictures failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    this.warmQueue.set(name, images.slice(0, MAX_WARM_PER_FRAME).map((image) => image.id));
    void this.#warm();
    return images;
  }

  /** The album's list: read from the album, but for what an overview computes, which gets that overview's one reading.
   * @returns {AlbumPhoto[]} */
  #photos() {
    return this.#held ?? this.deps.album.photos();
  }

  /**
   * Everything `read` asks of the album's list gets `photos`, a reading that was taken already. An overview asks
   * for the list dozens of times for each frame, and every reading copies every entry (album.js photos()). `read`
   * waits for nothing: no fetch of a frame and no other request can come in between and get a held list.
   *
   * @template T @param {AlbumPhoto[]} photos @param {() => T} read @returns {T}
   */
  #once(photos, read) {
    const before = this.#held;
    this.#held = photos;
    try {
      return read();
    } finally {
      this.#held = before;
    }
  }

  /** Each album photo's number, by date, then guid (oldest 1). @returns {Map<string, number>} */
  #numbering() {
    const sorted = [...this.#photos()].sort(
      (a, b) => a.taken.localeCompare(b.taken) || (a.guid < b.guid ? -1 : a.guid > b.guid ? 1 : 0),
    );
    return new Map(sorted.map((photo, index) => [photo.guid, index + 1]));
  }

  /**
   * The number a photo carries on a frame's picture: "#15", "15/196", or ""
   * when the frame shows none.
   * @param {string} name @param {string} guid @param {Map<string, number>} numbering
   * @param {boolean} [captioned] as the frame shows it, also when the frame draws it itself
   */
  #numberText(name, guid, numbering, captioned = false) {
    // Not in the picture of a frame that draws captions itself (but in the page's preview of it).
    if (this.clients.get(name).captions && !captioned) return "";
    const mode = this.clients.get(name).settings.number;
    const index = numbering.get(guid);
    if ((mode !== "x" && mode !== "x/y") || !index) return "";
    return mode === "x" ? `#${index}` : `${index}/${numbering.size}`;
  }

  /**
   * A photo's picture id for a frame: the photo and the render settings, and
   * its number when the frame shows one (a number that changes, because the
   * album grew, makes a new picture).
   * @param {string} name @param {string} guid @param {Map<string, number>} [numbering]
   */
  #idOf(name, guid, numbering = this.#numbering()) {
    let text = this.#numberText(name, guid, numbering);
    const client = this.clients.get(name);
    if (client.settings.fit === "smart")
      text += "|" + JSON.stringify(this.#smart(client, this.deps.album.photo(guid)));
    const key = text
      ? createHash("sha1").update(`${this.renderKey(name)}|${text}`).digest("hex").slice(0, 6)
      : this.renderKey(name);
    return `${compact(guid)}-${key}`;
  }

  /** 6 hex digits of the settings the renderer reads. @param {string} name */
  renderKey(name) {
    const client = this.clients.get(name);
    // A frame that draws captions itself gets plain pictures: only what
    // changes the picture is in the key (a style or date change loads nothing).
    const keys = client.captions ? PICTURE_KEYS : CLIENT_TYPES[client.type].renderKeys;
    const values = keys.map((key) => client.settings[key]);
    // A frame that draws its captions keys "plain" pictures; any other keeps
    // exactly the 2.0 key, so its pictures and ids stay as they are.
    const input = client.captions ? [RENDER_VERSION, "plain", values] : [RENDER_VERSION, values];
    return createHash("sha1").update(JSON.stringify(input)).digest("hex").slice(0, 6);
  }

  /**
   * A rendered picture of a frame's playlist, or its calibration wedge.
   *
   * @param {string} name
   * @param {string} file "<id>.png" or "wedge.png"
   * @param {boolean} [background]
   * @returns {Promise<Buffer>}
   */
  async image(name, file, background = false) {
    const client = this.clients.get(name);
    if (client.type === "openpaper") throw new HttpError(404, "no_images", "OpenPaper uses current.bmp");
    if (!CLIENT_TYPES[client.type].capabilities.includes("images"))
      throw new HttpError(404, "no_images", `A ${client.type} gets no pictures`);
    if (file === "wedge.png")
      return this.deps.render.renderWedge(this.#renderOptions(name));
    const match = /^(.+)\.png$/.exec(file);
    const parsed = match ? ID.exec(match[1]) : null;
    if (!match || !parsed)
      throw new HttpError(404, "unknown_image", "No such picture");
    const photo = this.deps.album.photos().find((p) => compact(p.guid) === parsed[1]);
    if (!photo) throw new HttpError(404, "unknown_image", "This photo is no longer in the album");
    if (match[1] !== this.#idOf(name, photo.guid))
      throw new HttpError(404, "unknown_image", "This picture was made with other settings; sync again");
    return this.#rendered(name, match[1], photo, background);
  }

  /** @param {string} name */
  /**
   * @param {string} name
   * @param {boolean} [captioned] draw the date even for a frame that draws it itself (the page's preview)
   */
  #renderOptions(name, captioned = false) {
    const client = this.clients.get(name);
    const s = client.settings;
    return {
      width: 800,
      height: 600,
      orientation: Number(s.orientation) || 0,
      fit: s.fit === "smart" || s.fit === "fit" ? s.fit : "fill",
      gamma: Number(s.gamma) || 0.65,
      // A frame that draws captions itself gets the plain photo.
      date: client.captions && !captioned ? "off" : typeof s.date === "string" ? s.date : "month",
      // One of the schema's values (settings are conformed on load and checked on change).
      overlay: typeof s.overlay_style === "string" ? s.overlay_style : "soft",
      locale: "de",
    };
  }

  /**
   * @param {string} name @param {string} id @param {AlbumPhoto} photo @param {boolean} [background]
   * @returns {Promise<Buffer>}
   */
  #rendered(name, id, photo, background = false) {
    const key = `${name}/${id}`;
    const running = this.inflight.get(key);
    if (running) {
      if (!background) promote(running.control, true);
      return running.work;
    }
    /** @type {Control} */
    const control = { background, inkplate: !background, progress() {} };
    const file = join(this.deps.dir, "render", name, `${id}.png`);
    // The id was checked against the settings just now, in the same turn: take
    // the options from that moment, so a change while faces are found cannot
    // put a picture with other settings under this id.
    const client = this.clients.get(name);
    const smart = client.settings.fit === "smart" ? this.#smart(client, photo) : undefined;
    const options = { ...this.#renderOptions(name), number: this.#numberText(name, photo.guid, this.#numbering()) };
    const work = (async () => {
      try {
        return await readFile(file);
      } catch {
        // not rendered yet
      }
      const png = await this.#renderInkplate(photo, { ...options, taken: photo.taken }, smart, control);
      // Shut down meanwhile: hand the picture back, write nothing.
      if (this.stopped) return png;
      const write = (async () => {
        await mkdir(join(this.deps.dir, "render", name), { recursive: true });
        const temp = `${file}.tmp-${process.pid}`;
        await writeFile(temp, png);
        await rename(temp, file);
      })();
      this.writing.add(write);
      try {
        await write;
      } finally {
        this.writing.delete(write);
      }
      return png;
    })();
    this.inflight.set(key, { work, control });
    void work.finally(() => this.inflight.delete(key)).catch(() => {});
    return work;
  }

  /** @param {import("./clients.js").ClientRecord} client @param {AlbumPhoto|undefined} photo @param {ReviewShape} [review] */
  #smart(client, photo, review) {
    return smartInput(client, photo, client.type === "openpaper"
      ? openPaperOrientation(client).buffer : Number(client.settings.orientation ?? 90), review);
  }

  /** Read the effective focus or crop without starting analysis on a probe
   * or a cache miss. Smart inspection can replace a legacy Fill box without
   * changing the file or settings. Unknown geometry cannot confirm an offer.
   * @param {AlbumPhoto} photo @param {SmartInput} [smart] */
  #knownGeometry(photo, smart) {
    const entry = this.faces[photo.guid];
    if (!entry) return;
    if (!smart) {
      if (!entry.source || entry.source === fingerprint(photo)) return { focus: entry.box };
      return;
    }
    if (entry.source !== smart.source || entry.detections?.some(f => f.turns === undefined)) return;
    const saved = entry.decisions?.[`${smart.version}/${smart.aspect}`];
    if (saved) return this.#smartGeometry(saved, smart);
  }

  /** @param {Decision} saved @param {SmartInput} smart */
  #smartGeometry(saved, smart) {
    const decision = applyManual(saved, smart);
    return { crop: decision.mode === "fit" ? null : decision.crop };
  }

  /** @param {AlbumPhoto} photo @param {SmartInput} [smart] @param {Control} [control] */
  async #geometry(photo, smart, control) {
    if (!smart) return { focus: (await this.#faces(photo, undefined, true, control)).box };
    return this.#smartGeometry(await this.#decision(photo, smart, control), smart);
  }

  /** One read retry across detection, cropping and rendering. Keep any completed work.
   * @param {AlbumPhoto} photo @param {Record<string, unknown>} options @param {SmartInput} [smart] @param {Control} [control] */
  async #renderInkplate(photo, options, smart, control) {
    let geometry;
    for (let attempt = 0; ; attempt++) {
      try {
        geometry ??= await this.#geometry(photo, smart, control);
        const png = await this.deps.render.renderEink(photo.file, { ...options, ...geometry }, control);
        this.#warnedReads.delete(photo.guid);
        return png;
      } catch (error) {
        if (/** @type {{code?: string}} */ (error)?.code !== PHOTO_READ_FAILED) throw error;
        if (attempt === 0) continue;
        this.photos.recheck?.(photo.guid);
        if (!this.#warnedReads.has(photo.guid)) {
          this.#warnedReads.add(photo.guid);
          this.deps.logger.warn(`[Frames] rendering ${photo.guid} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        throw new HttpError(503, "photo_unreadable", "This photo's file cannot be read right now. Try again later.");
      }
    }
  }

  /** @param {AlbumPhoto} photo @param {SmartInput} input @param {Control} [control] */
  async #decision(photo, input, control) {
    const entry = await this.#faces(photo, input.source, true, control);
    return this.smartCrops.get(photo, input, entry);
  }

  /** Legacy renders can still use boxes or detections without quarter turns.
   * @param {AlbumPhoto} photo @param {string} [required] @param {boolean} [retry] @param {Control} [parent] @returns {Promise<FaceEntry>} */
  async #faces(photo, required, retry = true, parent) {
    const known = this.faces[photo.guid];
    if (known && !required && !known.source) return known;
    const source = required ?? fingerprint(photo);
    if (known?.source === source && (!required || !known.detections?.some(f => f.turns === undefined))) return known;
    const pending = this.detecting.get(source);
    // Detection can be shared across frames. Forward promotion while a
    // parent is waiting, but never let one parent cancel another's focus.
    const control = pending?.control ?? {
      background: parent?.background ?? false, inkplate: parent?.inkplate, delivery: parent?.delivery, progress() {},
    };
    const work = pending?.work ?? this.#detect(photo, source, control);
    if (!pending) this.detecting.set(source, { work, control });
    else if (!parent?.background) promote(control, parent?.inkplate, parent?.delivery);
    if (parent) parent.promote = () => promote(control, parent.inkplate, parent.delivery);
    let entry;
    try { entry = await work; }
    finally {
      if (parent) delete parent.promote;
      if (!pending) this.detecting.delete(source);
    }
    // A smart inspection and a legacy render can share the same job. Only
    // the former requires an exact source. Retry fill once on replacement.
    if (entry.source !== source) {
      if (required) throw new HttpError(409, "photo_changed", "Photo changed during analysis");
      const fresh = this.photos.photo(photo.guid);
      if (retry && fresh) return this.#faces(fresh, undefined, false, parent);
    }
    return entry;
  }

  /** @param {AlbumPhoto} photo @param {string} source @param {Control} control */
  async #detect(photo, source, control) {
    /** @type {FaceEntry} */
    let entry = { box: null, faces: 0, failed: true };
    try {
      entry = await this.deps.render.focus(photo.file, photo.width, photo.height, control);
      this.faceFailures.delete(source);
    } catch (error) {
      // A render pool that could not run the job (busy, stopped, replaced for
      // another job) says nothing about the photo: the render fails and is
      // tried again later, and nothing is counted. A failure of the detection
      // itself (or this job running too long) counts; after three, the photo
      // is rendered without faces for good.
      // Nor does a file that could not be read just now (PIXD-178).
      if ([POOL_UNAVAILABLE, PHOTO_READ_FAILED].includes(String(/** @type {{code?: string}} */ (error)?.code))) throw error;
      const failures = (this.faceFailures.get(source)?.count ?? 0) + 1;
      this.faceFailures.set(source, { guid: photo.guid, count: failures });
      this.deps.logger.warn(`[Frames] face detection failed for ${photo.guid} (${failures}×): ${error instanceof Error ? error.message : String(error)}`);
      if (failures < 3) throw error;
      this.faceFailures.delete(source);
    }
    // Never repopulate a pruned entry with an in-flight detection.
    if (source !== fingerprint(this.photos.photo(photo.guid))) return entry;
    entry = { ...entry, source };
    this.faces[photo.guid] = entry;
    this.#saveFaces();
    return entry;
  }

  /** What is kept of a sent photo beside its file and its record. @param {string} guid */
  async #forgetPhoto(guid) {
    if (this.faces[guid]) {
      delete this.faces[guid];
      this.#saveFaces();
    }
    for (const [source, failure] of this.faceFailures) if (failure.guid === guid) this.faceFailures.delete(source);
    this.renders.forgetPhoto(guid);
    await this.openpaper.jobs.clear(guid);
  }

  /** Use the full mirror, including hidden and orientation-filtered photos.
   * One fingerprint per cached guid, one write per changed store. */
  #pruneCrops() {
    /** @type {Map<string,string>} */
    const sources = new Map();
    /** @param {string} guid @param {string} [source] */
    const stale = (guid, source) => {
      if (!sources.has(guid)) sources.set(guid, fingerprint(this.photos.photo(guid), true));
      const current = sources.get(guid);
      return current === "missing" || (current !== "unavailable" && source !== undefined && current !== source);
    };
    let changed = false;
    for (const [guid, entry] of Object.entries(this.faces)) {
      if (stale(guid, entry.source)) {
        delete this.faces[guid];
        changed = true;
      }
    }
    if (changed) this.#saveFaces();
    for (const [source, { guid }] of this.faceFailures) {
      if (stale(guid, source)) this.faceFailures.delete(source);
    }
    for (const guid of this.#warnedReads) if (stale(guid)) this.#warnedReads.delete(guid);
    this.clients.pruneCrops(stale);
  }

  #saveFaces() {
    // After stop nothing more is written (the folder may be going away).
    if (this.stopped || this.facesQueued) return;
    // At most one outstanding snapshot and one queued write while scanning an album.
    this.facesQueued = true;
    const save = async () => {
      this.facesQueued = false;
      const text = `${JSON.stringify(this.faces)}\n`;
      const temp = `${this.facesFile}.tmp-${process.pid}`;
      await writeFile(temp, text);
      await rename(temp, this.facesFile);
    };
    // A failed write is logged and the boxes are written again with the next
    // face; it must never become an unhandled rejection (that stops pixdcon).
    this.facesSaving = this.facesSaving.then(save, save).catch((error) =>
      this.deps.logger.warn(`[Frames] writing faces.json failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  /**
   * Render the queued pictures one after the other, in the background,
   * taking turns between frames. Each frame has at most its latest playlist
   * queued; a picture whose settings changed meanwhile answers 404 and is
   * skipped.
   */
  async #warm() {
    if (this.warming) return;
    this.warming = true;
    try {
      while (!this.stopped && this.warmQueue.size) {
        // Each frame's queue is read afresh at its turn: a sync or a settings
        // change may have replaced it while another frame's picture rendered,
        // and only the queue taken from is removed when it runs empty.
        for (const client of [...this.warmQueue.keys()]) {
          const ids = this.warmQueue.get(client);
          if (!ids) continue;
          const id = ids.shift();
          if (ids.length === 0 && this.warmQueue.get(client) === ids) this.warmQueue.delete(client);
          if (id === undefined || this.stopped) continue;
          try {
            await this.image(client, `${id}.png`, true);
          } catch (error) {
            if (!(error instanceof HttpError))
              this.deps.logger.warn(`[Frames] rendering ${client}/${id} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } finally {
      this.warming = false;
    }
  }

  /**
   * Render a frame's current list with its current settings in the
   * background (after a settings change; a sync does it with its new list).
   * Pictures already there are only read.
   * @param {string} name
   */
  prewarm(name) {
    const client = this.clients.get(name);
    if (!CLIENT_TYPES[client.type].capabilities.includes("images") || this.stopped) return;
    if (client.type === "openpaper") { this.openpaper.prewarm(name); return; }
    const numbering = this.#numbering();
    const ids = client.playlist.handed.map((item) => this.#idOf(name, item.guid, numbering));
    if (!ids.length) return;
    this.warmQueue.set(name, ids.slice(0, MAX_WARM_PER_FRAME));
    void this.#warm();
  }

  /** @returns {number} pictures waiting to be rendered ahead (for tests and the page) */
  warmPending() {
    let count = 0;
    for (const ids of this.warmQueue.values()) count += ids.length;
    return count;
  }

  /**
   * Delete rendered pictures a frame's playlist no longer holds.
   *
   * @param {string} name @param {Set<string>} keep image ids
   */
  async #prune(name, keep) {
    const dir = join(this.deps.dir, "render", name);
    let files;
    try {
      files = await readdir(dir);
    } catch {
      return;
    }
    for (const file of files) {
      const id = file.replace(/\.png$/, "");
      if (file.endsWith(".png") && !keep.has(id)) await rm(join(dir, file), { force: true });
    }
  }

  // --- what the page shows and changes ---------------------------------------

  /** Show the iPad's last smart decision without starting detection on overview polls.
   * @param {string} name */
  #tabletPreview(name) {
    const client = this.clients.get(name);
    const id = /** @type {{id?: string}} */ (client.state?.photo)?.id;
    const guid = this.photoGuidOf(id);
    const photo = guid && this.deps.album.photo(guid);
    if (!photo || this.#leftOut(name)(photo.guid)) return null;
    const input = this.#smart(client, photo);
    const entry = this.faces[photo.guid];
    if (entry?.source !== input.source) return null;
    const cached = entry.decisions?.[`${input.version}/${input.aspect}`];
    if (!cached) return null;
    const { image, crop, mode } = applyManual(cached, input);
    return { guid: photo.guid, source: input.source, image, crop, mode };
  }

  /**
   * Everything the frames page shows, with the progress of the album sync,
   * of face finding and of each inkplate's pictures.
   */
  async overview() {
    // The album's list is read once for all of it (#once: whatever is computed below, between its waits, gets this
    // reading).
    const photos = this.deps.album.photos();
    const recent = [...photos]
      .sort((a, b) => b.taken.localeCompare(a.taken) || b.guid.localeCompare(a.guid))
      .slice(0, RECENT_PHOTOS)
      .map((photo) => ({ guid: photo.guid, taken: photo.taken }));
    const inAlbum = new Set(photos.map((photo) => photo.guid));
    let checked = 0;
    let withFaces = 0;
    for (const [guid, entry] of Object.entries(this.faces)) {
      if (!inAlbum.has(guid)) continue;
      checked += 1;
      if (entry.faces > 0) withFaces += 1;
    }
    /** @type {Record<string, {total: number, ready: number, queued: number, showing: Record<string, unknown>|null, next: Record<string, unknown>|null}>} */
    const frames = {};
    const numbering = this.#once(photos, () => this.#numbering());
    for (const [name, client] of this.clients.clients) {
      if (!CLIENT_TYPES[client.type].capabilities.includes("images")) continue;
      if (client.type === "openpaper") {
        await this.openpaper.refreshAspects(name);
        continue;
      }
      const ids = client.playlist.handed.map((item) => this.#idOf(name, item.guid, numbering));
      /** @type {Set<string>} */
      let files = new Set();
      try {
        files = new Set(await readdir(join(this.deps.dir, "render", name)));
      } catch {
        // nothing rendered yet
      }
      const now = this.#once(photos, () => this.showing(name));
      frames[name] = {
        total: ids.length,
        ready: ids.filter((id) => files.has(`${id}.png`)).length,
        queued: this.warmQueue.get(name)?.length ?? 0,
        showing: now.photo
          ? {
              id: this.#idOf(name, now.photo.guid, numbering),
              previewKey: this.#previewKey(name, now.photo.guid, numbering),
              guid: now.photo.guid,
              taken: now.photo.taken,
              estimated: now.estimated,
              confirmedAt: now.confirmedAt,
              nextChangeAt: now.nextChangeAt,
            }
          : null,
        next: this.nextOf(name, numbering, now.photo?.guid ?? null),
      };
    }
    // Read the committed pointers and the client list together, after
    // all asynchronous work. A final delivery write can still roll back.
    // Nothing waits from here on: all of it with the one reading of the album's list.
    return this.#once(photos, () => {
      for (const [name, client] of this.clients.clients) {
        if (client.type !== "openpaper") continue;
        const state = this.clients.beforeOffer.get(client) ?? client;
        const { choice, current, visible, permitted } = this.openpaper.playback(name, state);
        const photo = state.current && permitted.has(state.current.guid)
          ? this.openpaper.photoView(name, state.current.guid) : null;
        const pending = choice ?? (current ? null : this.openpaper.plan(name, null, state, visible).items[0]?.guid);
        const nextChangeAt = this.openpaper.nextAt(name, state.testCard ? this.deps.clock.now() : state.current?.since, state.current?.guid);
        // Not by the pause, which the frame's own view says: the photo itself is to stay (SENT_POLICY.stay).
        const stays = !client.paused && this.openpaper.stays(name, state.current?.guid);
        frames[name] = { total: 0, ready: 0, queued: 0,
          showing: photo ? { ...photo, estimated: false, confirmedAt: null, nextChangeAt, offered: true, ...(stays ? { stays } : {}) } : null,
          // `chosen`: it is the playlist's own choice (made in the page), not the photo that follows by itself.
          next: pending ? { ...this.openpaper.photoView(name, pending), ...(choice ? { chosen: true } : {}) } : null };
      }
      return {
        album: { ...this.deps.album.status(), recent },
        render: { faces: { checked, withFaces, total: photos.length }, frames },
        zone: this.zone,
        types: Object.fromEntries(
          // What each OpenPaper look sets (PIXD-190): the page says what was changed from it, and resets to it. And what
          // becomes of a photo that is sent to one (PIXD-197, SENT_POLICY).
          Object.entries(CLIENT_TYPES).map(([type, spec]) => [type, { label: spec.label, capabilities: spec.capabilities, ...(type === "openpaper" ? { looks: looksView(), sent: this.sent.policy } : {}) }]),
        ),
        clients: this.clients.list().map(client=>client.type==="openpaper" ? {
          ...client,
          render: this.openpaper.renderStatus(client.name),
          comparison: this.renders.comparison(client.name),
          effectiveOrientation: openPaperOrientation(this.clients.get(client.name)),
          orientationFallback: this.openpaper.selection(client.name).fallback,
          skippedPhotos:this.openpaper.skipped(client.name).map(({guid,taken})=>({guid,taken})),
          unreadablePhotos: this.openpaper.selection(client.name).passed,
          cardKey:client.testCard ? `${this.openpaper.comparisonPhoto(client.name) ? "comparison" : "test"}-${this.openpaper.key(client.name,this.openpaper.comparisonPhoto(client.name)??"test-card")}-${client.settingsRev}` : null,
          // What it was handed last and whether it confirmed it (PIXD-219): `showing` is today's render of its photo.
          handed: this.openpaper.handed(client.name),
          // … and what its next timer wake brings, by the decision that wake makes: `render` is the render job, which
          // can be another picture's.
          upcoming: this.openpaper.upcoming(client.name),
        } : client.type === "ipad" ? {
          ...client,
          photoGuid: this.#reportedGuid(client.state),
          ...(this.clients.get(client.name).settings.fit === "smart" ? { smartPreview: this.#tabletPreview(client.name) } : {}),
        } : client),
        pairing: this.clients.pendingPairing(),
        // The left-out photos, newest first: scope "all" or the frame whose own list it is (PIXD-139).
        hidden: this.#hiddenRows(this.clients.hiddenEntries()),
        hiddenRev: this.clients.hidden.rev,
      };
    });
  }

  /**
   * A photo as pixdcon names it, from what a frame or the page sends: a
   * photoGuid (the iPad's photo id), or an inkplate's image id
   * ("<photoGuid without dashes>-<6 hex>"). The album's spelling when it
   * has the photo, else the dashed form in capitals (a photo that left the
   * album stays named the same). null when it is neither.
   *
   * @param {unknown} id
   * @returns {string|null}
   */
  photoGuidOf(id) {
    if (typeof id !== "string") return null;
    const key = this.#keyOf(id);
    return key === null ? null : this.#guidOfKey(key);
  }

  /**
   * A photo's key, in this order: an album photo of that guid (any case);
   * a key left out already (a name keeps its meaning after its photo left
   * the album); an image id of an album photo; what the id says by itself
   * (photoKeyOf: a UUID, a UUID's image id, else the name). An image id of
   * a non-UUID guid counts only as exactly the id this server hands that
   * frame now, so "legacy-abcdef" is the photo of that name unless it is
   * the very id of "legacy" for this frame (codex rounds 2–5 on #77). For
   * iCloud's photoGuids (UUIDs) no id can be read two ways.
   * @param {unknown} id @param {string|null} [frame] the frame that sends it @returns {string|null}
   */
  #keyOf(id, frame = /** @type {string|null} */ (null), album = this.#albumIndex()) {
    if (typeof id !== "string") return null;
    const named = album.byName.get(id.toUpperCase());
    if (named) return keyOfGuid(named.guid);
    // A photo left out already, under this name: the same key, also after it left the album.
    if (/^[A-Za-z0-9_-]{1,80}$/.test(id) && this.clients.isHiddenKey(keyOfGuid(id))) return keyOfGuid(id);
    // An image id this server hands the frame for an album photo now (its photoGuid without dashes, a dash, the 6 hex
    // digits of its render), whatever its guid's shape. A UUID's image id from older settings is read by photoKeyOf.
    const image = /^([A-Za-z0-9_]{1,64})-[0-9a-f]{6}$/.exec(id);
    const drawn = image && frame && CLIENT_TYPES[this.clients.get(frame).type].capabilities.includes("images")
      ? album.byKey.get(image[1].toUpperCase())
      : undefined;
    if (drawn && this.#idOf(/** @type {string} */ (frame), drawn.guid) === id) return keyOfGuid(drawn.guid);
    return photoKeyOf(id);
  }

  /** The album's photos by their guid in capitals and by their key (keyOfGuid), as it stands now: made once for a list of
   * photos, so a list as long as the album is not looked up photo by photo in it.
   * @returns {{byName: Map<string, AlbumPhoto>, byKey: Map<string, AlbumPhoto>}} */
  #albumIndex() {
    /** @type {Map<string, AlbumPhoto>} */
    const byName = new Map();
    /** @type {Map<string, AlbumPhoto>} */
    const byKey = new Map();
    for (const photo of this.#photos()) {
      const [name, key] = [photo.guid.toUpperCase(), keyOfGuid(photo.guid)];
      if (!byName.has(name)) byName.set(name, photo);
      if (!byKey.has(key)) byKey.set(key, photo);
    }
    return { byName, byKey };
  }

  /** @param {string} key a photo's key (photoKeyOf) @returns {string} the album's photoGuid for it, else the dashed form of 32 hex digits, else the key */
  #guidOfKey(key, album = this.#albumIndex()) {
    if (this.clients.legacyGuids.has(key)) return key;
    const known = album.byKey.get(key);
    if (known) return known.guid;
    return /^[0-9A-F]{32}$/.test(key) ? `${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20)}` : key;
  }

  /** @param {string} key a photo's key as the left-out lists have it (clients.js hiddenKey) @returns {string} the album's photoGuid for it, from whichever source the album is, else as #guidOfKey */
  #albumGuid(key, album = this.#albumIndex()) {
    const legacy = this.clients.legacyGuids.get(key);
    return legacy && this.deps.album.photo(legacy) ? legacy : this.#guidOfKey(key, album);
  }

  /**
   * The album photo a frame reports to show, for the page (PIXD-208): also one it names by the id the photo had
   * before the album changed its source (clients.js migrateHidden).
   * @param {any} state the frame's own state @returns {string|null} its guid in the album now, null when the album has none of that id
   */
  #reportedGuid(state) {
    const key = this.#keyOf(state?.photo?.id);
    if (key === null) return null;
    const guid = this.#albumGuid(this.clients.hiddenKey(key));
    return this.deps.album.photo(guid) ? guid : null;
  }

  /** @param {string} name @returns {(guid: string) => boolean} whether this frame leaves the photo out (every frame's list or its own) */
  #leftOut(name) {
    const keys = this.clients.hiddenFor(name);
    return (guid) => keys.has(keyOfGuid(guid));
  }

  /**
   * The left-out lists for a frame that owns its settings (the iPad), in
   * the album's spelling: in its state, sync and command answers (2.3.0).
   * Other frames: nothing (their playlists leave the photos out).
   * @param {string} name
   * @returns {{hidden?: {rev: number, all: string[], device: string[]}}}
   */
  hiddenAnswer(name) {
    const client = this.clients.get(name);
    if (CLIENT_TYPES[client.type].settingsBy !== "frame") return {};
    const lists = this.clients.hiddenLists(name);
    const album = this.#albumIndex();
    const guids = (/** @type {string} */ key) => {
      const legacy = this.clients.legacyGuids.get(key);
      return legacy && client.state?.albumSource !== "photos-shared-album"
        ? [key, legacy] : [this.#guidOfKey(key, album)];
    };
    return { hidden: { rev: lists.rev, all: lists.all.flatMap(guids), device: lists.device.flatMap(guids) } };
  }

  /**
   * POST /api/v2/clients/{name}/hide and /unhide: a frame leaves a photo out
   * (of itself or of every frame) or shows it again. Idempotent; a photo no
   * longer in the album is taken too, so a frame's queue of them drains.
   *
   * @param {string} name @param {unknown} body @param {boolean} show true for /unhide
   * @returns {{ok: true, photo: string, scope: "all"|"device"}}
   * @throws {HttpError} 400 invalid_request
   */
  hideAt(name, body, show) {
    const b = /** @type {any} */ (body);
    const scope = b?.scope;
    if (scope !== "all" && scope !== "device")
      throw new HttpError(400, "invalid_request", 'scope is "device" or "all"');
    const key = this.#keyOf(b?.photo, name);
    if (key === null) throw new HttpError(400, "invalid_request", "photo is a photoGuid or an image id");
    if (show) {
      if (this.clients.unhide(name, key, scope)) this.#logHidden(`${name} shows again`, key, scope === "all" ? "on every frame and itself" : "on itself");
    } else {
      if (this.clients.hide(name, key, scope)) this.#logHidden(`${name} leaves out`, key, scope === "all" ? "of every frame" : "of itself");
    }
    return { ok: true, photo: this.#guidOfKey(key), scope };
  }

  /**
   * POST /api/v2/frames/hidden/set: the page changes what the frames show, in one step (PIXD-212): photos hidden and
   * photos shown again, each on every frame or on the frames named, all or nothing (clients.js changeHidden). Or the
   * step is an Undo: it takes back a step named by its id, exactly (clients.js takeBack).
   *
   * A step is carried out once: a page whose answer got lost asks for it again under the same id and gets the first
   * answer. The last MAX_HIDDEN_STEPS steps are kept for that and for Undo, in memory alone: after a restart, or that
   * many steps later, a step cannot be undone any more, and a repeat is a new step.
   *
   * A step that was worked out from what the lists said (a copy, a swap) names their number (`rev`): it is taken only
   * while they are still that.
   *
   * @param {unknown} body {step, rev?, changes: [{hide, frames: "all"|[name], photos: [photoGuid]}]} | {step, undo: <step id>}
   * @returns {{ok: true, rev: number, changed: string[], kept: string[], hidden: HiddenRow[]}} `changed`: the photos
   *   whose places changed; `kept`: photos an Undo left alone, since they were changed after its step; `hidden`: the
   *   whole list as it is now, like the overview's
   * @throws {HttpError} 400 invalid_request, 404 unknown_client, 409 step_reused | step_unknown | hidden_changed; nothing is changed then
   */
  setHidden(body) {
    const b = /** @type {any} */ (body);
    if (typeof b?.step !== "string" || !STEP_ID.test(b.step))
      throw new HttpError(400, "invalid_request", "step is an id of 8 to 64 letters, digits and dashes");
    if ((b.undo === undefined) === (b.changes === undefined))
      throw new HttpError(400, "invalid_request", "A step has changes, or undo: the id of the step it takes back");
    if (b.rev !== undefined && !Number.isSafeInteger(b.rev)) throw new HttpError(400, "invalid_request", "rev is the number of the hidden lists (hiddenRev)");
    const asked = JSON.stringify([b.changes ?? null, b.undo ?? null, b.rev ?? null]);
    const known = this.#hiddenSteps.get(b.step);
    if (known && known.asked !== asked) throw new HttpError(409, "step_reused", "This step id was used for another request");
    if (known) return known.answer;
    if (b.rev !== undefined && b.rev !== this.clients.hidden.rev)
      throw new HttpError(409, "hidden_changed", "Photos were hidden or shown again meanwhile");
    /** @type {string[]} */
    let kept = [];
    let moves;
    if (b.undo === undefined) moves = this.clients.changeHidden(this.#hiddenChanges(b.changes));
    else {
      const step = this.#hiddenSteps.get(b.undo);
      if (!step) throw new HttpError(409, "step_unknown", "pixdcon no longer knows this step, so it cannot be undone");
      ({ moves, kept } = this.clients.takeBack(step.moves));
    }
    const album = this.#albumIndex();
    const guids = (/** @type {string[]} */ keys) => keys.map((key) => this.#albumGuid(key, album));
    this.#logMoves(b.undo === undefined ? "the page changes" : "the page takes back", moves);
    const answer = { ok: /** @type {const} */ (true), rev: this.clients.hidden.rev, changed: guids(moves.map(({ key }) => key)), kept: guids(kept), hidden: this.#hiddenRows(this.clients.hiddenEntries()) };
    this.#hiddenSteps.set(b.step, { asked, answer, moves });
    if (this.#hiddenSteps.size > MAX_HIDDEN_STEPS) this.#hiddenSteps.delete(this.#hiddenSteps.keys().next().value ?? "");
    return answer;
  }

  /**
   * The changes of a page's step, checked as a whole before anything changes. A photo sent to one frame is no photo
   * of these lists and is refused, in every spelling of its id.
   *
   * @param {unknown} changes
   * @returns {Array<{hide: boolean, frames: string[]|null, keys: string[]}>} as clients.js takes them
   * @throws {HttpError} 400 invalid_request, 404 unknown_client
   */
  #hiddenChanges(changes) {
    const invalid = (/** @type {string} */ why) => new HttpError(400, "invalid_request", why);
    if (!Array.isArray(changes) || !changes.length) throw invalid("changes is a list of {hide, frames, photos}");
    const album = this.#albumIndex();
    let named = 0;
    return changes.map((change) => {
      if (typeof change?.hide !== "boolean") throw invalid("hide is true (hide) or false (show again)");
      const all = change.frames === "all";
      if (!all && (!Array.isArray(change.frames) || !change.frames.length || !change.frames.every((/** @type {unknown} */ name) => typeof name === "string")))
        throw invalid('frames is "all", or a list of frames\' names');
      if (!all) for (const name of change.frames) this.clients.get(name);
      if (!Array.isArray(change.photos) || !change.photos.length) throw invalid("photos is a list of photoGuids");
      named += change.photos.length;
      if (named > MAX_HIDDEN_PHOTOS) throw invalid(`A step names at most ${MAX_HIDDEN_PHOTOS} photos`);
      const keys = change.photos.map((/** @type {unknown} */ photo) => {
        const key = this.#keyOf(photo, null, album);
        if (key === null) throw invalid("photos is a list of photoGuids");
        if (SENT_KEY.test(key)) throw invalid("A photo sent to one frame is not hidden or shown again here: remove it on its frame");
        return key;
      });
      return { hide: change.hide, frames: all ? null : [...change.frames], keys };
    });
  }

  /**
   * Left-out entries as the page gets them: the photo in the album's spelling, where, since when, and the day it
   * was taken (null for a photo no longer in the album). The overview's `hidden`, and a step's.
   *
   * @param {import("./clients.js").HiddenEntry[]} entries
   * @returns {HiddenRow[]}
   */
  #hiddenRows(entries) {
    const album = this.#albumIndex();
    return entries.map(({ key, ...row }) => {
      const guid = this.#albumGuid(key, album);
      return { guid, ...row, taken: this.deps.album.photo(guid)?.taken ?? null };
    });
  }

  /** @returns {Array<{guid: string, taken: string}>} every photo of the album, by the day taken; none without an album */
  albumPhotos() {
    return this.deps.album.photos().map(({ guid, taken }) => ({ guid, taken }));
  }

  /** One line per photo a step of the page changed, where it is hidden now; of a large step the first LOGGED_MOVES.
   * @param {string} who @param {import("./clients.js").HiddenMove[]} moves */
  #logMoves(who, moves) {
    const where = (/** @type {import("./clients.js").HiddenPlace} */ { all, frames }) => (all !== null ? "hidden on every frame" : frames.size ? `hidden on ${[...frames.keys()].join(", ")}` : "shown on every frame");
    for (const { key, now } of moves.slice(0, LOGGED_MOVES)) this.#logHidden(who, key, `to ${where(now)}`);
    if (moves.length > LOGGED_MOVES) this.deps.logger.info(`[Frames] ${who} ${moves.length - LOGGED_MOVES} more photos (rev ${this.clients.hidden.rev})`);
  }

  /**
   * One line per change of the left-out lists (PIXD-144): who, the photo in the album's spelling, where, the new
   * rev. A repeat that changes nothing says nothing.
   * @param {string} who @param {string} key @param {string} where
   */
  #logHidden(who, key, where) {
    this.deps.logger.info(`[Frames] ${who} ${this.#guidOfKey(key)} ${where} (rev ${this.clients.hidden.rev})`);
  }

  /** @param {unknown} url @param {unknown} [source] */
  async setAlbum(url, source) {
    if (url !== null && typeof url !== "string")
      throw new HttpError(400, "invalid_request", "url is the album's web link or null");
    try {
      await this.deps.album.setSource(url, source);
    } catch (error) {
      throw new HttpError(400, "invalid_album_link", error instanceof Error ? error.message : String(error));
    }
    if (url) void this.deps.album.syncNow();
  }

  /** @param {string} name @param {ReviewShape} [review] */
  async availablePhotos(name, review) {
    const client = this.clients.get(name);
    if (client.type === "openpaper") {
      await this.openpaper.refreshAspects(name);
      return this.openpaper.selection(name, review).photos;
    }
    const hidden = this.#leftOut(name);
    return this.deps.album.photos().filter(p => !hidden(p.guid));
  }

  /**
   * Why a photo that is not hidden on a frame is not offered for it (`availablePhotos`), by its guid: OpenPaper could
   * not read it ("unreadable": its file, or its picture), or it is in another format than the frame hangs in
   * ("format"). Other frames take every photo.
   * @param {string} name @param {ReviewShape} [review] @returns {Record<string, "unreadable"|"format">}
   */
  excludedPhotos(name, review) {
    if (this.clients.get(name).type !== "openpaper") return {};
    const { all, open, photos } = this.openpaper.selection(name, review);
    const guids = (/** @type {AlbumPhoto[]} */ of) => new Set(of.map((photo) => photo.guid));
    const [permitted, readable, offered] = [guids(all), guids(open), guids(photos)];
    const hidden = this.#leftOut(name);
    /** @type {Record<string, "unreadable"|"format">} */
    const why = {};
    for (const { guid } of this.deps.album.photos())
      if (!offered.has(guid) && !hidden(guid)) why[guid] = permitted.has(guid) && readable.has(guid) ? "format" : "unreadable";
    return why;
  }

  /** One photo per request so a cold album cannot block a wake behind hundreds
   * of detections. Writes require the exact source and aspect the editor saw.
   * @param {string} name @param {string} guid @param {Record<string,unknown>} [edit] @param {ReviewShape} [review] */
  async crop(name, guid, edit, review) {
    const client = this.clients.get(name);
    const photo = this.photos.photo(guid) ?? this.deps.album.photos().find(p => keyOfGuid(p.guid) === keyOfGuid(guid));
    if (!photo || (photo.frame !== undefined && photo.frame !== name) || this.#leftOut(name)(photo.guid))
      throw new HttpError(404, "unknown_photo", "No such photo for this frame");
    const input = this.#smart(client, photo, review);
    let decision;
    try {
      decision = await this.#decision(photo, input);
    } catch (error) {
      // Nothing is stored for a file that cannot be read now, so there is no
      // decision to hand out: say that asking again helps (PIXD-178).
      if (/** @type {{code?: string}} */ (error)?.code !== PHOTO_READ_FAILED) throw error;
      this.photos.recheck?.(photo.guid);
      throw new HttpError(503, "photo_unreadable", "This photo's file cannot be read right now. Try again later.");
    }
    const latest = this.#smart(this.clients.get(name), this.photos.photo(photo.guid), review);
    if (client !== this.clients.get(name) || this.#leftOut(name)(photo.guid) || latest.source !== input.source || latest.aspect !== input.aspect ||
        (edit && (edit.source !== input.source || edit.aspect !== input.aspect)))
      throw new HttpError(409, "photo_changed", "Photo or frame shape changed. Reopen Smart fill.");
    if (edit) {
      const crop = manualRect(edit.crop, decision.image, input.shape);
      if (!crop && edit.crop !== null)
        throw new HttpError(400, "invalid_crop", "Use an in-bounds rectangle of the frame aspect or null");
      this.clients.setCrop(name, input, crop);
      latest.manual = crop;
    }
    return { guid: photo.guid, version: input.version, source: input.source, aspect: latest.aspect, shape: latest.shape, ...applyManual(decision, latest) };
  }

  /** A JPEG of a photo, for the page: small (a tile) or large (the gallery's view of one photo, PIXD-212).
   * @param {string} guid @param {string|null} [source] refuse another version (fingerprint) @param {boolean} [large] */
  async thumbnail(guid, source = null, large = false) {
    const photo = this.photos.photo(guid) ??
      this.deps.album.photos().find((p) => compact(p.guid) === compact(guid));
    if (!photo) throw new HttpError(404, "unknown_photo", "No such photo in the album");
    // A crop is for one version of a photo: asked for that one, another is refused, also one that came meanwhile.
    const version = () => {
      const now = this.photos.photo(photo.guid);
      if (source !== null && now && fingerprint(now) !== source) throw new HttpError(409, "photo_changed", "The photo is another version now");
    };
    version();
    const bytes = await this.deps.render.thumbnail(photo.file, large ? 1280 : 320);
    version();
    if (photo.frame !== undefined && !this.photos.photo(photo.guid)) throw new HttpError(404, "unknown_photo", "This photo was removed");
    return bytes;
  }

  /**
   * The photo an inkplate shows now. The frame reports it when it syncs
   * (once a day; `showing`, the picture on its screen after that wake-up,
   * with `shown_at`, when it went up); in between it steps through the list
   * it was handed on its own (framePosition) without telling anybody. So:
   * the photo it reported, stepped on by its rule from `shown_at` (or from
   * the sync, for a firmware that does not send it); `estimated` once a step
   * was taken. The list is the one handed at that sync, from its start
   * after the reported photo, round and round.
   *
   * @param {string} name
   * @returns {{photo: AlbumPhoto|null, estimated: boolean, confirmedAt: number|null, nextChangeAt: number|null}}
   */
  showing(name) {
    const client = this.clients.get(name);
    const photos = this.#photos();
    const byCompact = new Map(photos.map((p) => [compact(p.guid), p]));
    const byGuid = new Map(photos.map((p) => [p.guid, p]));
    const state = /** @type {any} */ (client.state);
    const reportedId = String(state?.photo?.id ?? "").split("-")[0];
    const reported = byCompact.get(reportedId) ?? null;
    // The list as the frame holds it: photos removed from the album since
    // stay in it (the frame keeps them on its card and steps through them),
    // the reported one too, so it is found by id, not through the album.
    const handed = client.playlist.handed;
    const shownAt = Number(state?.photo?.shownAt) || client.lastSyncAt;
    const schedule = client.playlist.schedule ?? {
      intervalMin: Number(client.settings.interval_min) || 60,
      night: /** @type {any} */ (client.settings.night) ?? null,
    };
    let steps = 0;
    /** @type {number|null} */
    let nextChangeAt = null;
    // Not followed (no time to count from, or silent for too long): unknown.
    let lost = !shownAt;
    if (shownAt) {
      const position = framePosition({
        shownAt,
        now: this.deps.clock.now(),
        intervalMin: schedule.intervalMin,
        night: schedule.night,
        tz: this.zone,
      });
      steps = position.steps;
      nextChangeAt = position.nextAt;
      lost = position.nextAt === null;
      // Paused (PIXD-193): the list is one picture. On it, the frame has nothing to step to; once it is there (it
      // reported it, or a change was due since) no further change is due.
      if (client.playlist.paused === true && handed.length === 1) {
        const there = reported?.guid === handed[0].guid;
        if (there || steps > 0) nextChangeAt = null;
        if (there) steps = 0;
      }
    }
    /** @type {AlbumPhoto|null} */
    let photo = steps === 0 ? reported : null;
    if (!photo && handed.length) {
      // Where the frame is: the reported photo's place plus the steps. A
      // reported photo the list does not hold steps on to the list's first;
      // with no report at all the frame showed the first after the sync.
      const from = reportedId ? handed.findIndex((item) => compact(item.guid) === reportedId) : -1;
      const at = (from >= 0 ? from + steps : reportedId ? Math.max(0, steps - 1) : steps) % handed.length;
      // A photo gone from the album cannot be drawn: the next one that is still there.
      for (let k = 0; k < handed.length && !photo; k++) {
        photo = byGuid.get(handed[(at + k) % handed.length].guid) ?? null;
      }
    }
    // Confirmed only right after a report that names a photo of the album,
    // before the first step; anything else (a step, even round the whole
    // list back to it) is worked out. Between a sync and the state report
    // that ends that wake-up the frame may already show another picture (a
    // due change, or new settings), so a report older than the sync confirms
    // nothing either.
    const stale = client.lastSyncAt !== null && client.stateAfterSync !== true;
    const estimated = lost || stale || steps > 0 || !reported || photo !== reported;
    if (!photo) {
      photo = photos[0] ?? null;
    }
    // When the frame last said itself what it shows (a state report), or null.
    return { photo, estimated, confirmedAt: client.lastStateAt ?? null, nextChangeAt };
  }

  /**
   * The key the page asks for a preview with: it changes when the picture
   * does (its id), and for a frame that draws captions itself also with what
   * it draws (the id does not change with them).
   * @param {string} name @param {string} guid @param {Map<string, number>} numbering
   */
  #previewKey(name, guid, numbering) {
    const client = this.clients.get(name);
    const id = this.#idOf(name, guid, numbering);
    if (!client.captions) return id;
    const hidden = /** @type {any} */ (client.state)?.marksHidden === true;
    const drawn = JSON.stringify([client.settings.date, client.settings.overlay_style, this.#numberText(name, guid, numbering, true), hidden]);
    return `${id}-${createHash("sha1").update(drawn).digest("hex").slice(0, 6)}`;
  }

  /**
   * An inkplate's photos in the order it steps through them: oldest first,
   * or, shuffled, the list it was handed (photos not in it after it, oldest
   * first).
   * @param {string} name @param {string|null} from @returns {string[]} guids
   */
  #orderOf(name, from) {
    const client = this.clients.get(name);
    const byDate = [...this.#numbering().keys()];
    if (client.settings.order !== "random") return byDate;
    const inAlbum = new Set(byDate);
    // Pausing shortens the list on the device to one picture. Its round
    // still has the neighbours that Previous, Next and Resume should use.
    const p = client.playlist;
    if (p.paused) return buildPlaylist(this.#round(name, from)).state.rounds[0] ?? [];
    const order = p.handed.map((item) => item.guid).filter((guid) => inAlbum.has(guid));
    const listed = new Set(order);
    return [...order, ...byDate.filter((guid) => !listed.has(guid))];
  }

  /**
   * The photo chosen in the page to come next on an inkplate, for the page:
   * null when it follows its own order.
   * @param {string} name @param {Map<string, number>} [numbering] @param {string|null} [shown] the photo it shows now (estimated)
   */
  nextOf(name, numbering = this.#numbering(), shown = this.showing(name).photo?.guid ?? null) {
    const client = this.clients.get(name);
    const guid = client.playlist.next;
    const photo = guid ? this.deps.album.photo(guid) : null;
    // A choice left out of the frame since: its sync would not hand it out, so it is not to come.
    if (!guid || !photo || this.#leftOut(name)(guid)) return null;
    // Handed, and by its schedule the frame has moved on from the photo it
    // showed then: the chosen photo is up (the estimate says so), no longer
    // to come. It still holds for a sync until the frame says so itself.
    if (client.playlist.nextHanded && client.playlist.nextFrom && shown && shown !== client.playlist.nextFrom) return null;
    return {
      guid,
      id: this.#idOf(name, guid, numbering),
      previewKey: this.#previewKey(name, guid, numbering),
      taken: photo.taken,
      index: numbering.get(guid) ?? 0,
      // Went out with a sync already: it comes at the frame's next change.
      handed: client.playlist.nextHanded === true,
    };
  }

  /**
   * Choose the photo an inkplate shows next: a step through its order from
   * the photo chosen so far (or from the one it shows now), or a photo; null
   * goes back to its own order. Choosing the photo it shows now is the same.
   * It goes out with the next sync (03:30, or a long press: then it comes at
   * once).
   * @param {string} name @param {{step?: unknown, photo?: unknown}} body
   */
  chooseNext(name, body) {
    const client = this.clients.get(name);
    if (client.type === "openpaper") {
      const next = this.openpaper.choose(name, body);
      this.sent.sweep(name);
      return next;
    }
    if (!CLIENT_TYPES[client.type].capabilities.includes("images"))
      throw new HttpError(404, "no_images", `A ${client.type} steps through its photos itself`);
    const now = this.showing(name).photo?.guid ?? null;
    /** @type {string|null} */
    let guid;
    if (body.photo === null) guid = null;
    else if (typeof body.photo === "string") {
      const wanted = body.photo;
      const photo = this.deps.album.photo(wanted) ?? this.deps.album.photos().find((p) => compact(p.guid) === compact(wanted));
      if (!photo) throw new HttpError(404, "unknown_photo", "No such photo in the album");
      if (this.#leftOut(name)(photo.guid))
        throw new HttpError(409, "left_out", "This photo is left out of this frame; show it again first");
      guid = photo.guid;
    } else if (body.step === 1 || body.step === -1) {
      // From the choice the page shows (a choice that is up already is not shown), else from the photo shown now,
      // also when that one is left out (its place in the whole order); the step skips what the frame leaves out.
      const from = this.nextOf(name)?.guid ?? now;
      if (body.step === 1 && client.playlist.paused && client.settings.order === "random") {
        guid = buildPlaylist({ ...this.#round(name, from), count: 1 }).items[0]?.guid ?? null;
      } else {
        const full = this.#orderOf(name, from);
        const at = from ? full.indexOf(from) : -1;
        const left = this.#leftOut(name);
        guid = null;
        for (let k = 1; k <= full.length && guid === null; k += 1) {
          const candidate = full[(((at < 0 ? (body.step === 1 ? -1 : 0) : at) + body.step * k) % full.length + full.length) % full.length];
          if (!left(candidate)) guid = candidate;
        }
      }
      if (guid === null) throw new HttpError(503, "not_ready", "The album has no photos yet");
    } else throw new HttpError(400, "invalid_choice", "Send step 1 or -1, or photo: a photo's guid (null: the frame's own order)");
    this.clients.chooseNext(name, guid === now ? null : guid);
    return this.nextOf(name);
  }

  /**
   * The picture an inkplate shows now (showing: reported, or estimated from
   * its schedule), or a photo of the album (the one chosen to come next),
   * rendered with its current settings, for the page.
   *
   * `hangs` is the way the page will turn the picture. It is held against the settings the picture is made with, in
   * the turn they are read, so the picture is for that way whatever the frame does while it is drawn.
   *
   * @param {string} name @param {string|null} [guid] @param {string|null} [hangs] refuse a picture for another way
   */
  async preview(name, guid = null, hangs = null) {
    const client = this.clients.get(name);
    if (client.type === "openpaper") return this.openpaper.preview(name, guid, hangs);
    if (!CLIENT_TYPES[client.type].capabilities.includes("images"))
      throw new HttpError(404, "no_images", `A ${client.type} gets no pictures`);
    const photo = guid ? this.deps.album.photo(guid) : this.showing(name).photo;
    if (guid && !photo) throw new HttpError(404, "unknown_photo", "No such photo in the album");
    if (!photo) throw new HttpError(503, "not_ready", "The album has no photos yet");
    if (hangs !== null && hangs !== String(this.#renderOptions(name).orientation)) throw new HttpError(409, "turned", "The frame hangs another way now");
    if (!client.captions) return this.#rendered(name, this.#idOf(name, photo.guid), photo);
    // The frame draws date and number on the plain picture; the page shows
    // the picture as the frame does, drawn here in the same style (the last
    // few are kept per frame: the page asks for the one shown on every
    // refresh, and steps back and forth through the next ones).
    const options = {
      ...this.#renderOptions(name, true),
      number: this.#numberText(name, photo.guid, this.#numbering(), true),
      taken: photo.taken,
    };
    // Marks hidden at the frame ("Anzeige" in its menu): no date, no number.
    if (/** @type {any} */ (client.state)?.marksHidden === true) {
      options.date = "off";
      options.number = "";
    }
    const smart = options.fit === "smart" ? this.#smart(client, photo) : undefined;
    const key = `${photo.guid}|${JSON.stringify(options)}|${JSON.stringify(smart)}`;
    const kept = this.previews.get(name) ?? [];
    const hit = kept.find((entry) => entry.key === key);
    if (hit) return hit.png;
    const png = await this.#renderInkplate(photo, options, smart);
    this.previews.set(name, [{ key, png }, ...kept.filter((entry) => entry.key !== key)].slice(0, PREVIEWS_KEPT));
    return png;
  }
}
