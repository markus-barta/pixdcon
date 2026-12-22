/** PIXD-195. Exercise the real HTTP routes, store, clock, render queue and
 * byte cache. Only the worker and device are doubles. Disable speculative
 * warm-up so two revisions see the same renderer availability. Generate
 * the complete input tape before either service answers a request.
 *
 * Each seed reports probe and real GET records separately. Collect
 * violations through the end of the sequence so a failing revision still
 * produces a complete measurement, then fail with the seed and trace.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import sharp from "sharp";
import { waitFor } from "../helpers/harness.js";
import { pixelText } from "../../src/frames/pixel-font.js";
import { encodeBmp } from "../../src/frames/spectra.js";

/** @typedef {Awaited<ReturnType<typeof import("../helpers/openpaper-stack.js").stack>>} Stack */
/** @typedef {{guid:string, kind:string}} Target */
/** @typedef {Target & {focus:number|null, orientation:number, method:string, brightness:number, look:string}} Pixels */
/** @typedef {{tag:string, key?:string, pixels?:Pixels, digest:string}} Panel */
/** @typedef {{target?:Target, sent?:string, superseded?:string, delivered?:boolean}} ExpectedAction */
/** @typedef {ReturnType<typeof tape>[number]} Event */
const page = "/api/v2/frames/clients/paper";
const night = { start: "23:00", end: "07:00" };
const vienna = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Vienna", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
});

/** @param {number} seed @param {string[]} [more] events beside the ones every tape has */
function tape(seed, more = []) {
  let x = Math.imul(seed, 0x9e3779b1) >>> 0;
  /** @param {number} n */
  const roll = n => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
  const names = [
    "timer", "button", "motion", "reset", "lost body", "restart", "evict",
    "choose", "step", "again", "pause", "resume", "test mode", "comparison",
    "card", "leave", "hide", "restore", "remove", "turn", "night", "interval",
    "brightness", "focus", "busy", "lost picture", "delay", "timer", "timer", "button", ...more,
  ];
  for (let i = 0; i < 6; i++) names.push(names[roll(names.length)]);
  for (let i = names.length - 1; i > 0; --i) {
    const j = roll(i + 1);
    [names[i], names[j]] = [names[j], names[i]];
  }
  const steps = ["first", ...names, "settle", "timer"].map(name => ({
    name, index: roll(4), gap: [61_000, 360_000, 1_800_000, 10_800_000][roll(4)],
    edit: roll(6), delay: [50, 140, 320, 5350][roll(4)],
  }));
  // The shuffled events alone need not reach a stable pause, a wrap or
  // an evicted full-quality offer. Exercise each wake on that same panel
  // in random order so the no-redraw and latency checks always have a
  // known positive control. Keep the four schedule/selection edits distinct.
  const reasons = ["timer", "motion", "reset", "button"];
  const shuffled = Array.from({ length: reasons.length }, () => reasons.splice(roll(reasons.length), 1)[0]);
  return steps.concat(["isolate", ...shuffled, "refocus"]
    .map((name, edit) => ({ name, index: roll(4), gap: 61_000, edit, delay: 0 })));
}

/** PIXD-174: a photo sent to the frame alone, as the page uploads it. */
const sentEvents = ["send", "send", "send", "send again", "draft", "take back", "take back", "timer", "timer", "button"];
/** @param {string} guid */
const isSent = guid => guid.startsWith("sent-");
/** One file per test process; every upload gets an id of its own. */
const upload = sharp({ create: { width: 40, height: 60, channels: 3, background: "#806040" } }).jpeg().toBuffer();

/** @param {Buffer} body */
const digest = body => createHash("sha256").update(body).digest("hex");

/** Place the known words directly in transport coordinates. Check all
 * pixels, including the white field, on both Auto shapes.
 * @param {Buffer} body @param {boolean} landscape */
export function waitingBmp(body, landscape) {
  const { mask, width, height } = pixelText("Preparing picture", "small");
  const expected = new Uint8Array(1200 * 1600).fill(6);
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    for (let j = 0; j < 64; j++) {
      const x = (landscape ? 800 : 600) - width * 4 + i % width * 8 + j % 8;
      const y = (landscape ? 600 : 800) - height * 4 + Math.floor(i / width) * 8 + Math.floor(j / 8);
      expected[landscape ? (1599 - x) * 1200 + y : y * 1200 + x] = 0;
    }
  }
  return body.equals(encodeBmp(expected));
}

/** @param {Target|undefined} expected @param {Pixels|undefined} actual */
const matches = (expected, actual) => !!actual && (!expected ||
  (expected.kind === actual.kind && (!expected.guid || expected.guid === actual.guid)));

