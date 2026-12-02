/**
 * Photo frames service: the album mirror, face boxes, rendered pictures,
 * playlists and the frame clients, behind one object the routes use
 * (PIXD-136; contract: PAIMOS knowledge `guideline photo-frame-client-api`).
 *
 * Data directory (<dataDir>/frames, on hsb1 inside the writable /data mount):
 *   album/            the album mirror (album.js): source.json, index.json, photos/
 *   clients.json      frames, settings, pairing (clients.js)
 *   faces.json        face boxes per photo guid, computed once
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
import { FrameClients } from "./clients.js";
import {
  buildPlaylist,
  nextLocalTime,
  playlistLength,
  posixTz,
  serverZone,
} from "./playlist.js";
import { CLIENT_TYPES } from "./schema.js";

/** Bump when the renderer's output changes for the same settings: every image id changes. */
export const RENDER_VERSION = 1;
const IPAD_SYNC_S = 60;
const ID = /^([0-9A-Fa-f]{32}|[A-Za-z0-9_]{1,33})-([0-9a-f]{6})$/;

/** @typedef {import("../types.js").Clock} Clock */
/** @typedef {import("../types.js").Logger} Logger */
/** @typedef {{x: number, y: number, w: number, h: number}} Box */
/** @typedef {{guid: string, taken: string, width: number, height: number, file: string, bytes: number}} AlbumPhoto */

/**
 * @typedef {object} AlbumLike what album.js AlbumSync offers
 * @property {(url: string|null) => void|Promise<void>} setSource
 * @property {() => boolean} hasSource
 * @property {() => Promise<{ok: boolean, photos: number, added: number, removed: number, error?: string}>} syncNow
 * @property {() => void} start
 * @property {() => void|Promise<void>} stop
 * @property {() => AlbumPhoto[]} photos
 * @property {(guid: string) => AlbumPhoto|undefined} photo
 * @property {() => Record<string, unknown>} status
 */

/**
 * @typedef {object} RenderLike what faces.js and eink.js offer
 * @property {(input: Buffer|string, options: Record<string, unknown>) => Promise<Buffer>} renderEink
 * @property {(options: Record<string, unknown>) => Promise<Buffer>} renderWedge
 * @property {(input: Buffer|string) => Promise<Array<Box & {score: number}>>} detectFaces
 * @property {(faces: Array<Box & {score: number}>, width: number, height: number) => Box|null} focusBox
 * @property {(input: Buffer|string, width: number) => Promise<Buffer>} thumbnail JPEG for the page
 */

/** @param {string} guid */
const compact = (guid) => guid.replace(/-/g, "");

