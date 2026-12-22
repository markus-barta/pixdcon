/**
 * Frame clients: who may fetch, with which settings, which commands wait for
 * them, and how they stand (PIXD-136; contract: PAIMOS knowledge
 * `guideline photo-frame-client-api`).
 *
 * State lives in one file, <dir>/clients.json, written atomically (temporary
 * file, then rename). It holds no token, only sha256(token). Config.json is
 * not touched: frames are added by pairing in the page, not by editing the
 * config, and their settings change often (the iPad reports every change).
 *
 * Pairing: a frame makes up its own token and a 6-digit code, shows the code
 * and calls pair with the token as Bearer. The request waits (at most 5, 15
 * min each) until someone accepts it in the page with the same code; then
 * the token's hash becomes the client's. No person copies a token.
 *
 * Settings belong to one side (Markus's decision, Desk fe648c5c, contract 2.0):
 *  - server-owned (inkplate): kept here, changed in the page, handed to the
 *    frame with every sync; settings_rev rises with each change
 *  - frame-owned (ipad): the frame reports them in every state and those
 *    values are the truth; a change in the page goes to the frame as a
 *    `set` command, and `lastSet` says whether it arrived
 *
 * Commands (types with the "commands" capability): ids "c<n>", rising per
 * client; delivered until the frame lists them in `done`; dropped after 30 s.
 * One long poll per client: a new one ends the waiting one with no commands.
 * Each step logs one info line (PIXD-154): queued, done after <s> (a set's
 * ignored keys with it), expired, or dropped from a full queue; a set's
 * setting keys, never its values.
 *
 * Pause (PIXD-193): an e-paper frame's slideshow is pixdcon's, so the page
 * pauses it here (`paused`, in clients.json: a restart keeps it; a file
 * without it is not paused). While it is on nothing advances on its own:
 * OpenPaper's timer wakes keep their picture (openpaper.js), an Inkplate's
 * sync hands only the picture it shows (service.js). What a person does
 * (Next, Previous, a choice, a look, a setting, a button on the frame) goes
 * out as ever, and the frame wakes as often as before. It is no night pause
 * and no test mode: those are settings and a mode of their own, and each
 * works the same with it on.
 *
 * Owner: frames worker.
 */

import { LOOKS, PRESETS_REV, followPresets, picturePatch } from "./looks.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "../core/errors.js";
import { FramePower } from "./power.js";
import {
  CLIENT_TYPES,
  checkValue,
  conform,
  defaultsOf,
  isClientType,
  schemaFor,
} from "./schema.js";

export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CODE = /^\d{6}$/;
const MAX_PENDING = 5;
const PAIRING_TTL_MS = 15 * 60_000;
export const COMMAND_TTL_MS = 30_000;
const MAX_COMMANDS = 16;
/** A frame's own word (a command name, a setting key) as a log line may carry it: anything else is "?". @param {string} word */
const logWord = (word) => (/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(word) ? word : "?");
const STATE_SAVE_MS = 30_000;
const SAVE_MS = 200;
export const OPENPAPER_TEST_SLEEP_SECONDS = 60;
export const OPENPAPER_TEST_IDLE_MS = 15 * 60_000;
// Provisional: above every reading seen so far (6.756 V on USB, 2026-12-18),
// so any battery wake with fresh voltage ends test mode until PIXD-185's
// real-frame measurement replaces this with the measured threshold.
export const OPENPAPER_TEST_MIN_MILLIVOLTS = 9000;

/** @typedef {import("../types.js").Clock} Clock */
/** @typedef {import("../types.js").Logger} Logger */
/** @typedef {import("./schema.js").ClientTypeName} ClientTypeName */
/** @typedef {{kind:"photo"|"card"|"comparison", guid:string|null}} PictureTarget */
/** @typedef {{etag:string, pictureRevision:number, hiddenRev:number, key?:string, geometry?:string, upgrade?:boolean, validatedAt?:number}} PictureOffer */
/** A left-out photo, by its key, with where it is left out (every frame, or one frame by its name) and since when.
 * @typedef {{key: string, scope: "all"|"frame", frame: string|null, at: number}} HiddenEntry */
/** Where one photo is left out: of every frame (since when, null when it is not), and of which frames by their own lists.
 * @typedef {{all: number|null, frames: Map<string, number>}} HiddenPlace */
/** What a frame lost when a photo was hidden: the choice of it to come next, or the comparison of it; and the number of
 * the last decision made for that frame until then (`decided`). Of a choice also how far it had come: in which
 * playlist, whether the frame was handed it, and where the playlist goes on after it (`way`); and how many
 * reports of a photo had come until then, from any frame (`said`).
 * @typedef {{name: string, kind: "choice"|"comparison", guid: string, decided: number, said: number, playlist: Playback["playlist"], way: ChoiceWay}} PlayMove */
/** @typedef {Pick<Playback["playlist"], "next"|"nextHanded"|"nextFrom"|"nextHandedAt"|"beforeChoice"|"resume">} ChoiceWay */
/** One photo whose places a change moved: where it was left out, where it is now, the number of that move (a later one
 * has another), and the frames that lost a choice or a comparison of it.
 * @typedef {{key: string, was: HiddenPlace, now: HiddenPlace, tick: number, plays: PlayMove[]}} HiddenMove */
/** @typedef {{id:number, kind:string, at:number, etag:string|null, sentAt?:number|null, deliveredAt:number|null, target?:PictureTarget, cancelled?:boolean}} PictureAction */
/** @typedef {{guid: string, taken?: string}} AlbumPlace */
/** @typedef {{guid: string, at: number, sentAt: number|null, width: number, height: number, bytes: number, taken?: string, replaced?: true}} SentPhoto `sentAt`: when it was last chosen for the frame; null for a draft. `replaced`: another was sent after it, so it is never again the last one, also when that other one is removed. `taken`: the day it was taken, only while it is drawn (sent-photos.js SENT_POLICY). It stands here and nowhere else: not in the source's fingerprint, not in a pointer */
/** @typedef {Pick<ClientRecord,"current"|"playlist"|"testCard"|"comparisonPhoto"|"retryButton"|"pictureActions"|"lastPicture"|"validatedPicture"|"nextFetchAt">} Playback */

/**
 * @typedef {object} ClientRecord
 * @property {ClientTypeName} type
 * @property {string} displayName
 * @property {string} room the room the frame is in ("" for none; Display Admin, PIXD-138)
 * @property {string} tokenSha256
 * @property {number} pairedAt
 * @property {Record<string, unknown>} settings
 * @property {number} rev
 * @property {boolean} [paused] the page paused the slideshow (e-paper types; absent: it runs)
 * @property {number} [presetsRev] OpenPaper: the looks.js PRESETS_REV these settings were last brought to
 * @property {number} [etagRev] OpenPaper revision kept for compatibility with the deployed panel tag
 * @property {Record<string,{source:string,crop:import('./smart-crop.js').Rect}>} [crops]
 * @property {{commands?: string[], settings?: Record<string, unknown>, viewport?: import('./smart-crop.js').Size}|null} reported
 * @property {Record<string, unknown>|null} state  the last state the frame reported, normalised
 * @property {string[]} ignored   settings the frame could not take
 * @property {number|null} lastSeenAt
 * @property {number|null} lastSyncAt
 * @property {number|null} [lastStateAt] the last POST /state (the frame's word on what it shows after a wake-up)
 * @property {boolean} [captions] the frame draws date and number itself (sync with caps=captions, contract 2.1.0)
 * @property {boolean} [stateAfterSync] a POST /state came after the last sync (cleared by a sync, set by a state report; order, not time)
 * @property {Array<{id: string, name: string, args?: Record<string, unknown>, at: number}>} commands
 * @property {{id: string, args: Record<string, unknown>, at: number, status: "pending"|"done"|"expired"}|null} lastSet the last `set` sent to a frame that owns its settings
 * @property {number} nextCommand
 * @property {{guid: string, since: number, etag: string, renderKey?: string, settingsRev?: number, taken?: string, place?: AlbumPlace|null}|null} [current] OpenPaper delivery pointer. `place`: only on a sent photo (PIXD-174), the album photo that was up before it (null: none yet); the album goes on from there
 * @property {SentPhoto[]} [sent] OpenPaper: the photos sent to this frame alone, in the order of their latest choice (a draft: of its upload), newest last (sent-photos.js)
 * @property {string[]} [gone] sent photos removed while the frame's pointer or its wake still named them: without this, a photo they name and `sent` does not is a damaged record (`load`)
 * @property {string|null} [comparisonPhoto] Fixed comparison source
 * @property {Record<string, {fingerprint: string, count: number, wakes?: number[]}>} [decodeFailures] Failed source revisions; `wakes`: the first arrivals of the wakes counted, at most three
 * @property {Record<string,string>} [photoLooks] OpenPaper photo-specific presets
 * @property {boolean} [retryButton] Real button waiting for a render
 * @property {boolean} [testCard] OpenPaper calibration mode
 * @property {{startedAt: number, until: number, served: boolean}|null} [testMode] OpenPaper idle deadline; served only after a successful real GET; fetches never extend it
 * @property {number|null} [normalSince] Schedule anchor after leaving test mode
 * @property {boolean} [resumeNormal] First normal real GET must keep the pointer
 * @property {number|null} [nextFetchAt] Expected fetch from the last real answer's sleep
 * @property {number} [pictureRevision] Explicit page picture actions, independent of settings revision
 * @property {number} [choiceId] Latest photo choice, even after the 16-entry history rolls over
 * @property {number} [cardId] Latest card request, including another request for the same card
 * @property {PictureOffer|null} [lastPicture] Last real offer, including cards; holds acknowledged test-mode timers despite fresh sensor/source metadata
 * @property {PictureOffer|null} [validatedPicture] The panel can still hold this offer after a later body failed
 * @property {PictureAction[]} [pictureActions] Recent page changes. Navigation and cards require their own content. Only a real validator acknowledges an offer.
 * @property {{at: number, signature: string, base: Pick<ClientRecord, "current"|"playlist"|"testCard"|"comparisonPhoto"|"resumeNormal"|"choiceId"|"cardId">, offered?: NonNullable<ClientRecord['current']>, real?: {at: number, preparedAt?: number, validator: string|null, body?: boolean}}|null} [wake] The device facts that pair the wake, its starting playback and the photo it answered with; `body`: the last answer had one. Action IDs select content only, never identify a wake.
 * @property {Record<string, number>} [modified] Stable HTTP-date seconds per OpenPaper ETag
 * @property {import("./playlist.js").PlaylistState} playlist
 */

/**
 * @typedef {object} PairingRequest
 * @property {string} name
 * @property {ClientTypeName} type
 * @property {string} code
 * @property {string} tokenSha256
 * @property {string} release
 * @property {number} at
 */

/** Only these pictures draw the pixel letters. Classic has its own fixed edge.
 * @param {Record<string,unknown>} settings @param {boolean} card @param {boolean} comparison */
export function pixelCaption(settings, card, comparison) {
  return settings.caption_font !== "classic" &&
    (card ? comparison : settings.date !== "off" || settings.number !== "off");
}

/** @param {string} key */
const letterSetting = (key) => key === "caption_font" || key === "caption_edge";