/** All generated windows span midnight in Vienna. A transfer takes at
 * most 46 s, so it cannot straddle both ends of a window.
 * @param {number} at @param {typeof night|null} window */
function dark(at, window) {
  if (!window) return false;
  const local = vienna.format(at);
  return local >= window.start || local < window.end;
}

/** @param {number} since @param {number} minutes @param {typeof night|null} window @param {number} at */
function due(since, minutes, window, at) {
  const interval = minutes * 60_000;
  const next = since + interval;
  if (dark(at, window)) return false;
  // No early tolerance across night. Once that night has ended a
  // daylight timer is necessarily late.
  return at >= next || (!dark(next, window) && at >= next - Math.min(120_000, interval * 0.03));
}

/** @param {Stack} s @param {number} seed @param {()=>Promise<void>} upgrade @param {Event[]} [script]
 * @param {boolean} [untilRemoved] a sent photo stays until it is removed or left (SENT_POLICY.stay, PIXD-197) */
async function sequence(s, seed, upgrade, script = tape(seed), untilRemoved = false) {
  const clients = () => s.frames().clients;
  const c = () => clients().get("paper");
  const op = () => s.frames().openpaper;
  const now = () => s.clock.now();
  // Freeze availability when the HTTP handler gets the answer. A late
  // job can publish during the socket transfer, too late to change it.
  let atAnswer = now();
  let cache = new Map(op().cache.entries);
  const observeAnswers = () => {
    const service = op();
    const get = service.current.bind(service);
    service.current = async (...args) => {
      const answer = await get(...args);
      atAnswer = now();
      cache = new Map(service.cache.entries);
      return answer;
    };
  };
  observeAnswers();
  const current = () => c().current?.guid ?? null;
  const photos = s.photos.slice();
  // Inputs and observed BMPs own playback. The store is only the subject
  // of assertions. The four photos are in date order, with just one left
  // when the tape switches to random order and shape matching.
  /** @type {Set<string>} */
  const hidden = new Set();
  const visible = () => photos.map(p => p.guid).filter(g => s.album.photo(g) && !hidden.has(g));
  // The photos sent to this frame. The frame may show them, but no step
  // and no due timer goes to one: `visible` stays the album's.
  /** @type {Set<string>} */
  const own = new Set();
  let latest = "";
  /** @param {string} guid */
  const eligible = guid => visible().includes(guid) || own.has(guid);
  const model = {
    photo: /** @type {string|null} */ (null), place: /** @type {string|null} */ (null), since: 0, photoTag: "", upgrade: false,
    choice: /** @type {Target|undefined} */ (undefined),
    card: /** @type {Target|undefined} */ (undefined),
    owed: false, paused: false, until: 0, served: false, resume: false, changed: true,
    interval_min: 30, night: /** @type {typeof night|null} */ (night), brightness: 1, look: "natural",
  };
  const testing = () => model.until > now();
  /** No timer goes on from this photo. @param {string|null} guid */
  const stays = guid => model.paused || (untilRemoved && !!guid && own.has(guid));
  const eligibleChoice = () => model.choice && eligible(model.choice.guid) ? model.choice : undefined;
  const activeCard = () => model.card && (model.card.kind === "card" || eligible(model.card.guid))
    ? model.card : undefined;
  /** Where the album stands behind a photo: at the photo itself, or, for
   * a sent one, at the album photo that was up before it.
   * @param {string|null} guid */
  const placeOf = guid => guid && isSent(guid) ? model.place : guid;
  /** @param {string|null} from */
  const successor = from => {
    const at = placeOf(from);
    return visible().find(g => !at || g > at) ?? visible()[0];
  };
  const metrics = { redraws: 0, missing: 0, night: 0, extra: 0, falseDelivery: 0, unavailable: 0, due: 0, own: 0 };
  const legs = { probe: 0, real: 0, completed: 0, lost: 0 };
  let shuffledDraws = 0;
  /** @type {string[]} */
  const violations = [];
  /** @type {string[]} */
  const trace = [];
  /** @param {string} why */
  const fail = why => violations.push(trace.length + " " + why);
  /** @type {Map<string,Pixels>} */
  const pictures = new Map();
  /** @type {Map<number,ExpectedAction>} */
  const ledger = new Map();
  /** @param {Target|undefined} target @param {string} why */
  const supersede = (target, why) => {
    if (!target) return;
    for (const entry of ledger.values()) {
      if (entry.target === target && !entry.delivered) entry.superseded = why;
    }
  };
  /** Hidden, or, a sent one, removed. @param {string} guid */
  const hide = guid => {
    if (isSent(guid)) own.delete(guid);
    else hidden.add(guid);
    if (latest === guid) latest = "";
    if (model.choice?.guid === guid) {
      supersede(model.choice, "choice hidden");
      model.choice = undefined;
    }
    if (model.card?.guid === guid) {
      supersede(model.card, "comparison hidden");
      model.card = undefined;
    }
    if (isSent(guid)) s.frames().sent.remove("paper", guid);
    else clients().hide("paper", guid.toUpperCase(), "device");
  };
  const exitTest = () => {
    model.until = 0;
    if (model.served) model.resume = true;
    model.served = false;
  };
  /** @type {Panel|null} */
  let panel = null;
  let sensor = 1;
  let busy = false;
  let delay = 0;
  let hideDuringRender = false;
  let scheduleDuringRender = false;
  let probeCost = 0;
  let probing = false;
  const render = s.render.renderSpectra;
  /** @param {string} guid @param {Record<string,unknown>} options @param {string} kind */
  const draw = async (guid, options, kind) => {
    if (busy) throw Object.assign(new Error("worker busy"), { code: "POOL_UNAVAILABLE" });
    if (probing) probeCost += delay;
    if (delay) await s.clock.advance(delay);
    if (hideDuringRender && kind !== "card" && visible().length > 1) {
      hideDuringRender = false;
      hide(guid);
    }
    if (scheduleDuringRender) {
      scheduleDuringRender = false;
      model.interval_min = model.interval_min === 30 ? 60 : 30;
      model.changed = true;
      if (testing()) model.until = now() + 900_000;
      clients().update("paper", { settings: { interval_min: model.interval_min } });
    }
    const bytes = await render(guid, { ...options, kind });
    if (isSent(guid) && (options.number || options.taken)) fail("I10 a sent photo with a number or a date");
    const focus = /** @type {{x:number}|null} */ (options.focus);
    pictures.set(digest(bytes), {
      guid, kind, focus: focus?.x ?? null, orientation: Number(options.orientation), method: String(options.dither),
      brightness: Number(options.brightness), look: String(options.look),
    });
    return bytes;
  };
  s.render.renderSpectra = (file, options) => draw(basename(file, ".jpg"), options, "photo");
  s.render.renderSpectraCard = options => draw("test-card", options ?? {}, "card");
  s.render.renderSpectraComparison = (file, options) => draw(basename(file, ".jpg"), options, "comparison");
  await s.patch({ fit: "fill", orientation: "auto", order: "date", interval_min: 30,
    ...(seed % 3 === 0 ? { look: "natural" } : {}) });

  // Keep the intended targets even if the server drops a choice or
  // cancels the wrong action. A previously sent tag can still be named
  // by a validator after a replacement was requested.
  /** @param {string} name @param {"probe"|"real"|"event"} [leg]
   * @param {string|null} [validator] @param {Panel|null} [offer] */
  const inspect = (name, leg = "event", validator = null, offer = null) => {
    trace.push(leg + " " + name);
    if (leg !== "event") legs[leg]++;
    for (const action of c().pictureActions ?? []) {
      // Settings (including setup and migration) apply to the next
      // effective offer. Navigation and cards are registered by input.
      const entry = ledger.get(action.id) ?? {};
      ledger.set(action.id, entry);
      if (entry.delivered) continue;
      const carries = !entry.superseded && matches(entry.target, offer?.pixels);
      if (action.deliveredAt !== null) {
        if (!validator || (entry.sent !== validator && !(carries && offer?.tag === validator))) {
          if (leg === "real") metrics.falseDelivery++;
          fail("I5 delivery without the carrying validator " + action.kind + " " + (entry.superseded ?? ""));
        }
        // A valid acknowledgement retagged with the *next* picture is
        // a separate bookkeeping failure, not a false delivery.
        if (action.etag !== validator) fail("I5 delivery retagged " + action.kind);
        entry.delivered = true;
      } else {
        if (action.etag && action.etag !== entry.sent && (!carries || action.etag !== offer?.tag))
          fail("I5 stamp on the wrong picture " + action.kind);
        // A stamp is a claim. Record evidence only from the actual
        // offer, even if the server failed to stamp it.
        if (carries && offer?.pixels) {
          entry.sent = offer.tag;
          if (!entry.target?.guid) entry.target = { kind: offer.pixels.kind, guid: offer.pixels.guid };
        }
      }
      if (offer?.pixels && !carries && entry.target !== model.choice)
        entry.superseded ??= "another picture offered";
      if (action.cancelled && !entry.superseded && !entry.delivered)
        fail("I5 cancellation without supersession " + action.kind);
    }
    if (panel && !panel.tag) fail("I1 picture without a validator");
  };

  /** @param {string} path @param {Record<string,unknown>} [body] @param {string} [method] */
  const action = async (path, body = {}, method = "POST") => {
    const before = current();
    const id = c().pictureRevision;
    const r = await s.call(method, page + path, body);
    assert.equal(r.status, 200, path);
    if (before !== current()) fail("I6 page moved the frame");
    if (model.until && !testing()) exitTest();
    let target;
    if (path === "/next") {
      const available = visible();
      const from = eligibleChoice()?.guid ?? model.photo;
      const at = from ? available.indexOf(from) : 0;
      const back = () => {
        // From a sent photo back to the one it covers, or, when that may
        // not be shown any more, to the nearest before it.
        const all = photos.map(p => p.guid);
        for (let i = all.indexOf(model.place ?? all[0]), n = 0; n < all.length; n++)
          if (available.includes(all[(i - n + all.length) % all.length])) return all[(i - n + all.length) % all.length];
        return available[0];
      };
      const guid = typeof body.photo === "string" ? body.photo
        : body.step === 1 ? successor(from) : from && isSent(from) ? back()
        : available[(Math.max(0, at) + available.length - 1) % available.length];
      if (r.body.next?.guid !== guid) fail("I6 wrong navigation target " + guid);
      supersede(model.choice, "new choice");
      supersede(model.card, "page navigation");
      model.card = undefined;
      target = model.choice = { kind: "photo", guid };
    } else if (path === "/test-card" || (path === "/comparison-card" && method === "POST")) {
      const comparison = activeCard();
      const guid = comparison?.kind === "comparison" ? comparison.guid : eligibleChoice()?.guid ??
        (model.photo && eligible(model.photo) ? model.photo : successor(model.photo));
      supersede(model.card, "new card");
      target = model.card = path === "/test-card" ? { kind: "card", guid: "test-card" } : { kind: "comparison", guid };
    } else if (path === "/comparison-card") {
      const ended = model.card?.kind === "comparison";
      if (r.body.ended !== ended) fail("I6 wrong comparison exit");
      if (ended) {
        supersede(model.card, "back to photos");
        model.card = undefined;
        target = { kind: "photo", guid: "" };
      }
    } else if (path === "/commands") model.paused = body.name === "pause";
    else if (path === "/test-mode") {
      if (body.enabled) model.until = now() + 900_000;
      else exitTest();
    } else if (body.settings) {
      if (Object.entries(body.settings).some(([key, value]) =>
        JSON.stringify(Reflect.get(model, key)) !== JSON.stringify(value))) {
        model.changed = true;
        if (testing()) model.until = now() + 900_000;
      }
      Object.assign(model, body.settings);
    }
    if (target) {
      model.owed = false;
      for (const entry of ledger.values()) {
        if (entry.target?.guid === "") entry.superseded ??= "new navigation after exit";
      }
      if (id === c().pictureRevision) fail("I5 no action recorded for " + path);
      ledger.set(Number(c().pictureRevision), { target });
      model.changed = true;
      if (testing()) model.until = now() + 900_000;
    }
    inspect(method + " " + path + JSON.stringify(body));
  };
  /** @param {Record<string,unknown>} settings */
  const patch = settings => action("", { settings }, "PATCH");
  const restart = async (migrate = false) => {
    const before = current();
    if (migrate) {
      await upgrade();
      if (model.card?.kind !== "card") model.changed = true;
    } else await s.restart();
    observeAnswers();
    if (before !== current()) fail("I3 restart moved the frame");
    inspect(migrate ? "migrate" : "restart");
  };

  /** @param {Event} item @param {string} reason */
  const wake = async (item, reason) => {
    await s.clock.advance(item.gap);
    if (model.until && !testing()) exitTest();
    const base = model.photo;
    const place = placeOf(base);
    const startCard = model.card;
    const button = reason === "button";
    const loses = item.name === "lost body";
    const options = { wake: reason, headers: { "X-OpenPaper-Orientation": String(sensor) } };
    const held = !!base && eligible(base) && !button && !model.owed && !model.choice;
    const before = JSON.stringify([c().current, c().playlist, !!c().testCard]);
    const probeStart = now();
    probeCost = 0;
    probing = true;
    if (item.name === "evict") delay = 5350;
    s.device.wakes++;
    const probe = await s.device.probe(options);
    probing = false;
    delay = 0;
    if (JSON.stringify([c().current, c().playlist, !!c().testCard]) !== before) fail("I3 probe committed playback");
    if (held && (probeCost > 150 || now() - probeStart > 150)) fail("I8 discarded probe waited " + probeCost);
    // The device discards this response. Retain the contract assertion
    // without charging any of its status, pixels or sleep to the panel.
    if (probe.status !== 200 || !Number(probe.headers.get("content-length")))
      fail("I1 unconditional probe without picture");
    inspect(reason + " " + probe.status, "probe");
    // Force the delayed and invalidated jobs onto the real leg.
    if (item.name === "delay") {
      await op().jobs.clear();
      delay = item.delay;
      scheduleDuringRender = item.edit === 0;
      hideDuringRender = item.edit === 1;
    }
    if (loses && item.edit === 2) await action("/next", { photo: visible()[0] });
    const store = clients();
    const save = store.save.bind(store);
    if (item.name === "night") {
      const before = c().nextFetchAt;
      store.save = async () => {
        await save();
        if (c().nextFetchAt === before) return;
        store.save = save;
        await s.clock.advance(500);
        model.night = { ...night, start: item.index % 2 ? "21:00" : "23:00" };
        if (testing()) model.until = now() + 900_000;
        assert.equal((await s.patch({ night: model.night })).status, 200);
      };
    }
    let stepped = false;
    let navigation = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const validator = panel?.tag ?? null;
      const arrival = now();
      const previous = current();
      const old = panel;
      const timer = reason === "timer";
      const inTest = testing();
      const owed = model.owed && timer;
      const pressed = (button || owed) && !stepped;
      const dueTimer = timer && !owed && !stays(base) && !model.resume && !model.upgrade &&
        !inTest && !!validator && validator === model.photoTag &&
        due(model.since, model.interval_min, model.night, arrival);
      const r = await s.call("GET", s.credentials.path, undefined, {
        ...s.device.headers(options), ...(validator ? { "If-None-Match": validator } : {}),
      });
      const tag = r.headers.get("etag") ?? "";
      const sleep = Number(r.headers.get("x-openpaper-sleep-seconds"));
      const body = r.status === 200 && Buffer.isBuffer(r.body) && r.body.length > 0;
      const hash = body ? digest(r.body) : "";
      const pixels = pictures.get(hash);
      const lost = loses && !attempt && body;
      const completed = !lost && (body || r.status === 304);
      const redraw = body && tag !== validator;
      const transfer = !body ? 0 : redraw ? 46000 : 9000;
      if (r.status === 503) { metrics.unavailable++; fail("I7 real unavailable"); }
      let missing = !body && (!old || r.status !== 304);
      if (missing) fail("I1 missing picture " + r.status);
      if (r.status === 304 && (r.body.length !== 0 || !validator)) fail("I1 invalid 304");
      if (body && !pixels && !waitingBmp(r.body, sensor % 2 === 0)) {
        missing = true;
        fail("I1 invalid waiting BMP");
      }
      if (lost) legs.lost++;
      if (completed) {
        legs.completed++;
        if (!Number.isInteger(sleep) || sleep < 60 || sleep > 86400) fail("I2 invalid sleep");
        const alarm = atAnswer + sleep * 1000;
        if (atAnswer >= model.until && (dark(alarm, model.night) || dark(alarm + transfer, model.night))) {
          metrics.night++;
          fail("I2 night alarm");
        }
      }

      // Re-read our own eligibility after a possible mid-render hide.
      // A retry can only step if this wake has yet to offer its photo.
      const card = pressed && startCard === model.card ? undefined : activeCard();
      const choice = eligibleChoice();
      const move = !base || !eligible(base) || pressed || dueTimer || !!choice;
      const guid = card?.guid ?? choice?.guid ?? (stepped ? model.photo : move ? successor(place) : base);
      const kind = card?.kind ?? "photo";
      const expected = guid ? op().request("paper", guid, !!card) : null;
      const fast = guid && kind !== "comparison" ? op().request("paper", guid, !!card, true) : null;
      const ready = expected && cache.get(expected.key);
      const emergency = fast && cache.get(fast.key);
      const key = body && pixels ? [...cache.values()].find(row => row.hash === hash)?.key : undefined;
      const answer = body ? { tag, digest: hash, pixels, key } : old;
      const heldTest = timer && inTest && !model.changed && !model.upgrade && !pressed && !choice &&
        !!old && old.tag === validator && (card || !move) && old.pixels?.guid === guid && old.pixels?.kind === kind;
      const alreadyShown = old?.pixels && expected && old.key === expected.key && !model.upgrade &&
        (kind === "card" || old.pixels.focus === (s.frames().faces[expected.guid]?.box?.x ?? null));
      const pending = !alreadyShown && (busy || delay > 0) && !ready && (old?.pixels || !emergency) &&
        (!body || !pixels || old?.digest === hash);
      const offered = (body || r.status === 304) && !pending && !!answer?.pixels;
      if (body && old?.digest === hash && (expected?.key === old?.key || !pixels))
        fail("I4 repeated unchanged picture");
      if (pixels && pixels.kind !== "card" && !eligible(pixels.guid)) fail("I7 excluded picture");
      if (body && tag === validator && old?.digest !== hash) fail("I4 reused validator on changed bytes");
      if (completed && redraw) {
        metrics.redraws++;
        panel = answer;
      }
      if (r.status >= 400) panel = null;
      if (completed && heldTest && panel?.digest !== old?.digest) fail("I4 test timer changed held picture");
      if (completed && expected && !heldTest) {
        if (!panel?.pixels && (ready || emergency)) {
          missing = true;
          fail("I1 waiting despite ready bytes");
        }
        // Check the physical bytes even for a 200 that firmware skipped.
        // Cache readiness is evidence of availability, never of display.
        if (ready && (!redraw || hash === old?.digest) && old?.key !== expected.key)
          fail("I4 retained stale key despite ready bytes");
        if (!pending) {
          const shown = panel?.pixels;
          const calibrated = seed % 3 === 0 && kind !== "comparison" &&
            shown?.method === "jarvis-judice-ninke" && !ready && (!old?.pixels || button);
          const method = seed % 3 === 0 && !calibrated ? "feedback" : "jarvis-judice-ninke";
          if (shown?.kind !== kind || shown?.guid !== guid) fail("I6 expected " + kind + " " + guid);
          if (shown && (shown.orientation !== (sensor % 2 ? 0 : 90) || shown.method !== method ||
              shown.brightness !== model.brightness || shown.look !== model.look))
            fail("I4 wrong orientation, look, method or brightness");
          if (shown && kind !== "card" && shown.focus !== (s.frames().faces[expected.guid]?.box?.x ?? null))
            fail("I9 stale focus");
          if (ready && panel?.digest !== ready.hash) fail("I4 wrong ready bytes");
        } else if (old && panel?.digest !== old.digest) fail("I6 pending changed the panel");
      }
      if (missing) metrics.missing++;
      if (button && !navigation && current() !== previous && current() !== guid) {
        metrics.extra++;
        fail("I3 skipped first successor or stepped twice");
      }
      if (dueTimer && !card && !choice && base && eligible(base) && guid !== base) {
        metrics.due++;
        if (!pending && (current() !== guid || panel?.pixels?.guid !== guid)) fail("I3 due timer did not step");
      }
      if (offered && guid && answer?.pixels) {
        if (!card) {
          if (!stepped && (move || model.resume || (model.upgrade && !stays(guid)) ||
              (timer && !inTest && !stays(base) && validator !== model.photoTag &&
                arrival >= model.since + model.interval_min * 60_000)))
            model.since = arrival;
          // Re-anchor on the observed offer after checking it, so a
          // historical skip cannot make every later press look wrong.
          model.photo = answer.pixels.kind === "photo" ? answer.pixels.guid : guid;
          model.place = place;
          if (isSent(model.photo)) metrics.own++;
          model.photoTag = answer.tag;
          stepped = true;
          supersede(model.card, "returned to photos");
          model.card = undefined;
          if (choice) model.choice = undefined;
          if (pressed) model.owed = false;
        }
        model.served = inTest;
        model.resume = false;
        model.changed = item.name === "night";
        model.upgrade = seed % 3 === 0 && answer.pixels.method === "jarvis-judice-ninke";
      } else if (button && !stepped && !card) model.owed = true;
      if (current() !== model.photo) fail("I3 wrong playback pointer " + model.photo);
      if ((c().playlist.next ?? null) !== (model.choice?.guid ?? null)) fail("I5 wrong pending choice");
      if (!!c().retryButton !== model.owed) fail("I3 wrong button debt");
      if (completed && !pending && panel?.pixels?.kind === "photo" && panel.pixels.guid !== current())
        fail("I3 panel and pointer disagree");
      inspect(reason + " " + r.status + " " + current() + (lost ? " lost" : ""), "real", validator,
        offered ? answer : null);
      if (body) await s.clock.advance(lost ? 8900 + 15000 : transfer);
      if (!lost) break;
      await s.clock.advance(1000);
      if (item.edit === 0) await restart();
      if (item.edit === 1) await patch({ interval_min: 60 });
      if (item.edit === 2 || item.edit === 3) {
        const guid = model.photo;
        if (guid && eligible(guid)) {
          await action("/next", { photo: guid });
          navigation = true;
        }
      }
      if (item.edit === 4) await restart(true);
      if (item.edit === 5) await action("/test-card");
    }
    store.save = save;
    delay = 0;
    hideDuringRender = scheduleDuringRender = busy = false;
    await waitFor(() => !op().jobs.pending.size);
  };

  // The upload and everything done to a draft is the page's alone.
  const receive = async () => {
    const before = JSON.stringify([c().current, c().playlist, c().pictureRevision, c().pictureActions, c().testMode]);
    const r = await s.upload(await upload);
    assert.equal(r.status, 201);
    const guid = r.body.guid;
    for (const look of ["vivid", null])
      assert.equal((await s.call("PATCH", `${page}/photos/${guid}/look`, { look })).status, 200);
    own.add(guid);
    if (before !== JSON.stringify([c().current, c().playlist, c().pictureRevision, c().pictureActions, c().testMode]))
      fail("I6 a draft changed the frame");
    inspect("draft");
    return guid;
  };

  let isolated = false;
  for (const item of script) {
    const { name, index } = item;
    const photo = photos[index];
    const available = visible();
    const guid = available[index % available.length];
    const before = current();
    if (isolated && name !== "refocus") {
      const edits = [
        { interval_min: [5, 15, 60, 180][index] }, { night: { ...night, start: index % 2 ? "20:00" : "22:00" } },
        { order: "random" }, { match_orientation: true },
      ];
      await patch(edits[item.edit - 1]);
      await op().jobs.clear();
      inspect("evict " + name);
      const n = metrics.redraws;
      await wake({ ...item, name: "evict" }, name);
      if (current() !== before || n !== metrics.redraws) fail("I4 stable one-photo pause changed on " + name);
      continue;
    }
    switch (name) {
      case "isolate":
        shuffledDraws = metrics.redraws;
        if (testing()) await action("/test-mode", { enabled: false });
        await action("/commands", { name: "pause" });
        s.photos.splice(0, s.photos.length, photo);
        hidden.delete(photo.guid);
        clients().unhide("paper", photo.guid.toUpperCase(), "device");
        inspect("one eligible " + photo.guid);
        await patch({ order: "date", match_orientation: false, interval_min: 30, night: null });
        await action("/next", { photo: photo.guid });
        await op().rendered("paper", photo.guid);
        await wake(item, "motion");
        if (current() !== photo.guid) fail("I6 paused manual choice");
        isolated = true;
        continue;
      case "refocus":
        s.frames().faces[guid] = { faces: 1, box: { x: 0.85, y: 0.1, w: 0.1, h: 0.2 } };
        inspect(name);
        await op().rendered("paper", guid);
        await wake(item, "motion");
        continue;
      case "first": case "timer": case "settle": await wake(item, "timer"); continue;
      case "motion": case "reset": case "button": await wake(item, name); continue;
      case "lost body": await wake(item, "button"); continue;
      case "busy": busy = true; await op().jobs.clear(); await wake(item, "motion"); continue;
      case "delay": await wake(item, "motion"); continue;
      case "lost picture": panel = null; await wake(item, "reset"); continue;
      case "turn": sensor = (sensor + 1 + 2 * (index % 2)) % 4; await wake(item, "motion"); continue;
      case "step": await action("/next", { step: index % 2 ? 1 : -1 }); continue;
      case "again": case "choose":
        await action("/next", { photo: name === "again" && model.photo && eligible(model.photo) ? model.photo : guid });
        if (name === "again") await wake(item, "motion");
        continue;
      case "pause": case "resume":
        await action("/commands", { name });
        await wake(item, "timer");
        continue;
      case "test mode": await action("/test-mode", { enabled: !testing() }); continue;
      case "comparison": await action("/comparison-card"); continue;
      case "card": await action("/test-card"); continue;
      case "leave": await action("/comparison-card", {}, "DELETE"); continue;
      case "interval":
        await patch({ interval_min: index % 2 ? 5 : 60 });
        await wake(item, "motion");
        continue;
      case "night":
        await patch({ night: null });
        await wake(item, "reset");
        await wake({ ...item, name: "check alarm" }, "motion");
        continue;
      case "brightness": await patch({ brightness: [0.8, 0.9, 1.1, 1.2][index] }); continue;
      case "look": await patch({ look: "vivid", brightness: 1 }); continue;
      case "restart": await restart(); continue;
      case "evict":
        await wake({ ...item, name: "before eviction" }, "motion");
        await op().jobs.clear();
        inspect(name);
        await wake(item, index % 2 ? "motion" : "timer");
        continue;
      case "focus": {
        const name = model.photo ?? guid;
        s.frames().faces[name] = { faces: 1, box: { x: index / 5, y: 0, w: 0.1, h: 0.2 } };
        inspect("focus");
        await wake(item, "motion");
        continue;
      }
      case "draft": await receive(); break;
      case "send": case "send again":
        latest = name === "send" || !latest ? await receive() : latest;
        await action("/next", { photo: latest });
        if (index % 2) await wake(item, "motion");
        continue;
      case "take back":
        if (latest) hide(latest);
        break;
      case "hide":
        if (available.length > 1) hide(guid);
        break;
      case "remove":
        if (available.length > 1 && s.photos.includes(photo)) s.photos.splice(s.photos.indexOf(photo), 1);
        break;
      case "restore":
        hidden.clear();
        for (const p of photos) {
          if (!s.photos.includes(p)) s.photos.push(p);
          clients().unhide("paper", p.guid.toUpperCase(), "device");
        }
        break;
      default: assert.fail(name);
    }
    if (before !== current()) fail("I6 background advance");
    inspect(name);
  }
  return { metrics, legs, shuffledDraws, violations, trace };
}