export class FramesService {
  /**
   * @param {{dir: string, clock: Clock, logger: Logger, album: AlbumLike, render: RenderLike, zone?: string}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.zone = deps.zone ?? serverZone();
    this.clients = new FrameClients({ dir: deps.dir, clock: deps.clock, logger: deps.logger });
    this.facesFile = join(deps.dir, "faces.json");
    /** @type {Record<string, {box: Box|null, faces: number}>} */
    this.faces = {};
    /** @type {Map<string, Promise<Buffer>>} */
    this.inflight = new Map();
    /** @type {Array<{client: string, id: string}>} */
    this.warmQueue = [];
    this.warming = false;
    this.stopped = false;
    /** @type {Promise<void>} */
    this.facesSaving = Promise.resolve();
  }

  async start() {
    await mkdir(join(this.deps.dir, "render"), { recursive: true });
    await this.clients.load();
    try {
      this.faces = JSON.parse(await readFile(this.facesFile, "utf8"));
    } catch {
      this.faces = {};
    }
    this.deps.album.start();
  }

  async stop() {
    this.stopped = true;
    this.warmQueue.length = 0;
    await this.deps.album.stop();
    await this.clients.stop();
    await Promise.allSettled([...this.inflight.values()]);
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
    return {
      api: 1,
      now: this.#seconds(now),
      tz: posixTz(this.zone),
      tz_name: this.zone,
      settings: client.settings,
      settings_rev: client.rev,
      next_sync_in: Math.max(5, this.#seconds(nextSyncAt - now)),
      next_sync_at: this.#seconds(nextSyncAt),
    };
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
    if (Object.keys(reported).length) this.clients.report(name, reported);
    this.clients.synced(name);
    const answer = this.answer(name);
    if (!CLIENT_TYPES[client.type].capabilities.includes("images")) return answer;
    return { ...answer, images: this.#playlist(name, answer.next_sync_at * 1000) };
  }

  /**
   * The playlist of an inkplate, from the photo after the one it showed last.
   *
   * @param {string} name
   * @param {number} nextSyncAt epoch ms
   */
  #playlist(name, nextSyncAt) {
    const client = this.clients.get(name);
    const photos = this.deps.album.photos();
    const byCompact = new Map(photos.map((photo) => [compact(photo.guid), photo]));
    const shown = String(/** @type {any} */ (client.state?.photo)?.id ?? "");
    const shownGuid =
      byCompact.get(shown.split("-")[0])?.guid ??
      photos.find((photo) => photo.guid === shown)?.guid ??
      null;
    const seed =
      client.playlist.handed.find((item) => item.guid === shownGuid)?.seed ??
      client.playlist.seed;
    const count = playlistLength({
      now: this.deps.clock.now(),
      nextSyncAt,
      intervalMin: Number(client.settings.interval_min) || 60,
      night: /** @type {any} */ (client.settings.night) ?? null,
      tz: this.zone,
    });
    const items = buildPlaylist({
      photos,
      order: client.settings.order === "random" ? "random" : "date",
      seed,
      lastShown: shownGuid,
      count,
    });
    this.clients.rememberPlaylist(name, {
      seed: items[0]?.seed ?? seed,
      handed: items.map(({ guid, seed: itemSeed }) => ({ guid, seed: itemSeed })),
    });
    const key = this.renderKey(name);
    const images = items.map((item) => {
      const id = `${compact(item.guid)}-${key}`;
      return {
        id,
        url: `/api/v2/clients/${name}/images/${id}.png`,
        taken: item.taken,
      };
    });
    void this.#prune(name, new Set(images.map((image) => image.id)));
    for (const image of images) this.warmQueue.push({ client: name, id: image.id });
    void this.#warm();
    return images;
  }

  /** 6 hex digits of the settings the renderer reads. @param {string} name */
  renderKey(name) {
    const client = this.clients.get(name);
    const values = CLIENT_TYPES[client.type].renderKeys.map((key) => client.settings[key]);
    return createHash("sha1")
      .update(JSON.stringify([RENDER_VERSION, values]))
      .digest("hex")
      .slice(0, 6);
  }

  /**
   * A rendered picture of a frame's playlist, or its calibration wedge.
   *
   * @param {string} name
   * @param {string} file "<id>.png" or "wedge.png"
   * @returns {Promise<Buffer>}
   */
  async image(name, file) {
    const client = this.clients.get(name);
    if (!CLIENT_TYPES[client.type].capabilities.includes("images"))
      throw new HttpError(404, "no_images", `A ${client.type} gets no pictures`);
    if (file === "wedge.png")
      return this.deps.render.renderWedge(this.#renderOptions(name));
    const match = /^(.+)\.png$/.exec(file);
    const parsed = match ? ID.exec(match[1]) : null;
    if (!match || !parsed)
      throw new HttpError(404, "unknown_image", "No such picture");
    if (parsed[2] !== this.renderKey(name))
      throw new HttpError(404, "unknown_image", "This picture was made with other settings; sync again");
    const photo = this.deps.album.photos().find((p) => compact(p.guid) === parsed[1]);
    if (!photo) throw new HttpError(404, "unknown_image", "This photo is no longer in the album");
    return this.#rendered(name, match[1], photo);
  }

  /** @param {string} name */
  #renderOptions(name) {
    const s = this.clients.get(name).settings;
    return {
      width: 800,
      height: 600,
      orientation: Number(s.orientation) || 0,
      fit: s.fit === "fit" ? "fit" : "fill",
      gamma: Number(s.gamma) || 0.65,
      date: typeof s.date === "string" ? s.date : "month",
      locale: "de",
    };
  }

  /**
   * @param {string} name @param {string} id @param {AlbumPhoto} photo
   * @returns {Promise<Buffer>}
   */
  #rendered(name, id, photo) {
    const key = `${name}/${id}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const file = join(this.deps.dir, "render", name, `${id}.png`);
    const work = (async () => {
      try {
        return await readFile(file);
      } catch {
        // not rendered yet
      }
      const focus = await this.#focus(photo);
      const png = await this.deps.render.renderEink(photo.file, {
        ...this.#renderOptions(name),
        focus,
        taken: photo.taken,
      });
      await mkdir(join(this.deps.dir, "render", name), { recursive: true });
      const temp = `${file}.tmp-${process.pid}`;
      await writeFile(temp, png);
      await rename(temp, file);
      return png;
    })();
    this.inflight.set(key, work);
    void work.finally(() => this.inflight.delete(key)).catch(() => {});
    return work;
  }

  /** The face box of a photo, computed once. @param {AlbumPhoto} photo */
  async #focus(photo) {
    const known = this.faces[photo.guid];
    if (known) return known.box;
    let entry = { box: /** @type {Box|null} */ (null), faces: 0 };
    try {
      const faces = await this.deps.render.detectFaces(photo.file);
      entry = { box: this.deps.render.focusBox(faces, photo.width, photo.height), faces: faces.length };
    } catch (error) {
      this.deps.logger.warn(`[Frames] face detection failed for ${photo.guid}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.faces[photo.guid] = entry;
    const text = `${JSON.stringify(this.faces)}\n`;
    const save = async () => {
      const temp = `${this.facesFile}.tmp-${process.pid}`;
      await writeFile(temp, text);
      await rename(temp, this.facesFile);
    };
    this.facesSaving = this.facesSaving.then(save, save);
    return entry.box;
  }

  /** Render the queued pictures one after the other, in the background. */
  async #warm() {
    if (this.warming) return;
    this.warming = true;
    try {
      while (!this.stopped && this.warmQueue.length) {
        const next = /** @type {{client: string, id: string}} */ (this.warmQueue.shift());
        try {
          await this.image(next.client, `${next.id}.png`);
        } catch (error) {
          if (!(error instanceof HttpError))
            this.deps.logger.warn(`[Frames] rendering ${next.client}/${next.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      this.warming = false;
    }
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

  /** Everything the frames page shows. */
  overview() {
    return {
      album: this.deps.album.status(),
      zone: this.zone,
      types: Object.fromEntries(
        Object.entries(CLIENT_TYPES).map(([type, spec]) => [type, { label: spec.label, capabilities: spec.capabilities }]),
      ),
      clients: this.clients.list(),
      pairing: this.clients.pendingPairing(),
    };
  }

  /** @param {unknown} url */
  async setAlbum(url) {
    if (url !== null && typeof url !== "string")
      throw new HttpError(400, "invalid_request", "url is the album's web link or null");
    try {
      await this.deps.album.setSource(url);
    } catch (error) {
      throw new HttpError(400, "invalid_album_link", error instanceof Error ? error.message : String(error));
    }
    if (url) void this.deps.album.syncNow();
  }

  /** A small JPEG of an album photo, for the page. @param {string} guid */
  async thumbnail(guid) {
    const photo = this.deps.album.photo(guid) ??
      this.deps.album.photos().find((p) => compact(p.guid) === compact(guid));
    if (!photo) throw new HttpError(404, "unknown_photo", "No such photo in the album");
    return this.deps.render.thumbnail(photo.file, 320);
  }

  /**
   * The picture an inkplate shows now (or would show first), rendered with
   * its current settings, for the page.
   *
   * @param {string} name
   */
  async preview(name) {
    const client = this.clients.get(name);
    if (!CLIENT_TYPES[client.type].capabilities.includes("images"))
      throw new HttpError(404, "no_images", `A ${client.type} gets no pictures`);
    const photos = this.deps.album.photos();
    const shown = String(/** @type {any} */ (client.state?.photo)?.id ?? "").split("-")[0];
    const photo =
      photos.find((p) => compact(p.guid) === shown) ??
      photos.find((p) => p.guid === client.playlist.handed[0]?.guid) ??
      photos[0];
    if (!photo) throw new HttpError(503, "not_ready", "The album has no photos yet");
    return this.#rendered(name, `${compact(photo.guid)}-${this.renderKey(name)}`, photo);
  }
}