/** @param {string} token */
export function tokenHash(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

const EMPTY_HASH = tokenHash("");

/** @param {string} a @param {string} b hex digests of equal length */
function sameHash(a, b) {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * The Bearer token of a request, or null.
 *
 * @param {import("node:http").IncomingMessage} req
 */
export function bearerOf(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]{22,512})$/.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * The left-out photos as clients.json keeps them; anything else is dropped,
 * and a frame's list only while the frame is paired.
 *
 * @param {any} raw @param {Set<string>} names
 * @returns {{rev: number, all: Map<string, number>, frames: Map<string, Map<string, number>>}}
 */
function reviveHidden(raw, names) {
  const entries = (/** @type {any} */ obj) =>
    new Map(
      Object.entries(obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {}).filter(
        ([guid, at]) => GUID_KEY.test(guid) && Number.isFinite(Number(at)),
      ).map(([guid, at]) => [guid, Number(at)]),
    );
  /** @type {Map<string, Map<string, number>>} */
  const frames = new Map();
  for (const [name, list] of Object.entries(raw?.frames && typeof raw.frames === "object" ? raw.frames : {})) {
    const kept = entries(list);
    if (names.has(name) && kept.size) frames.set(name, kept);
  }
  return { rev: Number.isInteger(raw?.rev) && raw.rev >= 0 ? raw.rev : 0, all: entries(raw?.all), frames };
}

/** @param {HiddenPlace} place @param {string} name @returns {boolean} the frame leaves the photo out */
const leavesOut = (place, name) => place.all !== null || place.frames.has(name);

/** @param {HiddenPlace} a @param {HiddenPlace} b */
const samePlace = (a, b) =>
  a.all === b.all && a.frames.size === b.frames.size && [...a.frames].every(([name, at]) => b.frames.get(name) === at);

/**
 * Show a photo again on some frames: left out of every frame until now, it stays left out of the others, by their
 * own lists and with the time it had.
 * @param {HiddenPlace} place @param {string[]} frames @param {string[]} names every paired frame */
function showOn(place, frames, names) {
  const since = place.all;
  if (since !== null) for (const name of names) if (!place.frames.has(name)) place.frames.set(name, since);
  place.all = null;
  for (const name of frames) place.frames.delete(name);
}

/** A photo's key in the left-out lists: its photoGuid without dashes, in capitals (service.js photoKeyOf). */
const GUID_KEY = /^[A-Z0-9_]{1,64}$/;
/** @param {string} guid */
const legacyKey = (guid) => guid.replace(/-/g, "").toUpperCase();

/** Navigation and cards name content. Settings apply to the effective
 * picture, including an unchanged photo after editing another photo's look.
 * @param {Playback} c @param {string} kind @returns {PictureTarget|undefined} */
function pictureTarget(c, kind) {
  if (kind === "Test card") return { kind: "card", guid: null };
  if (kind === "Comparison card") return { kind: "comparison", guid: c.comparisonPhoto ?? null };
  if (kind === "Photo again") return { kind: "photo", guid: null };
  if (["Choose photo", "Next photo", "Previous photo", "Sent photo"].includes(kind))
    return { kind: "photo", guid: c.playlist.next ?? null };
}

/** Retire an unsent request. An answer already sent can still be named by
 * the next validator, even after another page change.
 * @param {Playback} c @param {(target:PictureTarget)=>boolean} matches */
function cancelPending(c, matches) {
  c.pictureActions = c.pictureActions?.map(a =>
    !a.cancelled && a.etag === null && a.deliveredAt === null && a.target && matches(a.target)
      ? { ...a, cancelled: true } : a);
}

/** A photo went away: a choice of it is taken back, a comparison of it ends.
 * @param {Playback} state @param {(guid: string) => boolean} matches @param {(state: Playback, guid: null) => void} choose */
function withdraw(state, matches, choose) {
  const next = state.playlist.next;
  if (next && matches(next)) choose(state, null);
  if (state.comparisonPhoto && matches(state.comparisonPhoto)) {
    cancelPending(state, target => target.kind === "comparison");
    state.testCard = false;
    state.comparisonPhoto = null;
  }
}

/** HTTP dates run backwards on same-second changes. Use insertion order
 * (preserved for quoted ETags in JSON) for recency, never the date itself.
 * @param {ClientRecord} c */
export function pruneModified(c) {
  const dates = c.modified;
  if (!dates) return;
  const older = Object.keys(dates).slice(0, -32);
  if (!older.length) return;
  const keep = new Set([
    c.current?.etag, c.lastPicture?.etag, c.validatedPicture?.etag,
    c.wake?.base.current?.etag, c.wake?.offered?.etag, c.wake?.real?.validator,
    ...(c.pictureActions ?? []).map(action => action.etag),
  ]);
  for (const tag of older) if (!keep.has(tag)) delete dates[tag];
}

export class FrameClients {
  /**
   * @param {{dir: string, clock: Clock, logger: Logger}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.file = join(deps.dir, "clients.json");
    /** What each frame's battery told, wake by wake (PIXD-218). */
    this.power = new FramePower(deps);
    /** @type {Map<string, ClientRecord>} */
    this.clients = new Map();
    // During the final delivery write, the page sees committed stamps.
    // Page edits must apply both if the write succeeds and if it rolls back.
    /** @type {WeakMap<ClientRecord, Playback>} */
    this.beforeOffer = new WeakMap();
    /** @type {PairingRequest[]} */
    this.pairing = [];
    /** @type {Map<string, {resolve: (commands: Array<{id: string, name: string, args?: Record<string, unknown>}>) => void, wake: AbortController}>} */
    this.polls = new Map();
    /** @type {Promise<void>} */
    this.saving = Promise.resolve();
    this.saveDue = /** @type {number|null} */ (null);
    this.saveTimer = /** @type {AbortController|null} */ (null);
    this.stopped = false;
    /** A state report removed commands: written before its answer (saveIfNeeded). */
    this.ackPending = false;
    /** Acknowledgement checks, one after the other (saveIfNeeded). @type {Promise<void>} */
    this.ackChain = Promise.resolve();
    /** @type {Set<() => void>} */
    this.listeners = new Set();
    /** load() conformed a frame's settings to the schema (a setting was added). */
    this.revived = false;
    /** load() read a whole clients.json, every sent photo's id included: only then does one it does not name belong to
     * nobody. It is not whole either when a frame shows or waits for a sent photo it has no record of. */
    this.loaded = false;
    /** Sent photos found beside a clients.json that was missing or damaged, or whose own record in it was: they stay,
     * so that restoring its backup brings them back, however often pixdcon starts before that (sent-photos.js).
     * @type {Set<string>} */
    this.unclaimed = new Set();
    /**
     * Photos left out (PIXD-139, "hide photo"): for every frame (all) and per
     * frame, by the photo's key (its photoGuid without dashes, in capitals:
     * one key whatever spelling a frame sends), with when it was hidden. A frame's playlist
     * leaves out all ∪ its own; rev rises with each change (the iPad takes
     * the lists when it changes).
     * @type {{rev: number, all: Map<string, number>, frames: Map<string, Map<string, number>>}}
     */
    this.hidden = { rev: 0, all: new Map(), frames: new Map() };
    /** The number of each photo's last move in those lists since the start: Undo of a move holds only while no later one
     * was made, also when the later ones left the lists as they were. @type {Map<string, number>} */
    this.moved = new Map();
    this.moves = 0;
    /** How many decisions on what a frame shows were made since the start: a choice of the next photo or its end, a card
     * or its end. Undo gives back what a hidden photo lost only while none was made since. @type {WeakMap<ClientRecord, number>} */
    this.decided = new WeakMap();
    /** The number of the last report in which a frame said that it shows a photo, by the photo's id as frames send it;
     * counted since the start over all reports of a photo. @type {WeakMap<ClientRecord, Map<string, number>>} */
    this.said = new WeakMap();
    this.reports = 0;
    /** One canonical row per scope. Preserve the exact old GUID for independent iPad syncs.
     * @type {Map<string,string>} 2026ff key -> legacy photoGuid */
    this.legacyGuids = new Map();
    /** @type {Map<string,string>} compact legacy key -> 2026ff key */
    this.photoKeys = new Map();
  }

  /** Read clients.json; a missing file is an empty store, a broken one is kept aside. */
  async load() {
    await mkdir(this.deps.dir, { recursive: true });
    await this.#readStore();
    await this.power.load(this.clients.keys());
  }

  async #readStore() {
    let text;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return;
      throw error;
    }
    try {
      const data = JSON.parse(text);
      this.revived = false;
      const unclaimed = new Set(Array.isArray(data.unclaimed) ? data.unclaimed.filter((/** @type {unknown} */ guid) => typeof guid === "string") : []);
      let whole = !!data.clients && typeof data.clients === "object" && !Array.isArray(data.clients);
      for (const [name, raw] of Object.entries(data.clients ?? {})) {
        if (NAME.test(name) && isClientType(/** @type {any} */ (raw)?.type)) this.clients.set(name, this.#revive(/** @type {any} */ (raw)));
        // A damaged record of a sent photo is dropped, and one of a frame that is dropped: the photo's file is not.
        const lost = lostSent(raw, this.clients.get(name)?.sent);
        for (const guid of lost.guids) unclaimed.add(guid);
        whole &&= lost.named && !this.#missesSent(name, unclaimed);
      }
      if (this.revived) this.#dirty();
      this.hidden = reviveHidden(data.hidden, new Set(this.clients.keys()));
      for (const [key, guid] of Object.entries(data.hidden?.legacyGuids ?? {}))
        if (typeof guid === "string") this.#rememberPair(key, guid);
      this.pairing = Array.isArray(data.pairing)
        ? data.pairing.filter(
            (/** @type {any} */ p) =>
              p && NAME.test(p.name) && isClientType(p.type) && CODE.test(p.code),
          )
        : [];
      this.unclaimed = unclaimed;
      this.loaded = whole;
    } catch (error) {
      const aside = `${this.file}.broken-${this.deps.clock.now()}`;
      await rename(this.file, aside);
      this.deps.logger.error(
        `[Frames] clients.json could not be read and was moved to ${aside}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** @param {any} raw @returns {ClientRecord} */
  #revive(raw) {
    const type = /** @type {ClientTypeName} */ (raw.type);
    const schema = schemaFor(type, raw.reported?.settings);
    const serverOwned = CLIENT_TYPES[type].settingsBy === "server";
    // A look's preset changed since the file was written (PIXD-193, Natural): a frame that followed it follows it
    // on, once. The number kept with the frame says it was done, so what is chosen afterwards stays.
    const stored = raw.settings ?? {};
    const followed = type === "openpaper" && raw.presetsRev !== PRESETS_REV ? followPresets(stored) : stored;
    const settings = serverOwned
      ? conform(schema, type === "openpaper" ? { fit: "fill", ...followed } : followed)
      : Object.fromEntries(
          Object.entries(raw.settings ?? {}).filter(([key, value]) => checkValue(schema[key], value).ok),
        );
    // A setting added since the file was written (or a value that no longer
    // fits) changes what the frame must apply: a new revision makes it read
    // the settings again, and the file is written with them.
    const changed =
      serverOwned &&
      Object.keys(settings).some((key) => JSON.stringify(settings[key]) !== JSON.stringify(raw.settings?.[key]));
    if (changed) this.revived = true;
    const rev = Number.isInteger(raw.rev) ? raw.rev : 1;
    // What the preset step changed of the values the file had is a change of the picture like one made in the page:
    // it gets a picture action, so the next real fetch decides afresh (in test mode too) and the page says that it
    // waits for the frame. (A value the file never had is a setting added, as ever: a new revision, nothing more.)
    // PIXD-194: a frame that never chose a caption style gets the pixel letters, a change of its picture wherever it
    // shows a caption (Markus 2026-12-19: switch now). Like the preset step, one action, so the next real fetch
    // decides afresh in test mode too. A comparison always draws labels, a direction card never does.
    const captions = type === "openpaper" && stored.caption_font === undefined &&
      pixelCaption(settings, raw.testCard === true, !!raw.comparisonPhoto) ? ["caption_font", "caption_edge"] : [];
    // The render key already distinguishes visible changes of letters.
    const lettersOnly = type === "openpaper" && changed && Object.keys(settings).every((key) =>
      letterSetting(key) || JSON.stringify(settings[key]) === JSON.stringify(stored[key]));
    const preset = [
      ...(followed !== stored ? ["dither", "prepare"].filter((key) => stored[key] !== undefined && settings[key] !== stored[key]) : []),
      ...captions,
    ];
    const pictureRevision = (Number.isSafeInteger(raw.pictureRevision) && raw.pictureRevision >= 0 ? raw.pictureRevision : 0) + (preset.length ? 1 : 0);
    /** @type {ClientRecord} */
    const client = {
      type,
      // Paused by the page (e-paper types): exactly true, or the slideshow runs.
      ...(serverOwned && raw.paused === true ? { paused: true } : {}),
      ...(type === "openpaper" ? {
        presetsRev: PRESETS_REV,
        etagRev: (!changed || lettersOnly) && Number.isSafeInteger(raw.etagRev) && raw.etagRev >= 0 && raw.etagRev <= rev ? raw.etagRev : lettersOnly ? rev : undefined,
        current: raw.current && typeof raw.current.guid === "string" && Number.isFinite(raw.current.since) && typeof raw.current.etag === "string" ? raw.current : null,
        photoLooks: Object.fromEntries(Object.entries(raw.photoLooks ?? {}).filter(([,look])=>typeof look==="string" && LOOKS.includes(look))),
        retryButton: raw.retryButton === true,
        testCard: raw.testCard === true,
        testMode: raw.testMode && Number.isFinite(raw.testMode.startedAt) && Number.isFinite(raw.testMode.until) ? { startedAt: raw.testMode.startedAt, until: raw.testMode.until, served: raw.testMode.served === true } : null,
        normalSince: Number.isFinite(raw.normalSince) ? raw.normalSince : null,
        resumeNormal: raw.resumeNormal === true,
        nextFetchAt: Number.isFinite(raw.nextFetchAt) ? raw.nextFetchAt : null,
        pictureRevision,
        choiceId: num(raw.choiceId),
        cardId: num(raw.cardId),
        lastPicture: reviveOffer(raw.lastPicture),
        validatedPicture: reviveOffer(raw.validatedPicture),
        pictureActions: [
          ...(Array.isArray(raw.pictureActions) ? raw.pictureActions.filter((/** @type {any} */ a) => a && Number.isSafeInteger(a.id) && typeof a.kind === "string" && Number.isFinite(a.at) && (a.etag === null || typeof a.etag === "string") && (a.sentAt === undefined || a.sentAt === null || Number.isFinite(a.sentAt)) && (a.deliveredAt === null || Number.isFinite(a.deliveredAt))) : []),
          ...(preset.length ? [{ id: pictureRevision, kind: `Settings: ${preset.join(", ")}`, at: this.deps.clock.now(), etag: null, sentAt: null, deliveredAt: null }] : []),
        ].slice(-16),
        comparisonPhoto: typeof raw.comparisonPhoto === "string" ? raw.comparisonPhoto : null,
        wake: reviveWake(raw.wake),
        modified: raw.modified && typeof raw.modified === "object" ? Object.fromEntries(Object.entries(raw.modified).filter(([tag, second]) => /^"[a-f0-9]{64}"$/.test(tag) && Number.isSafeInteger(second) && Number.isFinite(new Date(Number(second) * 1000).getTime()))) : {},
        ...(Array.isArray(raw.sent) ? { sent: raw.sent.filter(sentPhoto).map(datedSent) } : {}),
        ...(Array.isArray(raw.gone) ? { gone: raw.gone.filter((/** @type {unknown} */ guid) => typeof guid === "string") } : {}),
        decodeFailures: raw.decodeFailures && typeof raw.decodeFailures === "object" ? Object.fromEntries(Object.entries(raw.decodeFailures).filter(([,v]) => v && typeof v === "object" && typeof v.fingerprint === "string" && Number.isInteger(v.count) && v.count > 0)) : {},
      } : {}),
      displayName: typeof raw.displayName === "string" ? raw.displayName : "",
      room: typeof raw.room === "string" ? raw.room : "",
      tokenSha256: typeof raw.tokenSha256 === "string" ? raw.tokenSha256 : "",
      pairedAt: Number(raw.pairedAt) || 0,
      settings,
      rev: changed ? rev + 1 : rev,
      lastSet: raw.lastSet && typeof raw.lastSet.id === "string" ? raw.lastSet : null,
      crops: raw.crops && typeof raw.crops === "object" && !Array.isArray(raw.crops) ? raw.crops : {},
      reported: raw.reported ?? null,
      state: raw.state ?? null,
      ignored: Array.isArray(raw.ignored) ? raw.ignored.filter((/** @type {unknown} */ k) => typeof k === "string") : [],
      lastSeenAt: Number(raw.lastSeenAt) || null,
      lastSyncAt: Number(raw.lastSyncAt) || null,
      lastStateAt: Number(raw.lastStateAt) || null,
      stateAfterSync: raw.stateAfterSync === true,
      captions: raw.captions === true,
      // Unexpired commands survive a restart (a `set` the page sent just
      // before is still delivered); #dropExpired removes the old ones.
      commands: Array.isArray(raw.commands)
        ? raw.commands
            .filter((/** @type {any} */ c) => c && typeof c.id === "string" && typeof c.name === "string" && Number.isFinite(c.at))
            .slice(-MAX_COMMANDS)
        : [],
      nextCommand: Number.isInteger(raw.nextCommand) ? raw.nextCommand : 1,
      playlist: {
        seed: typeof raw.playlist?.seed === "string" ? raw.playlist.seed : "r1",
        rounds: Array.isArray(raw.playlist?.rounds)
          ? raw.playlist.rounds.filter((/** @type {unknown} */ r) => Array.isArray(r)).slice(-2)
          : [],
        handed: Array.isArray(raw.playlist?.handed)
          ? raw.playlist.handed.filter((/** @type {any} */ h) => h && typeof h.guid === "string" && Number.isInteger(h.round))
          : [],
        order: raw.playlist?.order === "random" ? "random" : raw.playlist?.order === "date" ? "date" : undefined,
        at: typeof raw.playlist?.at === "string" ? raw.playlist.at : null,
        seeds: Array.isArray(raw.playlist?.seeds) ? raw.playlist.seeds.filter((/** @type {unknown} */ x) => typeof x === "string").slice(-2) : [],
        handedAt: Number(raw.playlist?.handedAt) || undefined,
        schedule: scheduleOf(raw.playlist?.schedule),
        next: typeof raw.playlist?.next === "string" ? raw.playlist.next : null,
        nextHanded: raw.playlist?.nextHanded === true,
        // The list the frame holds was handed while paused: the one picture it stays on (service.js).
        ...(raw.playlist?.paused === true ? { paused: true } : {}),
        nextFrom: typeof raw.playlist?.nextFrom === "string" ? raw.playlist.nextFrom : null,
        nextHandedAt: Number(raw.playlist?.nextHandedAt) || null,
        beforeChoice: storedPlaylist(raw.playlist?.beforeChoice),
        resume: storedPlaylist(raw.playlist?.resume),
      },
    };
    pruneModified(client);
    // A live-format file has no action targets. Only the latest unsent
    // request in each slot can own the saved choice or card. An older
    // sent action still has its exact validator, never guess a new target.
    const slots = new Set();
    for (const action of [...(client.pictureActions ?? [])].reverse()) {
      if (action.cancelled || action.deliveredAt !== null || action.target || action.etag !== null) continue;
      const target = pictureTarget(client, action.kind);
      if (!target) continue;
      // Back to the photos ends a comparison without withdrawing a choice.
      const slot = target.kind === "photo" ? (action.kind === "Photo again" ? "exit" : "choice") : "card";
      if (slots.has(slot) ||
          (slot === "card" && (!client.testCard || !!client.comparisonPhoto !== (target.kind === "comparison"))) ||
          (slot === "exit" && client.testCard) ||
          (slot === "choice" && !target.guid)) {
        action.cancelled = true;
      } else action.target = target;
      slots.add(slot);
    }
    return client;
  }

  /** @param {() => void} listener called after every change @returns {() => void} */
  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Persist soon; state reports are coalesced for longer.
   *
   * @param {"state"|"change"} [kind]
   */
  #dirty(kind = "change") {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.deps.logger.warn(`[Frames] change listener failed: ${String(error)}`);
      }
    }
    this.saveSoon(kind);
  }

  /**
   * Persist soon, without telling the listeners: for a change the page
   * already reads in the views (a lapsed command, PIXD-154).
   *
   * @param {"state"|"change"} [kind]
   */
  saveSoon(kind = "change") {
    if (this.stopped) return;
    const due = this.deps.clock.now() + (kind === "state" ? STATE_SAVE_MS : SAVE_MS);
    if (this.saveDue !== null && this.saveDue <= due) return;
    this.saveDue = due;
    this.saveTimer?.abort();
    const timer = new AbortController();
    this.saveTimer = timer;
    void this.deps.clock
      .sleep(due - this.deps.clock.now(), timer.signal)
      .then((slept) => {
        if (!slept) return;
        this.saveDue = null;
        this.saveTimer = null;
        return this.save();
      })
      .catch((error) =>
        this.deps.logger.error(`[Frames] saving clients.json failed: ${String(error)}`),
      );
  }

  /** Write clients.json now (serialised). A frame's wake asks for this four
   * times and once more half a minute later, often with nothing new
   * (PIXD-177). Only when the file holds these very bytes is there nothing to
   * do. They are read every time, never remembered: somebody may have put
   * another file there, and a write may have failed. So whoever deletes a
   * sent photo's file after this can rely on what is on disk either way. */
  save() {
    const run = async () => {
      /** @type {Record<string, unknown>} */
      const clients = {};
      for (const [name, client] of this.clients) {
        clients[name] = client;
      }
      const hidden = {
        rev: this.hidden.rev,
        legacyGuids: Object.fromEntries(this.legacyGuids),
        all: Object.fromEntries(this.hidden.all),
        frames: Object.fromEntries([...this.hidden.frames].map(([name, list]) => [name, Object.fromEntries(list)])),
      };
      const unclaimed = this.unclaimed.size ? { unclaimed: [...this.unclaimed] } : {};
      const text = Buffer.from(`${JSON.stringify({ version: 1, clients, pairing: this.pairing, hidden, ...unclaimed }, null, 1)}\n`);
      try {
        if ((await readFile(this.file)).equals(text)) return;
      } catch {
        // Missing or unreadable: write it.
      }
      const temp = `${this.file}.tmp-${process.pid}`;
      await writeFile(temp, text, { mode: 0o600 });
      await rename(temp, this.file);
    };
    this.saving = this.saving.then(run, run);
    return this.saving;
  }

  /**
   * Write now if a state report removed carried-out commands, and answer
   * only once that is on disk. The checks run strictly one after the other:
   * each report's check comes after every earlier one, so it sees either
   * its acknowledgement written by an earlier write that succeeded, or still
   * pending (not yet written, or an earlier write failed) and writes it then.
   * A failed write keeps it pending and fails this report, so the frame
   * sends it again; nothing is confirmed that a restart would undo.
   */
  saveIfNeeded() {
    const link = this.ackChain
      .catch(() => {})
      .then(async () => {
        if (!this.ackPending) return;
        this.ackPending = false;
        if (this.saveTimer) {
          this.saveTimer.abort();
          this.saveTimer = null;
          this.saveDue = null;
        }
        try {
          await this.save();
        } catch (error) {
          this.ackPending = true;
          throw error;
        }
      });
    this.ackChain = link;
    return link;
  }

  /** End every waiting poll, cancel the timer, write what is pending. */
  async stop() {
    this.stopped = true;
    for (const [name, poll] of this.polls) {
      poll.wake.abort();
      poll.resolve([]);
      this.polls.delete(name);
    }
    if (this.saveTimer) {
      this.saveTimer.abort();
      this.saveTimer = null;
      this.saveDue = null;
      await this.save();
    }
    await this.saving;
    await this.power.stop();
  }

  // --- auth and pairing ------------------------------------------------------

  /**
   * The client a request belongs to.
   *
   * @param {string} name
   * @param {string|null} token
   * @returns {ClientRecord}
   * @throws {HttpError} 401 pairing_pending (token waits for acceptance) or
   *   unauthorized (no token, unknown token, unknown or removed frame: the frame
   *   drops its token and pairs again)
   */
  authenticate(name, token) {
    const client = this.clients.get(name);
    const hash = token ? tokenHash(token) : null;
    if (hash && client && client.type !== "openpaper" && sameHash(hash, client.tokenSha256)) return client;
    if (hash && this.pairing.some((p) => p.name === name && sameHash(hash, p.tokenSha256)))
      throw new HttpError(401, "pairing_pending", "Accept this frame in the pixdcon page first");
    throw new HttpError(401, "unauthorized", "Missing or unknown token; pair this frame");
  }

  /** Add an offline frame; only the hash enters the store. @param {unknown} name @param {unknown} room */
  createOpenPaper(name, room = "") {
    if (typeof name !== "string" || !NAME.test(name) || typeof room !== "string" || room.trim().length > 40)
      throw new HttpError(400, "invalid_request", "Use a name of 1–40 lowercase letters, digits or dashes, and a room up to 40 characters");
    if (this.clients.has(name) || this.pairing.some((p) => p.name === name))
      throw new HttpError(409, "name_taken", "A frame with that name already exists");
    const password = randomBytes(24).toString("base64url");
    this.clients.set(name, this.#revive({ type: "openpaper", tokenSha256: tokenHash(password), room: room.trim(), pairedAt: this.deps.clock.now(), settings: defaultsOf(schemaFor("openpaper")), playlist: { seed: `r${this.deps.clock.now().toString(36)}` } }));
    this.#startWithout(name);
    this.#dirty();
    return { path: `/api/v2/clients/${name}/current.bmp`, user: name, password };
  }

  /** @param {string} name */
  newOpenPaperPassword(name) {
    const client = this.get(name);
    if (client.type !== "openpaper") throw new HttpError(409, "wrong_type", "This frame uses pairing");
    const password = randomBytes(24).toString("base64url");
    client.tokenSha256 = tokenHash(password);
    this.#dirty();
    return { path: `/api/v2/clients/${name}/current.bmp`, user: name, password };
  }

  /** Same answer and a constant-time hash comparison for unknown users too.
   * @param {string} name @param {string|undefined} header
   */
  authenticateBasic(name, header) {
    const match = typeof header === "string" && header.length <= 512 ? /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header) : null;
    const decoded = match ? Buffer.from(match[1], "base64").toString("utf8") : "";
    const colon = decoded.indexOf(":");
    const user = decoded.slice(0, colon);
    const password = colon < 0 ? "" : decoded.slice(colon + 1);
    const client = this.clients.get(name);
    const correct = sameHash(tokenHash(password), client?.tokenSha256 || EMPTY_HASH);
    if (!match || colon < 1 || user !== name || user.length > 128 || password.length === 0 || password.length > 128 || !correct || client?.type !== "openpaper")
      throw new HttpError(401, "unauthorized", "Missing or wrong frame credentials");
    return client;
  }

  /** @param {string} name @param {Record<string, unknown>} state */
  seenOpenPaper(name, state) {
    const client = this.get(name);
    client.lastSeenAt = this.deps.clock.now();
    client.state = { ...client.state, ...state };
    this.#dirty("state");
  }

  /** @param {string} name @param {NonNullable<ClientRecord['current']>} pointer @param {import('./playlist.js').PlaylistState} playlist */
  deliveredOpenPaper(name, pointer, playlist) {
    const client = this.get(name);
    client.current = pointer;
    client.playlist = playlist;
    this.#dirty();
  }

  /** @param {ClientRecord} client */
  #playbacks(client) {
    const before = this.beforeOffer.get(client);
    return before ? [client, before] : [client];
  }

  /** @param {ClientRecord} client @returns {number} */
  #decisions(client) {
    return this.decided.get(client) ?? 0;
  }

  /** @param {string} name @param {boolean} enabled @param {string|null} [photo] */
  openPaperCard(name, enabled, photo = null) {
    const client = this.get(name);
    if (client.type !== "openpaper") throw new HttpError(409, "wrong_type", "Only OpenPaper has this test card");
    this.decided.set(client, this.#decisions(client) + 1);
    for (const state of this.#playbacks(client)) {
      cancelPending(state, target => target.kind !== "photo" || (enabled && !target.guid));
      state.testCard = enabled;
      state.comparisonPhoto = enabled ? photo : null;
    }
    if (enabled) this.openPaperAction(name, photo ? "Comparison card" : "Test card");
    this.#dirty();
  }

  /** @param {string} name @param {string[]} changed */
  openPaperSettingsChanged(name, changed) {
    this.openPaperAction(name, `Settings: ${changed.join(", ")}`);
  }

  /** Explicit page action, separate from a firmware wake or a preview fetch.
   * @param {string} name @param {string} kind */
  openPaperAction(name, kind) {
    const client = this.get(name);
    if (client.type !== "openpaper") return;
    this.refreshOpenPaperMode(name);
    const now = this.deps.clock.now();
    if (client.testMode) client.testMode = { ...client.testMode, until: now + OPENPAPER_TEST_IDLE_MS };
    client.pictureRevision = (client.pictureRevision ?? 0) + 1;
    const action = {
      id: client.pictureRevision, kind, at: now, etag: null, sentAt: null, deliveredAt: null,
      target: pictureTarget(client, kind),
    };
    if (action.target?.kind === "photo") {
      if (kind !== "Photo again") client.choiceId = action.id;
    } else if (action.target) client.cardId = action.id;
    for (const state of this.#playbacks(client)) {
      // Only navigation and card requests replace a button step that is
      // still owed. Settings, a crop or an own look redraw the same step.
      if (action.target) state.retryButton = false;
      state.pictureActions = [...(state.pictureActions ?? []), action].slice(-16);
    }
    this.#dirty();
  }

  /** Apply end conditions before pairing a wake. Only fresh, complete battery
   * telemetry may end the mode; missing headers must not combine old readings.
   * @param {string} name @param {Record<string, unknown>} [telemetry] */
  refreshOpenPaperMode(name, telemetry = {}) {
    const client = this.get(name);
    if (client.type !== "openpaper" || !client.testMode) return;
    if (this.deps.clock.now() >= client.testMode.until ||
        (telemetry.usb === false && typeof telemetry.volts === "number" && telemetry.volts * 1000 < OPENPAPER_TEST_MIN_MILLIVOLTS))
      this.openPaperTestMode(name, false);
  }

  /** @param {string} name @param {unknown} enabled */
  openPaperTestMode(name, enabled) {
    const client = this.get(name);
    if (client.type !== "openpaper") throw new HttpError(409, "wrong_type", "Test mode is only available for OpenPaper frames");
    if (typeof enabled !== "boolean") throw new HttpError(400, "invalid_request", "enabled must be true or false");
    const now = this.deps.clock.now();
    if (enabled) {
      client.testMode = { startedAt: now, until: now + OPENPAPER_TEST_IDLE_MS, served: client.testMode?.served === true };
    } else if (client.testMode) {
      if (client.testMode.served) {
        client.normalSince = now;
        client.resumeNormal = true;
      }
      client.testMode = null;
    }
    this.#dirty();
  }

  /**
   * A frame asks to be paired.
   *
   * @param {string} name
   * @param {string|null} token
   * @param {Record<string, unknown>} body {type, code, release?}
   * @param {string} [from] the frame's address, for the log
   * @returns {"pending"|"paired"}
   */
  requestPairing(name, token, body, from = "") {
    if (!NAME.test(name))
      throw new HttpError(400, "invalid_request", "The frame name must match [a-z0-9][a-z0-9-]{0,39}");
    if (!token)
      throw new HttpError(401, "unauthorized", "Pairing needs the frame's new token as Bearer (at least 22 characters)");
    const { type, code } = body;
    if (type === "openpaper" || this.clients.get(name)?.type === "openpaper")
      throw new HttpError(409, "no_pairing", "Add OpenPaper in the page");
    if (!isClientType(type))
      throw new HttpError(400, "invalid_request", `type must be one of ${Object.keys(CLIENT_TYPES).join(", ")}`);
    if (typeof code !== "string" || !CODE.test(code))
      throw new HttpError(400, "invalid_request", "code must be 6 digits");
    const hash = tokenHash(token);
    const client = this.clients.get(name);
    if (client && sameHash(hash, client.tokenSha256)) return "paired";
    this.#expirePairing();
    const release = typeof body.release === "string" ? body.release.slice(0, 40) : "";
    const existing = this.pairing.find((p) => p.name === name && sameHash(hash, p.tokenSha256));
    if (existing) {
      existing.code = code;
      existing.release = release;
      existing.at = this.deps.clock.now();
      this.#dirty();
      return "pending";
    }
    if (this.pairing.length >= MAX_PENDING)
      throw new HttpError(409, "pairing_closed", "Too many open pairing requests; try again later");
    this.pairing.push({ name, type, code, tokenSha256: hash, release, at: this.deps.clock.now() });
    this.deps.logger.info(`[Frames] ${name} (${type}) asks to be paired${from ? ` from ${from}` : ""}`);
    this.#dirty();
    return "pending";
  }

  #expirePairing() {
    const now = this.deps.clock.now();
    const before = this.pairing.length;
    this.pairing = this.pairing.filter((p) => now - p.at < PAIRING_TTL_MS);
    if (this.pairing.length !== before) this.#dirty();
  }

  /** @returns {Array<Omit<PairingRequest, "tokenSha256">>} open requests, for the page */
  pendingPairing() {
    this.#expirePairing();
    return this.pairing.map(({ tokenSha256: _hash, ...rest }) => rest);
  }

  /**
   * Accept a pairing request: its token becomes the frame's (a new frame is
   * created with its type's defaults; an existing one keeps its settings).
   *
   * @param {string} name
   * @param {string} code the code the frame shows
   * @param {string} [from] address of the page that accepted, for the log
   */
  acceptPairing(name, code, from = "") {
    this.#expirePairing();
    const request = this.pairing.find((p) => p.name === name && p.code === code);
    if (!request)
      throw new HttpError(404, "unknown_pairing", `No open pairing request for ${name} with that code`);
    const existing = this.clients.get(name);
    if (existing && existing.type !== request.type)
      throw new HttpError(409, "type_mismatch", `${name} is a ${existing.type}; remove it first`);
    if (existing) {
      existing.tokenSha256 = request.tokenSha256;
      existing.pairedAt = this.deps.clock.now();
    } else {
      const schema = schemaFor(request.type);
      this.clients.set(name, {
        type: request.type,
        displayName: "",
        room: "",
        tokenSha256: request.tokenSha256,
        pairedAt: this.deps.clock.now(),
        // A frame that owns its settings has none here until it reports them.
        settings: CLIENT_TYPES[request.type].settingsBy === "frame" ? {} : defaultsOf(schema),
        rev: 1,
        lastSet: null,
        reported: null,
        state: null,
        ignored: [],
        lastSeenAt: null,
        lastSyncAt: null,
        lastStateAt: null,
        stateAfterSync: false,
        captions: false,
        commands: [],
        nextCommand: 1,
        playlist: { seed: `r${this.deps.clock.now().toString(36)}`, rounds: [], handed: [] },
      });
      this.#startWithout(name);
    }
    this.pairing = this.pairing.filter((p) => p.name !== name);
    this.deps.logger.info(`[Frames] ${name} paired${from ? ` (accepted from ${from})` : ""}`);
    this.#dirty();
  }

  /** @param {string} name */
  rejectPairing(name) {
    const before = this.pairing.length;
    this.pairing = this.pairing.filter((p) => p.name !== name);
    if (before === this.pairing.length)
      throw new HttpError(404, "unknown_pairing", `No open pairing request for ${name}`);
    this.#dirty();
  }

  /**
   * A frame leaves a photo out: of every frame ("all") or of itself ("device").
   * Idempotent: a photo already left out in that scope keeps its time.
   *
   * @param {string} name @param {string} guid @param {"all"|"device"} scope
   * @returns {boolean} the lists changed
   */
  hide(name, guid, scope) {
    const at = this.deps.clock.now();
    return this.#move([guid], (place) => {
      if (scope === "all") place.all ??= at;
      else if (!place.frames.has(name)) place.frames.set(name, at);
    }).length > 0;
  }

  /**
   * The page changes what the frames show, in one step (PIXD-212): photos are hidden or shown again, each on every
   * frame or on the frames named. The last action counts: "every frame" is all frames at once, no rule above them.
   * So a photo that is left out of every frame and shown again on one goes over into the other frames' own lists,
   * with the time it had. The changes are taken in their order, and the lists change once, however many there are:
   * one rev, one save, one wake.
   *
   * @param {Array<{hide: boolean, frames: string[]|null, keys: string[]}>} changes `frames`: null for every frame
   * @returns {HiddenMove[]} the photos whose places changed, for `takeBack`
   */
  changeHidden(changes) {
    const at = this.deps.clock.now();
    const names = [...this.clients.keys()];
    /** What becomes of each photo, in the order of the changes. @type {Map<string, Array<(place: HiddenPlace) => void>>} */
    const steps = new Map();
    for (const { hide, frames, keys } of changes)
      for (const key of new Set(keys.map((one) => this.hiddenKey(one)))) {
        const mine = steps.get(key) ?? [];
        steps.set(key, mine);
        mine.push((place) => {
          if (frames === null) {
            if (hide) place.all ??= at;
            else [place.all, place.frames] = [null, new Map()];
          } else if (!hide) showOn(place, frames, names);
          else if (place.all === null) for (const name of frames) if (!place.frames.has(name)) place.frames.set(name, at);
        });
      }
    return this.#move([...steps.keys()], (place, key) => steps.get(key)?.forEach((step) => step(place)));
  }

  /**
   * Undo of a change of the page: each photo is left out again where it was, with the times it had, and a frame that
   * lost a choice or a comparison of it has that again, unless it was given something else since. A photo that was
   * hidden or shown again since then, by a frame or in another window, stays as it is now.
   *
   * @param {HiddenMove[]} moves what the change answered
   * @returns {{moves: HiddenMove[], kept: string[]}} what went back, and the keys of the photos that stay
   */
  takeBack(moves) {
    /** @type {Map<string, HiddenMove>} */
    const back = new Map();
    /** @type {string[]} */
    const kept = [];
    for (const move of moves) {
      const key = this.hiddenKey(move.key);
      if (this.moved.get(key) === move.tick) back.set(key, move);
      else kept.push(key);
    }
    const done = this.#move([...back.keys()], (place, key) => {
      const { was } = /** @type {HiddenMove} */ (back.get(key));
      // (A frame removed meanwhile took its own list with it.)
      [place.all, place.frames] = [was.all, new Map([...was.frames].filter(([name]) => this.clients.has(name)))];
    });
    // What a frame lost with a photo is decided for it anew, unless something else was decided since. All of it is
    // looked at first: giving one back is a decision too.
    const lost = [...back.values()].flatMap(({ key, plays }) => plays.filter(({ name, decided }) => {
      const client = this.clients.get(name);
      return client && this.#decisions(client) === decided && !leavesOut(this.#placeOf(this.hiddenKey(key)), name);
    }));
    for (const { name, guid, said, playlist, way } of lost.filter(({ kind }) => kind === "choice")) {
      const client = this.get(name);
      // OpenPaper is given one picture at a time: a choice it did not get still is to come, wherever its slideshow is by
      // now. Another frame goes through the list it was handed by itself: the choice is where it was in that list, also
      // one it was handed already; one that was handed another list since has gone on without it, or has shown it, and
      // so has one that has said since that it shows it. Then the photo is back and the choice is not.
      const paper = client.type === "openpaper";
      const states = this.#playbacks(client).filter((state) => paper || (state.playlist === playlist && !((this.said.get(client)?.get(legacyKey(guid)) ?? 0) > said)));
      if (!states.length) continue;
      this.decided.set(client, this.#decisions(client) + 1);
      for (const state of states) if (state.playlist === playlist) Object.assign(state.playlist, way);
        else this.#choose(state, guid);
      this.openPaperAction(name, "Choose photo");
    }
    for (const { name, guid } of lost.filter(({ kind }) => kind === "comparison")) this.openPaperCard(name, true, guid);
    return { moves: done, kept };
  }

  /** A new frame starts without the photos that are hidden on every frame there is, also when that was said frame by
   * frame; the others' own lists stay as they are. @param {string} name */
  #startWithout(name) {
    // An earlier frame of that name has left no battery record behind, also when its file could not be removed then.
    this.power.forget(name);
    const lists = [...this.clients.keys()].filter((other) => other !== name).map((other) => this.hidden.frames.get(other) ?? new Map());
    if (!lists.length) return;
    const own = new Map([...lists[0]].filter(([key]) => lists.every((list) => list.has(key))).map(([key]) => [key, Math.max(...lists.map((list) => list.get(key) ?? 0))]));
    if (!own.size) return;
    this.hidden.frames.set(name, own);
    this.#hiddenChanged();
  }

  /** @param {string} key @returns {HiddenPlace} where the photo is left out now */
  #placeOf(key) {
    const frames = new Map();
    for (const [name, list] of this.hidden.frames) {
      const at = list.get(key);
      if (at !== undefined) frames.set(name, at);
    }
    return { all: this.hidden.all.get(key) ?? null, frames };
  }

  /**
   * The one place that changes the left-out lists: each photo's places are worked out anew and written when they
   * differ. A frame that now leaves out a photo it showed before loses a choice of it, and a comparison of it ends.
   *
   * @param {string[]} keys @param {(place: HiddenPlace, key: string) => void} change writes the places it is handed
   * @returns {HiddenMove[]} the photos whose places changed
   */
  #move(keys, change) {
    /** @type {HiddenMove[]} */
    const moves = [];
    for (const key of new Set(keys.map((one) => this.hiddenKey(one)))) {
      const was = this.#placeOf(key);
      const now = { all: was.all, frames: new Map(was.frames) };
      change(now, key);
      if (samePlace(was, now)) continue;
      if (now.all === null) this.hidden.all.delete(key);
      else this.hidden.all.set(key, now.all);
      for (const name of was.frames.keys()) if (!now.frames.has(name)) this.hidden.frames.get(name)?.delete(key);
      for (const [name, at] of now.frames) {
        const list = this.hidden.frames.get(name) ?? new Map();
        this.hidden.frames.set(name, list.set(key, at));
      }
      /** @type {PlayMove[]} */
      const plays = [];
      for (const [name, client] of this.clients)
        if (leavesOut(now, name) && !leavesOut(was, name))
          for (const state of this.#playbacks(client)) {
            const mine = (/** @type {string|null|undefined} */ guid) => Boolean(guid) && this.hiddenKey(legacyKey(/** @type {string} */ (guid))) === key;
            for (const [kind, guid] of /** @type {const} */ ([["choice", state.playlist.next], ["comparison", state.comparisonPhoto]]))
              if (guid && mine(guid) && !plays.some((play) => play.name === name && play.kind === kind)) {
                const { next, nextHanded, nextFrom, nextHandedAt, beforeChoice, resume } = state.playlist;
                plays.push({ name, kind, guid, decided: this.#decisions(client), said: this.reports, playlist: state.playlist, way: { next, nextHanded, nextFrom, nextHandedAt, beforeChoice, resume } });
              }
            withdraw(state, mine, this.#choose);
          }
      this.moves += 1;
      this.moved.set(key, this.moves);
      moves.push({ key, was, now, tick: this.moves, plays });
    }
    for (const [name, list] of [...this.hidden.frames]) if (list.size === 0) this.hidden.frames.delete(name);
    if (moves.length) this.#hiddenChanged();
    return moves;
  }

  /** @param {string} key @param {string} guid */
  #rememberPair(key, guid) {
    const old = legacyKey(guid);
    if (!/^[0-9A-F]{32}$/.test(key) || !/^[A-Za-z0-9-]{1,64}$/.test(guid) || !old ||
        key === old || this.legacyGuids.has(key) || this.photoKeys.has(old) ||
        this.legacyGuids.has(old) || this.photoKeys.has(key)) return false;
    this.legacyGuids.set(key, guid);
    this.photoKeys.set(old, key);
    return true;
  }

  /** @param {string} key */
  hiddenKey(key) {
    return this.photoKeys.get(key) ?? key;
  }

  /** Remember pairs even for future hides from a still-legacy iPad.
   * @param {Map<string,string>} matches legacy photoGuid to 2026ff key */
  migrateHidden(matches) {
    let changed = false;
    for (const [guid, newKey] of matches) {
      if (!this.#rememberPair(newKey, guid)) continue;
      const oldKey = legacyKey(guid);
      const tick = this.moved.get(oldKey);
      if (tick !== undefined && !this.moved.has(newKey)) this.moved.set(newKey, tick);
      for (const list of [this.hidden.all, ...this.hidden.frames.values()]) {
        if (list.has(newKey)) changed = true;
        const at = list.get(oldKey);
        if (at === undefined) continue;
        list.delete(oldKey);
        if (!list.has(newKey)) list.set(newKey, at);
        changed = true;
      }
    }
    if (changed) this.#hiddenChanged();
    else this.#dirty();
  }

  /** The left-out lists changed: a new rev, saved, and every waiting command poll answers now, so a frame that
   *  takes the lists from its answers (the iPad) has them at once (PIXD-139, contract 2.3.0). */
  #hiddenChanged() {
    this.hidden.rev += 1;
    this.#dirty();
    for (const [name, entry] of [...this.polls]) {
      this.polls.delete(name);
      entry.wake.abort();
      entry.resolve(this.clients.has(name) ? this.#deliverable(name, this.get(name)) : []);
    }
  }

  /**
   * A frame shows a photo again; idempotent. On itself ("device"): it is shown there whatever left it out, also the
   * list of every frame, which then goes over into the other frames' own (as in `changeHidden`). On every frame
   * ("all"): that list's entry goes, and the frame's own with it; another frame's own choice stays (OMARCHY-IPAD
   * on 2.3.0).
   *
   * @param {string} name @param {string} guid @param {"all"|"device"} scope
   * @returns {boolean} the lists changed
   */
  unhide(name, guid, scope) {
    const names = [...this.clients.keys()];
    return this.#move([guid], (place) => {
      if (scope === "device") return showOn(place, [name], names);
      place.all = null;
      place.frames.delete(name);
    }).length > 0;
  }

  /** @param {string} key @returns {boolean} the key is in a left-out list (every frame's or a frame's own) */
  isHiddenKey(key) {
    key = this.hiddenKey(key);
    return this.hidden.all.has(key) || [...this.hidden.frames.values()].some((list) => list.has(key));
  }

  /** @param {string} name @returns {Set<string>} what this frame leaves out: all ∪ its own */
  hiddenFor(name) {
    const keys = new Set([...this.hidden.all.keys(), ...(this.hidden.frames.get(name)?.keys() ?? [])]);
    for (const key of keys) {
      const guid = this.legacyGuids.get(key);
      if (guid) keys.add(legacyKey(guid));
    }
    return keys;
  }

  /** @param {string} name @returns {{rev: number, all: string[], device: string[]}} the lists as a frame takes them */
  hiddenLists(name) {
    return { rev: this.hidden.rev, all: [...this.hidden.all.keys()].sort(), device: [...(this.hidden.frames.get(name)?.keys() ?? [])].sort() };
  }

  /** @returns {HiddenEntry[]} every left-out photo with where it is left out (every frame, or one frame by its name), newest first */
  hiddenEntries() {
    /** @type {HiddenEntry[]} */
    const rows = [...this.hidden.all].map(([key, at]) => ({ key, scope: /** @type {const} */ ("all"), frame: null, at }));
    for (const [name, list] of this.hidden.frames) for (const [key, at] of list) rows.push({ key, scope: "frame", frame: name, at });
    return rows.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key) || String(a.frame).localeCompare(String(b.frame)));
  }

  /** Remove a frame; its token stops working at once. @param {string} name */
  remove(name) {
    if (!this.clients.delete(name))
      throw new HttpError(404, "unknown_client", `No frame named ${name}`);
    // Its own left-out photos go with it; those left out for every frame stay.
    if (this.hidden.frames.delete(name)) this.hidden.rev += 1;
    const poll = this.polls.get(name);
    if (poll) {
      poll.wake.abort();
      poll.resolve([]);
      this.polls.delete(name);
    }
    this.power.forget(name);
    this.deps.logger.info(`[Frames] ${name} removed`);
    this.#dirty();
  }

  // --- photos sent to one frame (PIXD-174; sent-photos.js has the files and decides how long one stays) ---------

  /** Sent photos no record names and no start may delete. @param {string[]} guids */
  keepUnclaimed(guids) {
    if (guids.length === this.unclaimed.size && guids.every((guid) => this.unclaimed.has(guid))) return;
    this.unclaimed = new Set(guids);
    this.#dirty();
  }

  /** Does a frame name a sent photo it has no record of? Removed ones and records known to be damaged aside, a record
   * says another id than it did. @param {string} name @param {Set<string>} damaged */
  #missesSent(name, damaged) {
    const client = this.clients.get(name);
    return !!client && [...this.photosInUse(client)].some((guid) => guid.startsWith("sent-") && !damaged.has(guid) &&
      !client.gone?.includes(guid) && !client.sent?.some((photo) => photo.guid === guid));
  }

  /** Sent photos are shown without their date now (sent-photos.js SENT_POLICY): then none is kept. */
  forgetTaken() {
    for (const client of this.clients.values()) {
      if (!client.sent?.some((photo) => photo.taken !== undefined)) continue;
      client.sent = client.sent.map(({ taken: _, ...photo }) => photo);
      this.#dirty();
    }
  }

  /** @param {string} name @param {SentPhoto} photo */
  addSent(name, photo) {
    const client = this.get(name);
    client.sent = [...(client.sent ?? []), photo];
    this.#dirty();
  }

  /** A draft made from a photo that is there already starts with that one's look and crops.
   * @param {string} name @param {{guid: string, source: string}} from @param {{guid: string, source: string}} to `source`: the file's fingerprint (smart-crop.js)
   * @returns {{look: string|null, cropped: boolean}} its own look, and whether it has a crop somebody made */
  likeSent(name, from, to) {
    const client = this.get(name);
    const look = client.photoLooks?.[from.guid] ?? null;
    let cropped = false;
    if (look) client.photoLooks = { ...client.photoLooks, [to.guid]: look };
    for (const [slot, saved] of Object.entries(client.crops ?? {})) {
      const [guid, aspect] = slot.split("/");
      if (guid !== from.guid || saved.source !== from.source || !client.crops) continue;
      client.crops[`${to.guid}/${aspect}`] = { source: to.source, crop: { ...saved.crop } };
      cropped = true;
    }
    this.#dirty();
    return { look, cropped };
  }

  /** The page chose a sent photo for the frame: now it is the newest one, whenever it was uploaded.
   * @param {string} name @param {string} guid */
  markSent(name, guid) {
    const client = this.get(name);
    const photo = client.sent?.find((one) => one.guid === guid);
    if (!photo) return;
    const own = { ...photo, sentAt: this.deps.clock.now() };
    delete own.replaced;
    client.sent = [
      ...(client.sent ?? []).filter((one) => one !== photo).map((one) => (one.sentAt === null ? one : { ...one, replaced: /** @type {const} */ (true) })),
      own,
    ];
    this.#dirty();
  }

  /** A sent photo whose file cannot be read (three failed decodes). No sync will bring another file, so a choice of it
   * is taken back, as when a photo is hidden. Its record stays, so the page can say what happened.
   * @param {string} name @param {string} guid @returns {boolean} it is a sent photo */
  withdrawSent(name, guid) {
    const client = this.get(name);
    if (!client.sent?.some((photo) => photo.guid === guid)) return false;
    for (const state of this.#playbacks(client)) withdraw(state, (one) => one === guid, this.#choose);
    this.#dirty();
    return true;
  }

  /** A sent photo is gone, with what was set for it alone. What still names it is taken back, as when a photo is
   * hidden. @param {string} name @param {string} guid */
  dropSent(name, guid) {
    const client = this.get(name);
    for (const state of this.#playbacks(client)) withdraw(state, (one) => one === guid, this.#choose);
    client.sent = client.sent?.filter((photo) => photo.guid !== guid);
    const named = this.photosInUse(client);
    const gone = [...(client.gone ?? []), guid].filter((one) => named.has(one));
    if (gone.length) client.gone = gone;
    else delete client.gone;
    delete client.photoLooks?.[guid];
    delete client.decodeFailures?.[guid];
    for (const slot of Object.keys(client.crops ?? {})) if (slot.startsWith(`${guid}/`)) delete client.crops?.[slot];
    this.#dirty();
  }

  /** The photos a frame shows or waits for, and those its current wake started from or offered: a retry can still
   * ask for them. @param {ClientRecord} client @returns {Set<string>} */
  photosInUse(client) {
    /** @type {Set<string>} */
    const used = new Set();
    for (const state of [...this.#playbacks(client), client.wake?.base, { current: client.wake?.offered }])
      for (const guid of [state?.current?.guid, state && "playlist" in state ? state.playlist.next : null,
        state && "comparisonPhoto" in state ? state.comparisonPhoto : null])
        if (guid) used.add(guid);
    return used;
  }

  /** A sent photo the frame neither shows nor waits for. Its crop and look are the page's until it is sent: no
   * change of the frame's picture. @param {string} name @param {string} guid */
  idleSent(name, guid) {
    const client = this.get(name);
    return !!client.sent?.some((photo) => photo.guid === guid) && !this.photosInUse(client).has(guid);
  }

  /** @param {string} name @param {import('./smart-crop.js').SmartInput} input @param {import('./smart-crop.js').Rect|null} crop */
  setCrop(name, input, crop) {
    const client = this.get(name);
    const crops = client.crops ??= {};
    if (crop) crops[input.slot] = { source: input.source, crop };
    else delete crops[input.slot];
    if (client.type === "openpaper" && client.settings.fit === "smart" && !this.idleSent(name, input.slot.split("/")[0]))
      this.openPaperAction(name, "Smart fill");
    this.#dirty();
  }

  /** @param {(guid: string, source: string) => boolean} stale */
  pruneCrops(stale) {
    let changed = false;
    for (const client of this.clients.values()) {
      if (!client.crops) continue;
      for (const [slot, saved] of Object.entries(client.crops)) {
        if (stale(slot.split("/")[0], saved.source)) {
          delete client.crops[slot];
          changed = true;
        }
      }
    }
    if (changed) this.#dirty();
  }

  // --- settings --------------------------------------------------------------

  /** @param {string} name @returns {ClientRecord} */
  get(name) {
    const client = this.clients.get(name);
    if (!client) throw new HttpError(404, "unknown_client", `No frame named ${name}`);
    return client;
  }

  /** @param {ClientRecord} client */
  schemaOf(client) {
    return schemaFor(client.type, client.reported?.settings);
  }

  /**
   * The page changes a frame's name or settings.
   *  - server-owned settings (inkplate): stored; each change raises
   *    settings_rev, the frame gets them at its next sync
   *  - frame-owned settings (ipad): not stored; they go to the frame as one
   *    `set` command, and what the frame reports afterwards is the truth
   *
   * @param {string} name
   * @param {{displayName?: unknown, room?: unknown, settings?: Record<string, unknown>}} patch
   */
  update(name, patch) {
    const client = this.get(name);
    // Everything is checked before anything changes: a refused patch leaves the frame as it was.
    if (patch.displayName !== undefined && (typeof patch.displayName !== "string" || patch.displayName.length > 60))
      throw new HttpError(400, "invalid_request", "displayName is a text of at most 60 characters");
    if (patch.room !== undefined && (typeof patch.room !== "string" || patch.room.trim().length > 40))
      throw new HttpError(400, "invalid_request", "room is a text of at most 40 characters");
    if (patch.settings !== undefined && (!patch.settings || typeof patch.settings !== "object" || Array.isArray(patch.settings)))
      throw new HttpError(400, "invalid_request", "settings is an object of key → value");
    let values = patch.settings;
    if (client.type === "openpaper" && values) {
      if (values.mixing !== undefined && values.dither !== undefined && values.mixing !== values.dither)
        throw new HttpError(400, "invalid_setting", "Conflicting mixing and dither");
      if (values.look !== undefined && (typeof values.look !== "string" || !LOOKS.includes(values.look)))
        throw new HttpError(400, "invalid_setting", "Unknown look");
      values = picturePatch(values);
    }
    const taken = values !== undefined ? this.#checkSettings(client, values) : null;
    const byFrame = CLIENT_TYPES[client.type].settingsBy === "frame";
    // A frame that owns its settings gets them as one set command. It is queued first: a frame that
    // cannot take one yet refuses it here, before the name or the room changed.
    if (taken && byFrame) {
      const changed = Object.fromEntries(
        Object.entries(taken).filter(([key, value]) => JSON.stringify(client.settings[key]) !== JSON.stringify(value)),
      );
      if (Object.keys(changed).length) this.enqueue(name, "set", changed);
    }
    if (typeof patch.displayName === "string") client.displayName = patch.displayName.trim();
    if (typeof patch.room === "string") client.room = patch.room.trim();
    if (taken && !byFrame) {
      const changed = Object.keys(taken).filter((key) => JSON.stringify(client.settings[key]) !== JSON.stringify(taken[key]));
      if (changed.length) {
        // A stored preference need not change the panel. Keep its revision
        // visible to the page without cancelling a pending button or
        // extending test mode when no letters change.
        let inactive = false;
        if (client.type === "openpaper") {
          // Keep the deployed tag salt. The variant key and BMP already
          // include the effective picture, independently of schedule edits.
          client.etagRev ??= client.rev;
          // A sent photo never has a number, and a date only where it was kept, whatever is set for them.
          const sent = this.#playbacks(client).map((state) => state.testCard ? undefined
            : client.sent?.find((photo) => photo.guid === (state.playlist.next ?? state.current?.guid)));
          const own = sent.every((photo) => photo !== undefined);
          const undated = own && sent.every((photo) => !photo?.taken);
          const drawn = (/** @type {Record<string, unknown>} */ settings) =>
            own ? { ...settings, number: "off", ...(undated ? { date: "off" } : {}) } : settings;
          const both = [client.settings, { ...client.settings, ...taken }].map(drawn);
          const seen = (/** @type {string} */ key) =>
            letterSetting(key) ? both.some((settings) => pixelCaption(settings, !!client.testCard, !!client.comparisonPhoto))
              : own && ["date", "number"].includes(key) ? both[0][key] !== both[1][key]
                : own && key === "caption_inset" ? both.some((settings) => settings.date !== "off") : true;
          inactive = !changed.some(seen);
        }
        client.rev += 1;
        for (const key of changed) client.settings[key] = taken[key];
        if (client.type === "openpaper" && !inactive) this.openPaperSettingsChanged(name, changed);
      }
    }
    this.#dirty();
    return client;
  }

  /**
   * Check setting values against the frame's schema.
   *
   * @param {ClientRecord} client
   * @param {Record<string, unknown>} values
   * @returns {Record<string, unknown>} the values, normalised
   * @throws {HttpError} 400 invalid_setting
   */
  #checkSettings(client, values) {
    const schema = this.schemaOf(client);
    /** @type {Record<string, unknown>} */
    const taken = {};
    for (const [key, value] of Object.entries(values)) {
      const spec = schema[key];
      const checked = checkValue(spec, value);
      if (!checked.ok)
        throw new HttpError(400, "invalid_setting", `${key}: ${checked.reason}`, { key });
      // A change from the page lands on the grid of a range with a step (the
      // frame ignores a value off it, iPad settings v2); what a frame reports
      // is taken as it is.
      if (spec?.kind === "range" && spec.step && typeof value === "number") {
        // On the raw value (checkValue rounds to three decimals, finer than a step may be).
        const steps = (value - spec.from) / spec.step;
        if (Math.abs(steps - Math.round(steps)) > 1e-6)
          throw new HttpError(400, "invalid_setting", `${key}: in steps of ${spec.step} from ${spec.from}`, { key });
        // The grid point itself, as precise as the step and its start are written.
        // Decimals as written, also in exponent form (1e-7 has 7, 1.5e-7 has 8).
        const places = (/** @type {number} */ n) => {
          const [mantissa, exponent] = String(n).toLowerCase().split("e");
          return Math.min(20, Math.max(0, (mantissa.split(".")[1] ?? "").length - Number(exponent ?? 0)));
        };
        taken[key] = Number((spec.from + Math.round(steps) * spec.step).toFixed(Math.max(places(spec.step), places(spec.from))));
        continue;
      }
      taken[key] = checked.value;
    }
    // "Chosen years" needs at least one year (the frame ignores it without).
    if (("range" in taken || "range_years" in taken) && schema.range && schema.range_years) {
      const range = "range" in taken ? taken.range : client.settings.range;
      const years = "range_years" in taken ? taken.range_years : client.settings.range_years;
      if (range === "years" && (!Array.isArray(years) || years.length === 0))
        throw new HttpError(400, "invalid_setting", "range_years: pick at least one year for the chosen years", { key: "range_years" });
    }
    return taken;
  }

  /**
   * How a frame stands. A frame that owns its settings (ipad) reports them
   * in `settings`; they are taken as they are (keys and values its schema
   * knows). `ignored` names the keys of the last `set` the frame could not
   * take; `done` lists the commands it carried out.
   *
   * @param {string} name
   * @param {Record<string, unknown>} body
   * @returns {ClientRecord}
   */
  report(name, body) {
    const client = this.get(name);
    const now = this.deps.clock.now();
    client.lastSeenAt = now;
    const capabilities = /** @type {any} */ (body.capabilities);
    if (capabilities && typeof capabilities === "object" && !Array.isArray(capabilities)) {
      const viewport = capabilities.viewport;
      client.reported = {
        ...(client.type === "ipad" && [viewport?.width, viewport?.height].every(n => Number.isInteger(n) && n > 0 && n <= 16384)
          ? { viewport: { width: viewport.width, height: viewport.height } } : {}),
        commands: Array.isArray(capabilities.commands)
          ? capabilities.commands.filter((/** @type {unknown} */ c) => typeof c === "string" && c.length <= 40).slice(0, 32)
          : undefined,
        settings:
          capabilities.settings && typeof capabilities.settings === "object" && !Array.isArray(capabilities.settings)
            ? capabilities.settings
            : undefined,
      };
    }
    if (
      CLIENT_TYPES[client.type].settingsBy === "frame" &&
      body.settings &&
      typeof body.settings === "object" &&
      !Array.isArray(body.settings)
    ) {
      const schema = this.schemaOf(client);
      /** @type {Record<string, unknown>} */
      const mirrored = {};
      for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (body.settings))) {
        const checked = checkValue(schema[key], value);
        if (checked.ok) mirrored[key] = checked.value;
      }
      client.settings = mirrored;
    }
    if (Array.isArray(body.ignored))
      client.ignored = body.ignored.filter((k) => typeof k === "string" && k.length <= 40).slice(0, 32);
    if (Array.isArray(body.done)) {
      const done = new Set(body.done.filter((id) => typeof id === "string"));
      const before = client.commands.length;
      for (const command of client.commands) {
        if (!done.has(command.id)) continue;
        // The keys this report says the frame could not take belong to its
        // last set only, and only those that set carried count; a report
        // without `ignored` says nothing about them.
        const args = command.args;
        const ignored = args && command.id === client.lastSet?.id && Array.isArray(body.ignored)
          ? `; ignored: ${client.ignored.filter((key) => Object.hasOwn(args, key)).map(logWord).join(", ") || "none"}`
          : "";
        this.#logCommand(name, command, `done after ${((now - command.at) / 1000).toFixed(1)} s${ignored}`);
      }
      client.commands = client.commands.filter((command) => !done.has(command.id));
      // Carried-out commands must not come back after a crash: written before
      // the answer that confirms them (the route calls saveIfNeeded).
      if (client.commands.length !== before) this.ackPending = true;
      if (client.lastSet && client.lastSet.status === "pending" && done.has(client.lastSet.id))
        client.lastSet = { ...client.lastSet, status: "done" };
    }
    const previousSource = client.state?.albumSource;
    client.state = normaliseState(body, client.state);
    if (client.type === "ipad" && previousSource !== client.state.albumSource && this.legacyGuids.size)
      this.#hiddenChanged();
    // shown_at from a frame clock that is off (or a made-up value) is not
    // used: only a time from the last three days up to ten minutes ahead.
    const photo = /** @type {any} */ (client.state.photo);
    if (typeof photo?.shownAt === "number" && (photo.shownAt < now - 3 * 86_400_000 || photo.shownAt > now + 600_000))
      photo.shownAt = undefined;
    // next_at is a change still to come: from a few minutes back (a clock a
    // little off, a report on its way) to a day ahead (the longest interval).
    const state = /** @type {any} */ (client.state);
    if (typeof state.nextAt === "number" && (state.nextAt < now - 600_000 || state.nextAt > now + 86_400_000 + 600_000))
      state.nextAt = undefined;
    // night_until likewise: the night's end, at most a day ahead.
    if (typeof state.nightUntil === "number" && (state.nightUntil < now - 600_000 || state.nightUntil > now + 86_400_000 + 600_000))
      state.nightUntil = undefined;
    // A photo chosen in the page, handed with a sync, holds (every sync
    // hands the same list again: one before the frame's next change, or one
    // whose download failed) until the frame shows it has moved on: it
    // reports the chosen photo, another photo than the one it showed when
    // the list went out, or a picture drawn after that.
    const chosen = client.playlist;
    // Only a fresh report counts, never inherited telemetry.
    const fresh = text(/** @type {any} */ (body.photo)?.id, 64) ?? text(body.showing, 64);
    if (fresh) {
      const said = this.said.get(client) ?? new Map();
      this.reports += 1;
      this.said.set(client, said.set(String(state?.photo?.id ?? fresh).split("-")[0].toUpperCase(), this.reports));
    }
    if (chosen?.next) {
      const flat = (/** @type {string} */ guid) => guid.replace(/-/g, "").toUpperCase();
      const shown = String(state?.photo?.id ?? "").split("-")[0].toUpperCase();
      // The old playlist can have reached the choice before its first
      // handout. Only a fresh report counts, never inherited telemetry.
      const reported = text(/** @type {any} */ (body.photo)?.id, 64) ?? text(body.showing, 64);
      const reached = reported && (shown === flat(chosen.next) || flat(reported) === flat(chosen.next));
      const moved = shown !== "" && chosen.nextFrom != null && shown !== flat(chosen.nextFrom);
      const drawnSince = typeof state?.photo?.shownAt === "number" && typeof chosen.nextHandedAt === "number" && state.photo.shownAt > chosen.nextHandedAt;
      if (reached || (chosen.nextHanded && (moved || drawnSince))) {
        chosen.next = null;
        chosen.nextHanded = false;
        chosen.nextFrom = null;
        chosen.nextHandedAt = null;
        chosen.beforeChoice = null;
      }
    }
    this.#tellPower(name, body, now);
    this.#dirty("state");
    return client;
  }

  /** Only what this report itself says: the state keeps older values. @param {string} name @param {Record<string, unknown>} body @param {number} at */
  #tellPower(name, body, at) {
    const battery = /** @type {{v?: number, pct?: number, charging?: boolean, leftMin?: number}} */ (normaliseState(body, null).battery);
    this.power.told(name, { at, volts: battery.v, percent: battery.pct, charging: battery.charging, left: battery.leftMin });
  }

  // --- the slideshow of an e-paper frame (PIXD-193) ----------------------------

  /** @param {ClientRecord} client @returns {boolean} pixdcon runs this frame's slideshow, so the page can pause it here */
  pausable(client) {
    const type = CLIENT_TYPES[client.type];
    return !type.capabilities.includes("commands") && type.commands.includes("pause");
  }

  /**
   * Pause or resume an e-paper frame's slideshow. Nothing else changes: its
   * pointer, its order, its schedule and what waits for it stay, so a resume
   * goes on where the show stood (a picture whose time passed meanwhile
   * changes at the frame's next timer wake or sync). Saying the same again
   * changes nothing.
   *
   * @param {string} name @param {boolean} paused
   * @returns {boolean} whether it is paused now
   * @throws {HttpError} 409 no_commands for a frame that runs its own show
   */
  pause(name, paused) {
    const client = this.get(name);
    if (!this.pausable(client))
      throw new HttpError(409, "no_commands", `A ${client.type} runs its own slideshow; send it the command`);
    if ((client.paused === true) !== paused) {
      if (paused) client.paused = true;
      else delete client.paused;
      this.deps.logger.info(`[Frames] ${name} slideshow ${paused ? "paused" : "resumed"} from the page`);
      this.#dirty();
    }
    return client.paused === true;
  }

  // --- commands --------------------------------------------------------------

  /** @param {ClientRecord} client @returns {string[]} */
  commandsOf(client) {
    return client.reported?.commands ?? CLIENT_TYPES[client.type].commands;
  }

  /**
   * Queue a command for a frame and wake its poll. `set` carries setting
   * values in `args`, checked against the frame's choices.
   *
   * @param {string} name
   * @param {unknown} command
   * @param {unknown} [args] for set: {key: value, …}
   */
  enqueue(name, command, args) {
    const client = this.get(name);
    if (!CLIENT_TYPES[client.type].capabilities.includes("commands"))
      throw new HttpError(409, "no_commands", `A ${client.type} takes no commands${this.pausable(client) ? " but pause and resume" : ""}`);
    if (typeof command !== "string" || !this.commandsOf(client).includes(command))
      throw new HttpError(400, "invalid_command", `Commands: ${this.commandsOf(client).join(", ")}`);
    /** @type {Record<string, unknown>|undefined} */
    let checked;
    if (command === "set") {
      // Only a frame that said it takes `set` gets one: its reported choices
      // are what the values are checked against.
      if (!client.reported?.commands?.includes("set"))
        throw new HttpError(409, "no_set", "This frame has not reported that it takes set; wait for its first state");
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length === 0)
        throw new HttpError(400, "invalid_command", "set needs args: {setting: value, …}");
      checked = this.#checkSettings(client, /** @type {Record<string, unknown>} */ (args));
    }
    this.#dropExpired(name, client);
    /** @type {{id: string, name: string, args?: Record<string, unknown>, at: number}} */
    const entry = { id: `c${client.nextCommand++}`, name: command, at: this.deps.clock.now() };
    if (checked) {
      entry.args = checked;
      client.lastSet = { id: entry.id, args: checked, at: entry.at, status: "pending" };
    }
    client.commands.push(entry);
    this.#logCommand(name, entry, "queued");
    if (client.commands.length > MAX_COMMANDS) {
      const pushedOut = /** @type {typeof entry} */ (client.commands.shift());
      this.#logCommand(name, pushedOut, `dropped: queue full (${MAX_COMMANDS})`);
    }
    const poll = this.polls.get(name);
    if (poll) {
      this.polls.delete(name);
      poll.wake.abort();
      poll.resolve(this.#deliverable(name, client));
    }
    this.#dirty();
    return entry;
  }

  /**
   * One info line per step of a command (PIXD-154): queued, done (with the
   * time from queued to done), expired or dropped. Names the frame, the id,
   * the command and a set's setting keys, never their values.
   *
   * @param {string} name
   * @param {{id: string, name: string, args?: Record<string, unknown>}} command
   * @param {string} step
   */
  #logCommand(name, command, step) {
    const keys = command.args ? ` (${Object.keys(command.args).map(logWord).join(", ")})` : "";
    this.deps.logger.info(`[Frames] ${name} command ${command.id} ${logWord(command.name)}${keys} ${step}`);
  }

  /** @param {string} name @param {ClientRecord} client */
  #dropExpired(name, client) {
    const now = this.deps.clock.now();
    const before = client.commands.length;
    for (const command of client.commands)
      if (now - command.at > COMMAND_TTL_MS) this.#logCommand(name, command, `expired: not done within ${COMMAND_TTL_MS / 1000} s`);
    client.commands = client.commands.filter((command) => now - command.at <= COMMAND_TTL_MS);
    // Written soon, so a restart does not find the lapsed command again (and
    // log its expiry twice).
    if (client.commands.length !== before) this.saveSoon();
    if (
      client.lastSet?.status === "pending" &&
      !client.commands.some((command) => command.id === client.lastSet?.id)
    )
      client.lastSet = { ...client.lastSet, status: "expired" };
  }

  /** @param {string} name @param {ClientRecord} client */
  #deliverable(name, client) {
    this.#dropExpired(name, client);
    return client.commands.map(({ id, name: command, args }) => (args ? { id, name: command, args } : { id, name: command }));
  }

  /**
   * The commands for a frame, waiting up to `waitMs` for one.
   *
   * @param {string} name
   * @param {number} waitMs
   * @param {AbortSignal} [signal] the request went away
   * @returns {Promise<Array<{id: string, name: string, args?: Record<string, unknown>}>>}
   */
  async waitForCommands(name, waitMs, signal) {
    const client = this.get(name);
    const ready = this.#deliverable(name, client);
    if (ready.length || waitMs <= 0 || this.stopped) return ready;
    const earlier = this.polls.get(name);
    if (earlier) {
      this.polls.delete(name);
      earlier.wake.abort();
      earlier.resolve([]);
    }
    return new Promise((resolve) => {
      const wake = new AbortController();
      const entry = { resolve, wake };
      this.polls.set(name, entry);
      const onGone = () => wake.abort();
      signal?.addEventListener("abort", onGone, { once: true });
      void this.deps.clock.sleep(waitMs, wake.signal).then(() => {
        signal?.removeEventListener("abort", onGone);
        if (this.polls.get(name) === entry) {
          this.polls.delete(name);
          resolve(this.clients.has(name) ? this.#deliverable(name, this.get(name)) : []);
        }
      });
    });
  }

  // --- views -----------------------------------------------------------------

  /** @returns {Array<{name: string} & Record<string, unknown>>} every frame, for the page (no token hash) */
  list() {
    return [...this.clients].map(([name, client]) => this.view(name, client));
  }

  /** @param {string} name @param {ClientRecord} [client] */
  view(name, client = this.get(name)) {
    // A set the frame never fetched lapses after 30 s, also while nobody polls.
    this.#dropExpired(name, client);
    const type = CLIENT_TYPES[client.type];
    const committed = this.beforeOffer.get(client) ?? client;
    return {
      name,
      type: client.type,
      typeLabel: type.label,
      displayName: client.displayName,
      room: client.room,
      capabilities: type.capabilities,
      // What POST …/commands takes for it: a frame's own commands, or pause and resume of a slideshow pixdcon runs.
      commands: type.capabilities.includes("commands") ? this.commandsOf(client) : [...type.commands],
      schema: this.schemaOf(client),
      settingsBy: type.settingsBy,
      settings: client.settings,
      settingsRev: client.rev,
      ignored: client.ignored,
      lastSet: client.lastSet,
      state: client.state,
      power: this.power.of(name, client),
      lastSeenAt: client.lastSeenAt,
      lastSyncAt: client.lastSyncAt,
      pairedAt: client.pairedAt,
      pendingCommands: client.commands.length,
      // PIXD-193. `paused`: what the page set. `pauseTaken`: the frame has it. OpenPaper always (pixdcon decides at
      // each fetch); an Inkplate once a sync handed it the list that goes with it (one picture, or its round again).
      ...(this.pausable(client) ? {
        paused: client.paused === true,
        pauseTaken: client.type === "openpaper" || (client.playlist.paused === true) === (client.paused === true),
      } : {}),
      ...(client.type === "openpaper" ? {
        photoLooks: client.photoLooks ?? {},
        // Newest first: a draft of the page, on its way, on the frame, or past (kept to be sent again); broken: its
        // file cannot be read. One that was replaced is told of only while the frame has it or waits for it: what a
        // wake alone still names is about to be deleted and is no offer to send it again.
        sent: (client.sent ?? []).filter(({ guid, replaced }) => !replaced || committed.playlist.next === guid || committed.current?.guid === guid)
          .map(({ guid, at, sentAt, width, height }) => ({
            guid, at, sentAt, width, height,
            state: undecodable(client, guid) ? "broken" : sentAt === null ? "draft" : committed.playlist.next === guid ? "waiting"
              : committed.current?.guid === guid ? "showing" : "past",
          })).reverse(),
        testCard: committed.testCard === true,
        testMode: client.testMode && client.testMode.until > this.deps.clock.now() ? { startedAt: client.testMode.startedAt, until: client.testMode.until } : null,
        nextFetchAt: committed.nextFetchAt ?? null,
        pictureActions: (committed.pictureActions ?? []).map(
          ({ id, kind, at, etag, sentAt, deliveredAt, cancelled }) => ({
            id, kind, at, sentAt: sentAt ?? null, deliveredAt,
            status: cancelled ? "cancelled" : deliveredAt !== null ? "delivered" : etag !== null ? "sent" : "pending",
          })),
      } : {}),
    };
  }

  /** A sync happened (for "last seen" and the playlist pointer). @param {string} name */
  synced(name) {
    const client = this.get(name);
    client.lastSyncAt = client.lastSeenAt = this.deps.clock.now();
    client.stateAfterSync = false;
    this.#dirty("state");
  }

  /**
   * What a frame said in its sync about drawing captions itself (each sync
   * says it again; without caps=captions the server draws them, as in 2.0).
   * @param {string} name @param {boolean} captions
   */
  drawsCaptions(name, captions) {
    const client = this.get(name);
    if (client.captions === captions) return;
    client.captions = captions;
    this.#dirty();
  }

  /** A POST /state arrived (after a sync it ends the frame's wake-up). @param {string} name */
  stated(name) {
    const client = this.get(name);
    client.lastStateAt = this.deps.clock.now();
    client.stateAfterSync = true;
  }

  /**
   * The photo the page chose to come next on an inkplate (null: the frame's
   * own order). It goes out with the next sync's list.
   * @param {string} name @param {string|null} guid
   */
  chooseNext(name, guid) {
    this.decided.set(this.get(name), this.#decisions(this.get(name)) + 1);
    for (const state of this.#playbacks(this.get(name))) this.#choose(state, guid);
    this.#dirty();
  }

  /** @param {Playback} client @param {string|null} guid */
  #choose(client, guid) {
    cancelPending(client, target => target.kind === "photo");
    // A choice that went out but the frame has not moved on from is taken
    // back (or replaced): the next sync goes on from the playlist as it was
    // before it (its rounds, and where in them the frame stood). The list it
    // was handed stays the one the page estimates with until then.
    if (client.playlist.nextHanded && client.playlist.beforeChoice) client.playlist.resume = client.playlist.beforeChoice;
    client.playlist.beforeChoice = null;
    client.playlist.next = guid;
    client.playlist.nextHanded = false;
    client.playlist.nextFrom = null;
    client.playlist.nextHandedAt = null;
  }

  /**
   * Remember the playlist handed out (inkplate).
   *
   * @param {string} name
   * @param {import("./playlist.js").PlaylistState} playlist
   */
  rememberPlaylist(name, playlist) {
    this.get(name).playlist = playlist;
    this.#dirty();
  }
}

/** @param {unknown} v @param {number} max */
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : undefined);
/** @param {unknown} v */
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** @param {any} v @returns {boolean} an entry of `sent` as sent-photos.js wrote it (the id is a file name) */
const sentPhoto = (v) =>
  v && typeof v.guid === "string" && /^sent-[0-9a-f]{32}$/.test(v.guid) && Number.isFinite(v.at) &&
  (v.sentAt === null || Number.isFinite(v.sentAt)) && [v.width, v.height, v.bytes].every((n) => Number.isSafeInteger(n) && n > 0);

/** Its date, if it has one, is a day (sent-photos.js takenDay), and it was replaced or not. @param {SentPhoto} photo @returns {SentPhoto} */
function datedSent({ taken, replaced, ...photo }) {
  const day = typeof taken === "string" && /^\d{4}-\d\d-\d\d$/.test(taken) ? { taken } : {};
  return { ...photo, ...day, ...(replaced === true ? { replaced } : {}) };
}

/**
 * The sent photos a frame's record in clients.json names and the store has not taken over: entries that are damaged,
 * all of them when the frame is.
 *
 * @param {any} raw @param {SentPhoto[]} [kept]
 * @returns {{guids: string[], named: boolean}} their ids; `named`: every entry has one, so none is lost unseen
 */
function lostSent(raw, kept = []) {
  if (!raw || typeof raw !== "object") return { guids: [], named: false };
  const entries = Array.isArray(raw.sent) ? raw.sent : raw.sent === undefined ? [] : [raw.sent];
  const ids = entries.map((/** @type {unknown} */ entry) => JSON.stringify(entry).match(/sent-[0-9a-f]{32}(?![0-9a-f])/g) ?? []);
  return {
    guids: ids.flat().filter((/** @type {string} */ guid) => !kept.some((photo) => photo.guid === guid)),
    named: ids.every((/** @type {string[]} */ found) => found.length > 0),
  };
}

/** Three wakes could not decode this sent photo. @param {ClientRecord} client @param {string} guid */
export const undecodable = (client, guid) => (client.decodeFailures?.[guid]?.count ?? 0) >= 3;

/** @param {any} v @returns {PictureOffer|null} */
function reviveOffer(v) {
  return v && typeof v.etag === "string" && Number.isSafeInteger(v.pictureRevision) &&
    Number.isSafeInteger(v.hiddenRev) ? v : null;
}

/**
 * A stored OpenPaper wake, or null. A file of the release before carries `expected` (a hash of server state the
 * wake was once compared with) and `base.retryButton`: neither is read any more and neither is written back.
 * @param {any} v @returns {ClientRecord["wake"]}
 */
function reviveWake(v) {
  const pointer = (/** @type {any} */ p) =>
    p && typeof p.guid === "string" && Number.isFinite(p.since) && typeof p.etag === "string";
  if (!v || !Number.isFinite(v.at) || typeof v.signature !== "string" || !v.base?.playlist ||
      (v.base.current && !pointer(v.base.current)) ||
      // A photo's id or none: what is read here must not stop the other frames from loading.
      !["string", "undefined"].includes(typeof (v.base.playlist.next ?? undefined))) return null;
  const { current, playlist, testCard, comparisonPhoto, resumeNormal } = v.base;
  return {
    at: v.at,
    signature: v.signature,
    base: { current: current ?? null, playlist, testCard: testCard === true,
      choiceId: num(v.base.choiceId), cardId: num(v.base.cardId),
      comparisonPhoto: typeof comparisonPhoto === "string" ? comparisonPhoto : null, resumeNormal: resumeNormal === true },
    ...(pointer(v.offered) ? { offered: v.offered } : {}),
    ...(v.real && Number.isFinite(v.real.at) && (v.real.validator === null || typeof v.real.validator === "string")
      ? { real: { at: v.real.at, validator: v.real.validator, preparedAt: num(v.real.preparedAt),
          ...(v.real.body === true ? { body: true } : {}) } } : {}),
  };
}

/**
 * A playlist kept to go back to (before a choice of the page), or null.
 * @param {any} v @returns {import("./playlist.js").PlaylistState|null}
 */
function storedPlaylist(v) {
  if (!v || typeof v !== "object" || !Array.isArray(v.rounds) || !Array.isArray(v.handed)) return null;
  return {
    seed: typeof v.seed === "string" ? v.seed : "r1",
    order: v.order === "random" ? "random" : v.order === "date" ? "date" : undefined,
    rounds: v.rounds.filter((/** @type {unknown} */ r) => Array.isArray(r)).slice(-2),
    seeds: Array.isArray(v.seeds) ? v.seeds.filter((/** @type {unknown} */ x) => typeof x === "string").slice(-2) : [],
    handed: v.handed.filter((/** @type {any} */ h) => h && typeof h.guid === "string" && Number.isInteger(h.round)),
    at: typeof v.at === "string" ? v.at : null,
    handedAt: Number(v.handedAt) || undefined,
  };
}

/** The schedule stored with a playlist, or undefined. @param {any} v */
const scheduleOf = (v) => {
  if (!v || typeof v !== "object" || !Number.isFinite(v.intervalMin)) return undefined;
  const night =
    v.night && typeof v.night.start === "string" && typeof v.night.end === "string"
      ? { start: v.night.start, end: v.night.end }
      : null;
  return { intervalMin: Number(v.intervalMin), night };
};
/** epoch seconds (number or digits) → ms, or undefined @param {unknown} v */
const shownAtOf = (v) => {
  const seconds = typeof v === "string" && /^\d{9,11}$/.test(v) ? Number(v) : num(v);
  return seconds !== undefined && seconds > 1e9 && seconds < 1e10 ? Math.round(seconds * 1000) : undefined;
};
/** epoch seconds (number) → ms, or undefined (also for anything outside 2001…2286) @param {unknown} v */
const epochMs = (v) => {
  const seconds = num(v);
  return seconds !== undefined && seconds > 1e9 && seconds < 1e10 ? Math.round(seconds * 1000) : undefined;
};
/** Does a report name another photo than the previous state? @param {any} b @param {any} photo @param {any} previous */
const photoChanged = (b, photo, previous) => {
  const id = text(photo.id, 64) ?? text(b.showing, 64);
  return id !== undefined && id !== previous?.photo?.id;
};

/**
 * Keep what the page shows of a state report, in one shape for both frame
 * types (the inkplate's flat keys are mapped).
 *
 * @param {Record<string, unknown>} body
 * @param {Record<string, unknown>|null} previous
 */
export function normaliseState(body, previous) {
  const b = /** @type {any} */ (body);
  const battery = b.battery && typeof b.battery === "object" ? b.battery : {};
  const photo = b.photo && typeof b.photo === "object" ? b.photo : {};
  const position = b.position && typeof b.position === "object" ? b.position : {};
  const snapshot = "photo" in b || "showing" in b || typeof b.playing === "boolean";
  /** @type {Record<string, unknown>} */
  const state = {
    release: text(b.release, 40) ?? text(b.fw, 40) ?? previous?.release,
    albumSource: b.album_source === "photos-shared-album" || b.album_source === "sharedstreams"
      ? b.album_source : previous?.albumSource,
    playing: typeof b.playing === "boolean" ? b.playing : previous?.playing,
    photo: {
      id: text(photo.id, 64) ?? text(b.showing, 64) ?? /** @type {any} */ (previous?.photo)?.id,
      taken: text(photo.taken, 10) ?? /** @type {any} */ (previous?.photo)?.taken,
      // When the picture went up on the screen (epoch s from the frame,
      // stored in ms): the start of its step rule (contract 2.0.2).
      shownAt: shownAtOf(photo.shown_at ?? b.shown_at) ?? (photoChanged(b, photo, previous) ? undefined : /** @type {any} */ (previous?.photo)?.shownAt),
    },
    position: num(position.index) !== undefined ? { index: num(position.index), total: num(position.total) } : previous?.position,
    battery: {
      v: num(battery.v) ?? num(Number(b.battery_v)) ?? /** @type {any} */ (previous?.battery)?.v,
      pct: num(battery.pct) ?? num(b.battery_pct) ?? /** @type {any} */ (previous?.battery)?.pct,
      charging: typeof battery.charging === "boolean" ? battery.charging : /** @type {any} */ (previous?.battery)?.charging,
      leftMin: num(battery.left_min) ?? num(b.battery_left_min) ?? /** @type {any} */ (previous?.battery)?.leftMin,
    },
    cached: num(b.cached) ?? previous?.cached,
    link: text(b.link, 40) ?? previous?.link,
    error: b.error === null ? undefined : text(b.error, 200) ?? previous?.error,
    // iPad (2.1.0): when the next photo comes and how the screen is. A report
    // that says what the frame shows (photo or playing) is a whole snapshot:
    // a missing next_at means the show stands (paused, one photo, night). A
    // report without either (only done/ignored) changes neither.
    nextAt: snapshot ? epochMs(b.next_at) : epochMs(b.next_at) ?? /** @type {any} */ (previous)?.nextAt,
    // iPad night mode: when the night ends (only during it, or after "night now").
    nightUntil: snapshot ? epochMs(b.night_until) : epochMs(b.night_until) ?? /** @type {any} */ (previous)?.nightUntil,
    screen: SCREENS.has(b.screen) ? b.screen : snapshot ? undefined : /** @type {any} */ (previous)?.screen,
    // iPad: what holds the show right now ("night": a dark night; "battery":
    // "Bitte laden" on the photo at 5 % or less), null when nothing does. A
    // snapshot without it means nothing holds it; a report that leaves it
    // out keeps it; any other value (null, or one pixdcon does not know)
    // says nothing holds it that the page could name.
    held: HOLDS.has(b.held) ? b.held : snapshot || "held" in b ? undefined : /** @type {any} */ (previous)?.held,
    // Inkplate: "Anzeige" in the frame's menu hides date, number and the
    // battery marks at the frame until it is switched back (Markus via INK);
    // every POST /state says it. A report without it keeps the last word.
    marksHidden: typeof b.marks_hidden === "boolean" ? b.marks_hidden : /** @type {any} */ (previous)?.marksHidden,
  };
  return state;
}

/** How an iPad's screen can be. */
const SCREENS = new Set(["on", "dim", "off"]);
/** What can hold an iPad's show. */
const HOLDS = new Set(["night", "battery"]);
