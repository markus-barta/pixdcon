/** PIXD-195. Exercise the real HTTP routes, store, clock, render queue and
 * byte cache. Only the worker and device are doubles. Disable speculative
 * warm-up so two revisions see the same renderer availability. Generate
 * the complete input tape before either service answers a request.
 *
 * The diagnostic for each seed is also the differential record. Collect
 * violations through the end of the sequence so a failing revision still
 * produces a complete measurement, then fail with the seed and trace.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { waitFor } from "../helpers/harness.js";

/** @typedef {Awaited<ReturnType<typeof import("./openpaper.test.js").stack>>} Stack */
/** @typedef {{guid:string, kind:string, focus:number|null, orientation:number, method:string}} Pixels */
/** @typedef {{tag:string, key?:string, pixels?:Pixels, digest:string}} Panel */
const page = "/api/v2/frames/clients/paper";
const night = { start: "23:00", end: "07:00" };
const vienna = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Vienna", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
});

/** @param {number} seed */
function tape(seed) {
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
    "brightness", "focus", "busy", "lost picture", "delay", "timer", "timer", "button",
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

/** @param {Buffer} body */
const digest = body => createHash("sha256").update(body).digest("base64url");

/** @param {Stack} s @param {number} seed @param {()=>Promise<void>} upgrade */
async function sequence(s, seed, upgrade) {
  const script = tape(seed);
  const clients = () => s.frames().clients;
  const c = () => clients().get("paper");
  const op = () => s.frames().openpaper;
  const now = () => s.clock.now();
  const testing = () => (c().testMode?.until ?? 0) > now();
  const current = () => c().current?.guid ?? null;
  const photos = s.photos.slice();
  const visible = () => photos.map(p => p.guid).filter(g =>
    s.album.photo(g) && !clients().hiddenFor("paper").has(g.toUpperCase()));
  const card = () => c().testCard && (!c().comparisonPhoto || visible().includes(String(c().comparisonPhoto)));
  const target = () => card() ? c().comparisonPhoto ?? "test-card" : current();
  const metrics = { redraws: 0, missing: 0, night: 0, extra: 0, falseDelivery: 0, unavailable: 0 };
  let shuffledDraws = 0;
  /** @type {string[]} */
  const violations = [];
  /** @type {string[]} */
  const trace = [];
  /** @param {string} why */
  const fail = why => violations.push(trace.length + " " + why);
  /** @type {Map<string,Pixels>} */
  const pictures = new Map();
  /** @type {Map<number,{kind:string,guid:string|null}>} */
  const targets = new Map();
  /** @type {Map<number,string>} */
  const sent = new Map();
  /** @type {Set<number>} */
  const delivered = new Set();
  /** @type {Panel|null} */
  let panel = null;
  let sensor = 1;
  let busy = false;
  let delay = 0;
  let hideDuringRender = false;
  let scheduleDuringRender = false;
  let probeCost = 0;
  let probing = false;
  let steps = 0;
  const render = s.render.renderSpectra;
  /** @param {string} guid @param {Record<string,unknown>} options @param {string} kind */
  const draw = async (guid, options, kind) => {
    if (busy) throw Object.assign(new Error("worker busy"), { code: "POOL_UNAVAILABLE" });
    if (probing) probeCost += delay;
    if (delay) await s.clock.advance(delay);
    if (hideDuringRender && kind !== "card" && visible().length > 1) {
      hideDuringRender = false;
      clients().hide("paper", guid.toUpperCase(), "device");
    }
    if (scheduleDuringRender) {
      scheduleDuringRender = false;
      clients().update("paper", { settings: { interval_min: c().settings.interval_min === 30 ? 60 : 30 } });
    }
    const bytes = await render(guid, { ...options, kind });
    const focus = /** @type {{x:number}|null} */ (options.focus);
    pictures.set(digest(bytes), {
      guid, kind, focus: focus?.x ?? null, orientation: Number(options.orientation), method: String(options.dither),
    });
    return bytes;
  };
  s.render.renderSpectra = (file, options) => draw(file, options, "photo");
  s.render.renderSpectraCard = options => draw("test-card", options ?? {}, "card");
  s.render.renderSpectraComparison = (file, options) => draw(file, options, "comparison");
  await s.patch({ fit: "fill", orientation: "auto", order: "date", interval_min: 30,
    ...(seed % 3 === 0 ? { look: "natural" } : {}) });

  // Independent evidence of what the frame saw. Neither the delivery
  // pointer nor the action history proves a successful download.
  /** @param {string} name @param {string|null} [validator] @param {Panel|null} [offer] */
  const inspect = (name, validator = null, offer = null) => {
    steps++;
    trace.push(name);
    for (const action of c().pictureActions ?? []) {
      if (action.cancelled || delivered.has(action.id)) continue;
      const expected = targets.get(action.id);
      const carries = !!offer?.pixels && (!expected || (expected.kind === offer.pixels.kind &&
        (!expected.guid || expected.guid === offer.pixels.guid)));
      if (action.deliveredAt !== null) {
        const original = sent.get(action.id);
        if (!validator || (original !== validator && !(carries && offer?.tag === validator))) {
          metrics.falseDelivery++;
          fail("I5 delivery without the carrying validator " + action.kind);
        }
        if (action.etag !== validator) fail("I5 delivery retagged " + action.kind);
        delivered.add(action.id);
      } else if (action.etag && action.etag !== sent.get(action.id)) {
        if (!carries || action.etag !== offer?.tag) fail("I5 stamp on the wrong picture " + action.kind);
        else sent.set(action.id, action.etag);
      }
    }
    if (panel && !panel.tag) fail("I1 picture without a validator");
  };

  /** @param {string} path @param {object} [body] @param {string} [method] */
  const action = async (path, body = {}, method = "POST") => {
    const before = current();
    const id = c().pictureRevision;
    const r = await s.call(method, page + path, body);
    assert.equal(r.status, 200, path);
    if (before !== current()) fail("I6 page moved the frame");
    if (id !== c().pictureRevision) {
      const revision = Number(c().pictureRevision);
      if (path === "/next") targets.set(revision, { kind: "photo", guid: r.body.next?.guid ?? null });
      if (path === "/test-card") targets.set(revision, { kind: "card", guid: "test-card" });
      if (path === "/comparison-card" && method === "POST")
        targets.set(revision, { kind: "comparison", guid: c().comparisonPhoto ?? null });
    }
    inspect(method + " " + path + JSON.stringify(body));
  };
  /** @param {Record<string,unknown>} settings */
  const patch = settings => action("", { settings }, "PATCH");
  const restart = async (migrate = false) => {
    const before = current();
    if (migrate) await upgrade();
    else await s.restart();
    if (before !== current()) fail("I3 restart moved the frame");
    inspect(migrate ? "migrate" : "restart");
  };
  /** @param {number} sleep @param {number} transfer */
  const alarm = (sleep, transfer) => {
    const window = /** @type {{start:string,end:string}|null} */ (c().settings.night);
    if (!window || testing()) return;
    // Vienna windows here are many hours long. The endpoints and both
    // intermediate boundaries cover each whole-minute transition.
    const dark = (/** @type {number} */ ms) => {
      const at = vienna.format(now() + sleep * 1000 + ms);
      return at >= window.start || at < window.end;
    };
    if ([0, 8000, transfer, transfer + 8000].some(dark)) {
      metrics.night++;
      fail("I2 night alarm");
    }
  };

  /** @param {ReturnType<typeof tape>[number]} item @param {string} reason */
  const wake = async (item, reason) => {
    await s.clock.advance(item.gap);
    const base = current();
    const button = reason === "button";
    const loses = item.name === "lost body";
    const options = { wake: reason, headers: { "X-OpenPaper-Orientation": String(sensor) } };
    const held = !!base && visible().includes(base) && !button && !c().retryButton && !c().playlist.next;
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
    if (probe.status === 503) { metrics.unavailable++; fail("I7 probe unavailable"); }
    if (probe.status !== 200 || !Number(probe.headers.get("content-length"))) {
      metrics.missing++;
      fail("I1 unconditional probe without picture");
    }
    if (probe.status === 200) alarm(Number(probe.headers.get("x-openpaper-sleep-seconds")), 46000);
    inspect("probe " + reason + " " + probe.status);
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
        assert.equal((await s.patch({ night: { ...night, start: item.index % 2 ? "21:00" : "23:00" } })).status, 200);
      };
    }
    let changes = 0;
    let navigation = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const validator = panel?.tag ?? null;
      const previous = current();
      const paused = c().paused;
      const choice = c().playlist.next;
      const owed = !!c().retryButton && reason === "timer";
      const inTest = testing();
      const eligible = visible();
      const currentCard = card();
      const destination = currentCard && !button && !owed ? target()
        : choice && eligible.includes(choice) ? choice
        : button || owed || !previous || !eligible.includes(previous)
          ? eligible.find(g => !base || g > base) ?? eligible[0] : previous;
      const isCard = !!currentCard && !button && !owed;
      const old = panel;
      const r = await s.call("GET", s.credentials.path, undefined, {
        ...s.device.headers(options), ...(validator ? { "If-None-Match": validator } : {}),
      });
      const tag = r.headers.get("etag") ?? "";
      const sleep = Number(r.headers.get("x-openpaper-sleep-seconds"));
      const body = r.status === 200 && Buffer.isBuffer(r.body) && r.body.length > 0;
      const hash = body ? digest(r.body) : "";
      const pixels = pictures.get(hash);
      const lost = loses && !attempt && body;
      if (r.status === 503) { metrics.unavailable++; fail("I7 real unavailable"); }
      if (!body && (!old || r.status !== 304)) {
        metrics.missing++;
        fail("I1 missing picture " + r.status);
      }
      if (r.status === 304 && (r.body.length !== 0 || !validator)) fail("I1 invalid 304");
      if (body && !pixels && (!r.body.subarray(0, 2).equals(Buffer.from("BM")) || r.body.length !== 960118))
        fail("I1 invalid waiting BMP");
      const transfer = !body ? 0 : tag === validator ? 9000 : 46000;
      if (body || r.status === 304) {
        if (!Number.isInteger(sleep) || sleep < 60 || sleep > 86400) fail("I2 invalid sleep");
        alarm(sleep, transfer);
      }
      if (button && !attempt && current() !== previous && current() !== destination &&
          destination && visible().includes(destination)) {
        metrics.extra++;
        fail("I3 skipped first successor");
      }
      if (current() !== previous) {
        changes++;
        if (paused && !button && !owed && !choice && previous && eligible.includes(previous) && visible().includes(previous))
          fail("I6 paused advance");
        if (button && changes > 1 && !navigation && previous && visible().includes(previous)) {
          metrics.extra++;
          fail("I3 additional button step");
        }
      }
      const offered = c().lastPicture;
      const answer = body ? { tag, digest: hash, pixels, key: offered?.etag === tag ? offered.key : undefined } : old;
      // The real measurement, not the probe's, fixes auto orientation.
      const expected = destination && op().request("paper", destination, isCard);
      if (body && old?.digest === hash && old?.key === answer?.key &&
          (expected && expected.key === old?.key || !pixels)) fail("I4 repeated unchanged picture");
      if (body && pixels && pixels.kind !== "card" && !visible().includes(pixels.guid)) fail("I7 excluded picture");
      if (body && pixels && pixels.kind !== "photo" && offered?.etag === tag &&
          c().testCard && c().comparisonPhoto && pixels.guid !== c().comparisonPhoto)
        fail("I7 wrong comparison");
      if (answer?.pixels && !lost && answer.pixels.guid === choice && answer.pixels.kind === "photo" &&
          c().playlist.next === choice && eligible.includes(answer.pixels.guid) && !busy && !delay)
        fail("I5 satisfied choice queued");
      if (!lost && expected && visible().includes(expected.guid) && !isCard &&
          choice === expected.guid && !busy && !delay && answer?.pixels?.guid !== choice)
        fail("I6 manual choice lost");
      if (!lost && expected && isCard && !attempt && !busy && !delay &&
          (answer?.pixels?.kind !== expected.kind || answer.pixels.guid !== expected.guid))
        fail("I6 manual card lost");
      if (!lost && expected && (expected.kind === "card" || visible().includes(expected.guid))) {
        const ready = op().cache.entries.has(expected.key) || (expected.kind !== "comparison" &&
          op().cache.entries.has(op().request("paper", expected.guid, isCard, true).key));
        if (ready && !answer?.pixels && (body || r.status === 304)) {
          metrics.missing++;
          fail("I1 waiting despite ready bytes");
        }
      }
      if (old?.pixels && old.pixels.kind !== "card" && current() === old.pixels.guid &&
          !(inTest && reason === "timer") && !busy && !delay && visible().includes(old.pixels.guid) && r.status === 304 &&
          old.pixels.focus !== (s.frames().faces[old.pixels.guid]?.box?.x ?? null) && !isCard)
        fail("I9 confirmed stale focus");
      if (body && !lost) {
        if (tag !== validator) metrics.redraws++;
        panel = answer;
      }
      if (r.status >= 400) panel = null;
      inspect(reason + " " + r.status + " " + current() + (lost ? " lost" : ""), validator, answer);
      if (body) await s.clock.advance(lost ? 8900 + 15000 : transfer);
      if (!lost) break;
      await s.clock.advance(1000);
      if (item.edit === 0) await restart();
      if (item.edit === 1) await patch({ interval_min: 60 });
      if (item.edit === 2 || item.edit === 3) {
        const guid = current();
        if (guid && visible().includes(guid)) {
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
        await action("/next", { photo: name === "again" && before && available.includes(before) ? before : guid });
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
      case "restart": await restart(); continue;
      case "evict":
        await wake({ ...item, name: "before eviction" }, "motion");
        await op().jobs.clear();
        inspect(name);
        await wake(item, index % 2 ? "motion" : "timer");
        continue;
      case "focus": {
        const name = before ?? guid;
        s.frames().faces[name] = { faces: 1, box: { x: index / 5, y: 0, w: 0.1, h: 0.2 } };
        inspect("focus");
        await wake(item, "motion");
        continue;
      }
      case "hide":
        if (available.length > 1) clients().hide("paper", guid.toUpperCase(), "device");
        break;
      case "remove":
        if (available.length > 1 && s.photos.includes(photo)) s.photos.splice(s.photos.indexOf(photo), 1);
        break;
      case "restore":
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
  return { metrics, steps, shuffledDraws, violations, trace };
}

/** @param {typeof import("./openpaper.test.js").stack} stack
 * @param {typeof import("./openpaper.test.js").upgradeCaptions} upgrade */
export function propertySequences(stack, upgrade) {
  for (let seed = 1; seed <= 300; seed++) {
    test("OpenPaper properties: seed " + seed, async t => {
      const start = "2026-12-10T" + (17 + seed % 5) + ":29:51Z";
      const s = await stack(t, start, undefined, false);
      const { metrics, steps, shuffledDraws, violations, trace } = await sequence(s, seed, () => upgrade(s));
      t.diagnostic("PIXD195 " + JSON.stringify({ seed, steps, ...metrics, shuffledDraws }));
      assert.ok(steps >= 25);
      assert.deepEqual(violations, [], "seed " + seed + "\n" + trace.join(" / "));
    });
  }
}