/** @param {typeof import("../helpers/openpaper-stack.js").stack} stack
 * @param {typeof import("./openpaper.test.js").upgradeCaptions} upgrade */
export function propertySequences(stack, upgrade) {
  // Keep the 300 differential tapes unchanged. This short positive
  // control requires a draw for each edit and a due step from a to b.
  test("OpenPaper: property checks require changed pixels and a due timer step", async t => {
    const s = await stack(t, undefined, undefined, false);
    const script = ["first", "brightness", "motion", "turn", "look", "motion", "timer"]
      .map(name => ({ name, index: 0, gap: name === "timer" ? 1_800_000 : 61_000, edit: 0, delay: 0 }));
    const { metrics, violations, trace } = await sequence(s, 1, () => upgrade(s), script);
    assert.deepEqual(violations, [], trace.join(" / "));
    assert.equal(metrics.redraws, 5);
    assert.equal(metrics.due, 1);
  });
  // The same for a sent photo: drawn once, then the album goes on behind
  // the photo that was up before it (a, sent, b, sent, removed, c).
  test("OpenPaper sequences: the property model follows a sent photo and the album's place behind it", async t => {
    const s = await stack(t, undefined, undefined, false);
    const script = ["first", "send", "timer", "send", "take back", "timer"]
      .map(name => ({ name, index: 1, gap: name === "timer" ? 1_800_000 : 61_000, edit: 0, delay: 0 }));
    const { metrics, violations, trace } = await sequence(s, 1, () => upgrade(s), script);
    assert.deepEqual(violations, [], trace.join(" / "));
    assert.deepEqual([metrics.own, metrics.due, metrics.redraws], [2, 1, 5]);
    assert.match(trace.at(-1) ?? "", / c$/);
  });
  // One that is to stay until it is removed (PIXD-197): due timers leave it
  // up and draw nothing, and once it is gone the album is on time again.
  test("OpenPaper sequences: the property model keeps a sent photo that stays, and follows the album once it is removed", async t => {
    const s = await stack(t, undefined, undefined, false, { stay: "until-removed" });
    const script = ["first", "send", "timer", "timer", "timer", "take back", "timer", "timer"]
      .map(name => ({ name, index: 1, gap: name === "timer" ? 1_800_000 : 61_000, edit: 0, delay: 0 }));
    const { metrics, violations, trace } = await sequence(s, 1, () => upgrade(s), script, true);
    assert.deepEqual(violations, [], trace.join(" / "));
    assert.deepEqual([metrics.own, metrics.due, metrics.redraws], [4, 1, 4]);
    assert.match(trace.at(-1) ?? "", / c$/);
  });
  // Seeds 1 to 300 keep their tapes. The 30 after them have the events of a
  // sent photo in between (PIXD-174), the last 15 with one that stays
  // (PIXD-197). Each of the two has a run of its own (package.json).
  for (let seed = 1; seed <= 345; seed++) {
    const more = seed > 300 ? sentEvents : [];
    const untilRemoved = seed > 330;
    test("OpenPaper properties: " + (more.length ? "sent photo " + (untilRemoved ? "that stays " : "") : "") + "seed " + seed, async t => {
      const start = "2026-12-10T" + (17 + seed % 5) + ":29:51Z";
      const s = await stack(t, start, undefined, false, untilRemoved ? { stay: "until-removed" } : {});
      const { metrics, legs, shuffledDraws, violations, trace } = await sequence(s, seed, () => upgrade(s), tape(seed, more), untilRemoved);
      t.diagnostic("PIXD195 " + JSON.stringify({ seed, leg: "probe", requests: legs.probe }));
      t.diagnostic("PIXD195 " + JSON.stringify({ seed, leg: "real", requests: legs.real,
        completed: legs.completed, lost: legs.lost, ...metrics, shuffledDraws }));
      assert.deepEqual(violations, [], "seed " + seed + "\n" + trace.join(" / "));
      if (more.length) assert.ok(metrics.own, "a sent photo was on the frame");
    });
  }
}
