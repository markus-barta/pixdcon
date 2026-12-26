import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test from "node:test";
import sharp from "sharp";
import { systemClock } from "../../src/core/clock.js";
import { HttpError } from "../../src/core/errors.js";
import { RenderPool } from "../../src/frames/render-pool.js";
import { renderEink } from "../../src/frames/eink.js";
import { withPhoto } from "../../src/frames/photo-layout.js";
import {
  renderSpectra,
  spectraPreview,
  RENDERER_VERSION,
  CALIBRATION_HASH,
} from "../../src/frames/spectra.js";
import {
  WAKE_WINDOW_MS,
  REAL_RETRY_WINDOW_MS,
  BODYLESS_RETRY_WINDOW_MS,
  TRANSFER_DRAW_MS,
} from "../../src/frames/openpaper.js";
import { CLIENT_TYPES, defaultsOf } from "../../src/frames/schema.js";
import { PRESETS_REV, followPresets, preset } from "../../src/frames/looks.js";
import { OPENPAPER_TEST_IDLE_MS, OPENPAPER_TEST_MIN_MILLIVOLTS } from "../../src/frames/clients.js";
import {
  BODY_TRANSFER_MS,
  FakeOpenPaper,
  readOpenPaperBmp,
} from "../helpers/openpaper-frame.js";
import { requireNetGuard, startStack, waitFor } from "../helpers/harness.js";
import { cardTemplate, quiet, stack } from "../helpers/openpaper-stack.js";
import { propertySequences, waitingBmp } from "./openpaper-properties.js";

// PIXD-195. Every row goes through the HTTP routes and the next scheduled
// probe + GET. An apparently correct answer can have armed another step.
/** @typedef {Awaited<ReturnType<typeof stack>>} WakeStack */
/** @typedef {{guid: string|null, status: 200|304, headers?: Record<string,string>, check?: () => void|Promise<void>}} FollowingTimer */
/** @type {{name: string, start?: string, run: (s: WakeStack) => Promise<FollowingTimer>}[]} */
const wakeMatrix = [];

test("OpenPaper test mode: 60 s timer polls hold the photo and ETag, including overdue timers and HEAD", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  const pointer = structuredClone(s.current());
  const tag = s.device.etag;
  const draws = s.device.draws;
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  await s.clock.advance(6 * 60_000);
  const reply = await s.device.wake();
  assert.equal(reply.status, 304);
  assert.equal(s.device.sleep, 60);
  assert.equal(s.device.etag, tag);
  assert.equal(s.device.draws, draws);
  assert.deepEqual(s.current(), pointer);
  assert.ok(s.device.requests.slice(-2).every(r => r.response.get("x-openpaper-sleep-seconds") === "60"));
  const head = await s.call("HEAD", s.credentials.path, undefined, s.device.headers());
  assert.equal(head.headers.get("x-openpaper-sleep-seconds"), "60");
  assert.deepEqual(s.current(), pointer);
});

test("OpenPaper test mode: acknowledged timers do not redraw for sensor or album changes without a page action", async (t) => {
  const s = await stack(t);
  await s.patch({ orientation: "auto", night: null });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const tag = s.device.etag;
  const draws = s.device.draws;
  /**
   * What the page says the frame's next fetch brings (PIXD-219 round 3), from the overview as the page gets it: by
   * pixdcon's word of that wake (`upcoming`), not by the render job, which here is another render than the frame has.
   */
  const { paperNext } = await import(new URL("../../web/frames/renders.js", import.meta.url).href);
  const upNext = async () => {
    const { clients, render, types, album } = (await s.call("GET", "/api/v2/frames")).body;
    const next = paperNext(clients[0], render.frames.paper, { looks: types.openpaper.looks, total: album.photos, now: s.clock.now() });
    const said = next.html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/ ?Next (fetch|picture) .*$/, "");
    return { change: clients[0].upcoming?.change, said: [next.at || next.word, said], job: clients[0].render.id, has: clients[0].handed.key, small: next.photo };
  };
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } })).status, 304);
  assert.equal(s.frames().clients.get("paper").state?.orientation, 1, "fresh telemetry is still recorded");
  // The frame was turned: as it hangs now its photo has another render, and that is the job pixdcon reports. No
  // wake hands it out while test mode holds the panel: the page promises no redraw.
  const turned = await upNext();
  assert.notEqual(turned.job, turned.has, "another render is due as the frame hangs now");
  assert.deepEqual([turned.said, turned.small, turned.change], [["Stays", "No change while test mode is on"], null, false]);
  s.photos[0].bytes++;
  await s.clock.advance(60_000);
  assert.deepEqual((await upNext()).said, ["Stays", "No change while test mode is on"], "nor for a photo that changed in the album");
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.etag, tag);
  assert.equal(s.device.draws, draws);
  await s.patch({ dither: "sierra-2" });
  // Asked for in the page: that comes, and the page says so.
  const asked = await upNext();
  assert.equal(asked.change, true);
  assert.equal(asked.said[0], "fetch");
  assert.match(asked.said[1], /^The same photo, rendered anew /);
  assert.equal((await s.device.wake()).status, 200);
  assert.notEqual(s.device.etag, tag);
  assert.deepEqual((await upNext()).said, ["Stays", "No change while test mode is on"], "and then the panel is left again");
});

test("OpenPaper test mode: page next, previous, choose and render settings deliver once; only a real validator confirms actions", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const actions = [
    { path: "next", body: { step: 1 }, photo: "b" },
    { path: "next", body: { step: -1 }, photo: "a" },
    { path: "next", body: { photo: "d" }, photo: "d" },
    { path: "", body: { settings: { dither: "sierra-2" } }, photo: "d" },
  ];
  for (const action of actions) {
    await s.clock.advance(60_000);
    const tag = s.device.etag;
    const changed = await s.call(action.path ? "POST" : "PATCH", `/api/v2/frames/clients/paper${action.path ? `/${action.path}` : ""}`, action.body);
    assert.equal(changed.status, 200);
    const before = structuredClone(s.current());
    const reply = await s.device.wake({ between: async () => {
      assert.deepEqual(s.current(), before, "probe preserves the pointer");
      assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "pending");
    } });
    assert.equal(reply.status, 200);
    assert.equal(s.current()?.guid, action.photo);
    assert.notEqual(s.device.etag, tag);
    assert.equal(s.device.sleep, 60);
    assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "sent", "offering bytes alone cannot confirm receipt");
    assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.deliveredAt, null);
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 304);
    assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "delivered");
  }
});

test("OpenPaper test mode: unchanged page actions are delivered by the first real 304, never by HEAD or a probe", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  for (const photo of ["a", null]) {
    await s.clock.advance(60_000);
    assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo })).status, 200);
    const pending = () => s.frames().clients.view("paper").pictureActions?.at(-1);
    assert.equal(pending()?.status, "pending");
    assert.equal((await s.call("HEAD", s.credentials.path, undefined, s.device.headers())).status, 200);
    assert.equal(pending()?.status, "pending");
    assert.equal((await s.device.wake({ between: async () => {
      assert.equal(pending()?.status, "pending", "the body-dropping probe cannot confirm an action");
    } })).status, 304);
    assert.equal(pending()?.status, "delivered");
    assert.equal(pending()?.deliveredAt, s.clock.now());
    assert.equal((await s.disk()).clients.paper.pictureActions.at(-1).deliveredAt, s.clock.now());
  }
});

test("OpenPaper picture changes: a real fetch sends them with its time, only the next validator delivers them, and what is changed after it waits (PIXD-191)", async (t) => {
  const s = await stack(t);
  const actions = () => s.frames().clients.view("paper").pictureActions ?? [];
  // The frame has a picture and named it once: what the setup changed is delivered.
  await s.patch({ night: null });
  await s.device.wake();
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  const base = actions().length;
  assert.ok(base > 0 && actions().every((action) => action.status === "delivered"));
  const recent = () => actions().slice(base).map(({ kind, status, sentAt, deliveredAt }) => [kind, status, sentAt, deliveredAt]);

  // Four changes, a button wake, three more changes. Keep all seven in
  // history, including the three navigation targets replaced before fetch.
  await s.clock.advance(60_000);
  await s.patch({ interval_min: 30 });
  await s.patch({ dither: "sierra-2" });
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 })).status, 200);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "d" })).status, 200);
  /** @param {number|null} sent @param {number|null} [delivered] */
  const four = (sent, delivered = null) =>
    ["Settings: interval_min", "Settings: dither", "Next photo", "Choose photo"].map(kind =>
      kind === "Next photo" ? [kind, "cancelled", null, null] :
        [kind, delivered ? "delivered" : sent ? "sent" : "pending", sent, delivered]);
  assert.deepEqual(recent(), four(null));
  assert.equal((await s.call("HEAD", s.credentials.path, undefined, s.device.headers())).status, 200);
  assert.deepEqual(recent(), four(null), "a HEAD sends nothing");

  await s.clock.advance(4 * 60_000);
  const pressed = s.clock.now();
  const tag = s.device.etag;
  const reply = await s.device.wake({ wake: "button", between: async () => {
    assert.deepEqual(recent(), four(null), "the body-dropping probe sends nothing");
  } });
  assert.equal(reply.status, 200);
  assert.notEqual(s.device.etag, tag);
  // Fetched, not yet named by a later request: sent, with the time that answer went out.
  assert.deepEqual(recent(), four(pressed));
  assert.deepEqual((await s.disk()).clients.paper.pictureActions.slice(base).map((/** @type {any} */ a) => [a.sentAt, a.deliveredAt]), four(pressed).map(row => row.slice(2)));

  await s.clock.advance(20_000);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 })).status, 200);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: -1 })).status, 200);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" })).status, 200);
  /** @param {number|null} sent @param {number|null} [delivered] */
  const three = (sent, delivered = null) => [
    ["Next photo", "cancelled", null, null], ["Previous photo", "cancelled", null, null],
    ["Choose photo", delivered ? "delivered" : sent ? "sent" : "pending", sent, delivered],
  ];
  const seven = [...four(pressed), ...three(null)];
  assert.deepEqual(recent(), seven);
  // Both states are on disk: a restart says the same.
  await s.restart();
  assert.deepEqual(recent(), seven);
  assert.equal((await s.call("HEAD", s.credentials.path, undefined, s.device.headers())).status, 200);
  assert.deepEqual(recent(), seven);

  // The next fetch names the button's answer. Its own answer carries B.
  await s.clock.advance(30 * 60_000);
  const next = s.clock.now();
  assert.equal((await s.device.wake({ between: async () => assert.deepEqual(recent(), seven, "a probe names nothing and sends nothing") })).status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.deepEqual(recent(), [...four(pressed, next), ...three(next)]);
  await s.clock.advance(60_000);
  const last = s.clock.now();
  assert.equal((await s.device.wake()).status, 304);
  const expected = [...four(pressed, next), ...three(next, last)];
  assert.deepEqual(recent(), expected, "a delivered change keeps the time it went out");
  assert.deepEqual((await s.disk()).clients.paper.pictureActions.slice(base).map((/** @type {any} */ a) => [a.sentAt, a.deliveredAt]), expected.map(row => row.slice(2)));
});

test("OpenPaper picture changes: a HEAD, a probe and a fetch pixdcon could not answer send nothing; a download the frame lost stays sent, is sent again, and is delivered only when named (PIXD-191)", async (t) => {
  const s = await stack(t);
  const clients = s.frames().clients;
  const change = () => /** @type {any} */ (clients.view("paper").pictureActions?.at(-1));
  await s.patch({ night: null });
  await s.device.wake();
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(change().status, "delivered");
  const shown = s.device.etag;

  await s.clock.advance(60_000);
  s.render.fail = true;
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" })).status, 200);
  const waiting = { id: change().id, kind: "Choose photo", at: s.clock.now(), sentAt: null, deliveredAt: null, status: "pending" };
  assert.deepEqual(change(), waiting);
  assert.equal((await s.call("HEAD", s.credentials.path, undefined, s.device.headers())).status, 200);
  assert.deepEqual(change(), waiting, "a HEAD");
  await s.device.probe();
  assert.deepEqual(change(), waiting, "a probe without its real fetch");
  await s.clock.advance(WAKE_WINDOW_MS + 1000);

  // The picture could not be rendered: the frame gets an error, no picture, and nothing was sent.
  assert.equal((await s.device.wake()).status, 500);
  assert.deepEqual(change(), waiting, "a fetch answered with an error");
  s.render.fail = false;
  await s.clock.advance(5 * 60_000);
  // The answer could not be written down, so it was not given: again an error, and nothing was sent.
  const save = clients.save.bind(clients);
  clients.save = () => (clients.get("paper").pictureActions ?? []).some((action) => typeof action.sentAt === "number" && action.deliveredAt === null)
    ? Promise.reject(new Error("synthetic disk failure"))
    : save();
  assert.equal((await s.device.wake()).status, 500);
  clients.save = save;
  assert.deepEqual(change(), waiting, "an answer that failed before it left");
  assert.equal((await s.disk()).clients.paper.pictureActions.at(-1).sentAt, null);
  // The frame painted its error and forgot its picture; it has it again before the next part.
  await s.clock.advance(5 * 60_000);

  // pixdcon answers in full, the frame loses the body three times. pixdcon cannot see that: sent, at the last answer.
  /** @type {number[]} */
  const answered = [];
  const real = s.device.real.bind(s.device);
  s.device.real = (options) => {
    answered.push(s.clock.now());
    return real(options);
  };
  const lost = await s.device.wake({ failDownload: true });
  assert.deepEqual([lost.status, lost.failed, answered.length], [200, true, 3]);
  assert.ok(answered[2] > answered[0]);
  assert.deepEqual(change(), { ...waiting, sentAt: answered[2], status: "sent" });
  assert.equal(s.device.etag, null, "the frame holds no picture it could name");
  assert.notEqual(shown, null);

  // Its next fetch names nothing: nothing is confirmed, the same picture goes out again and the time moves on.
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual(change(), { ...waiting, sentAt: answered[3], status: "sent" });
  assert.equal(answered.length, 4);
  // Now the frame has it and says so at the fetch after: delivered, and the time it went out stands.
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.deepEqual(change(), { ...waiting, sentAt: answered[3], deliveredAt: answered[4], status: "delivered" });
});

wakeMatrix.push({ name: "an answer whose write outlasts the request's 8 s is a 503 and sends nothing, prior confirmations stand (PIXD-191)", async run(s) {
  const clients = s.frames().clients;
  const last = (/** @type {number} */ n) => (clients.view("paper").pictureActions ?? []).slice(-n).map(({ kind, status, sentAt, deliveredAt }) => [kind, status, sentAt, deliveredAt]);
  const stored = async (/** @type {number} */ n) => (await s.disk()).clients.paper.pictureActions.slice(-n).map((/** @type {any} */ a) => [a.kind, a.etag, a.sentAt, a.deliveredAt]);
  /**
   * The frame's next wake. The picture is there at once; writing the answer down is held until the request's eight
   * seconds are over, so the frame is told 503. Then the write goes through and the delivery ends behind the answer.
   */
  const late = async () => {
    const save = clients.save.bind(clients);
    const from = s.clock.now();
    let held = false;
    let release = () => {};
    /** @type {Promise<void>} */
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    // The write of a real answer: the first one after that answer stamped a change as sent.
    clients.save = () => {
      if (held || !(clients.get("paper").pictureActions ?? []).some((action) => action.deliveredAt === null && typeof action.sentAt === "number" && action.sentAt >= from)) return save();
      held = true;
      return gate.then(save);
    };
    try {
      const fetching = s.device.wake();
      await waitFor(() => held, "the answer's write is held");
      if (clients.get("paper").comparisonPhoto)
        assert.equal(s.frames().renders.comparison("paper")?.offered, false, "still writing the first offer");
      await s.clock.advance(8001);
      const reply = await fetching;
      release();
      await waitFor(() => s.frames().openpaper.locks.size === 0, "the delivery ended behind its answer");
      return reply;
    } finally {
      release();
      clients.save = save;
    }
  };
  // The frame has a picture and named it once: what the setup changed is delivered.
  await s.patch({ night: null });
  await s.device.wake();
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);

  // 1. A change no answer carried yet. The answer that would carry it is written too late: the frame gets 503.
  await s.clock.advance(60_000);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" })).status, 200);
  assert.deepEqual(last(1), [["Choose photo", "pending", null, null]]);
  await s.clock.advance(60_000);
  assert.equal((await late()).status, 503);
  assert.deepEqual(last(1), [["Choose photo", "pending", null, null]], "no picture went out: nothing was sent");
  assert.deepEqual(await stored(1), [["Choose photo", null, null, null]], "and that is what is written down");
  // The frame comes again and gets the picture: sent then, with that answer's time, and delivered once it names it.
  await s.clock.advance(5 * 60_000);
  const second = s.clock.now();
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "c");
  assert.deepEqual(last(1), [["Choose photo", "sent", second, null]]);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.deepEqual(last(1), [["Choose photo", "delivered", second, s.clock.now()]]);

  // 2. The request names the answer that carried an earlier change: that one is delivered, by the frame's word. The
  // change made after it would have gone out with this answer, which never left: it still waits.
  await s.clock.advance(60_000);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 })).status, 200);
  const went = s.clock.now();
  const carried = await s.device.wake();
  assert.equal(carried.status, 200);
  assert.deepEqual(last(1), [["Next photo", "sent", went, null]]);
  await s.clock.advance(60_000);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 })).status, 200);
  const named = s.clock.now();
  assert.equal(s.device.etag, carried.headers.get("etag"));
  assert.equal((await late()).status, 503);
  assert.deepEqual(last(2), [["Next photo", "delivered", went, named], ["Next photo", "pending", null, null]]);
  // On disk the delivered change keeps the answer the frame named, not the one that never left.
  assert.deepEqual(await stored(2), [["Next photo", carried.headers.get("etag"), went, named], ["Next photo", null, null, null]]);
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.deepEqual(last(2).map(([, status]) => status), ["delivered", "delivered"]);

  // 3. A change that went out before, in a download the frame lost: sent, at that answer. The next answer carries
  // another picture and never leaves: the first change keeps the answer and the time it went out with, the second
  // one waits. (Left stamped, the first would read "sent" at a time when nothing was sent, under an answer no frame got.)
  await s.clock.advance(60_000);
  assert.equal(s.current()?.guid, "a");
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" })).status, 200);
  const lost = await s.device.wake({ failDownload: true });
  assert.deepEqual([lost.status, lost.failed, s.device.etag], [200, true, null]);
  const [[, tag, first]] = await stored(1);
  assert.deepEqual([typeof tag, tag, typeof first], ["string", lost.headers.get("etag"), "number"]);
  assert.deepEqual(last(1), [["Choose photo", "sent", first, null]]);
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" })).status, 200);
  assert.ok(s.clock.now() > first);
  assert.equal((await late()).status, 503);
  assert.deepEqual(last(2), [["Choose photo", "sent", first, null], ["Choose photo", "pending", null, null]]);
  assert.deepEqual(await stored(2), [["Choose photo", tag, first, null], ["Choose photo", null, null, null]]);
  // The real fetch names no answer. Only B goes out. C retains its original
  // send time in history, and cannot be confirmed under B's validator.
  await s.clock.advance(5 * 60_000);
  const third = s.clock.now();
  const got = await s.device.wake();
  assert.equal(got.status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.notEqual(got.headers.get("etag"), tag);
  assert.deepEqual(last(2), [["Choose photo", "cancelled", first, null], ["Choose photo", "sent", third, null]]);
  assert.deepEqual((await stored(2)).map((/** @type {any[]} */ row) => row[1]), [tag, got.headers.get("etag")]);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.deepEqual(last(2), [["Choose photo", "cancelled", first, null], ["Choose photo", "delivered", third, s.clock.now()]]);

  // A timed-out comparison must not invite the operator to pick a winner.
  const { compareHtml, compareState } = await import(new URL("../../web/frames/renders.js", import.meta.url).href);
  const paper = async () => (await s.call("GET", "/api/v2/frames")).body.clients[0];
  await s.clock.advance(60_000);
  await s.call("POST", "/api/v2/frames/clients/paper/comparison-card");
  await s.frames().openpaper.rendered("paper", "b", true);
  assert.equal((await late()).status, 503);
  for (const restart of [false, true]) {
    if (restart) await s.restart();
    const frame = await paper();
    assert.deepEqual([frame.comparison.offered, frame.comparison.deliveredAt, compareState(frame)], [false, null, "waiting"]);
    assert.doesNotMatch(compareHtml(frame, s.clock.now()), /On the frame now|data-act="cp-use"/);
  }
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(compareState(await paper()), "shown");
  assert.match(compareHtml(await paper(), s.clock.now()), /data-act="cp-use"/);
  return { guid: "b", status: 304, async check() {
    assert.equal((await paper()).comparison.deliveredAt, s.clock.now());
  } };
} });

test("OpenPaper picture changes: a store written before PIXD-191 loads; a change stamped then is sent without a time, a malformed time drops the entry", async (t) => {
  const s = await stack(t);
  await s.patch({ night: null });
  await s.device.wake();
  await s.clock.advance(60_000);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 })).status, 200);
  await s.device.wake();
  await s.clock.advance(60_000);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 })).status, 200);
  await s.frames().stop();
  const file = join(s.dir, "clients.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  const before = stored.clients.paper.pictureActions;
  assert.deepEqual(before.slice(-2).map((/** @type {any} */ a) => [typeof a.etag, typeof a.sentAt, a.deliveredAt]), [["string", "number", null], ["object", "object", null]]);
  // As the store was before: no sentAt at all. And two entries no version wrote.
  stored.clients.paper.pictureActions = [
    ...before.map((/** @type {any} */ { sentAt: _sentAt, target: _target, ...old }) => old),
    { ...before.at(-1), id: before.at(-1).id + 1, kind: "Bad time", sentAt: "15:21" },
    { ...before.at(-1), id: before.at(-1).id + 2, kind: "No time", sentAt: null },
  ];
  await writeFile(file, JSON.stringify(stored));
  await s.restart();
  const loaded = s.frames().clients.view("paper").pictureActions ?? [];
  assert.deepEqual(loaded.map((a) => a.kind).slice(-3), ["Next photo", "Next photo", "No time"], "the entry with a time that is no number is dropped, like any malformed entry");
  assert.deepEqual(loaded.slice(-3).map((/** @type {any} */ a) => [a.status, a.sentAt, a.deliveredAt]), [["sent", null, null], ["pending", null, null], ["pending", null, null]]);
  assert.equal(loaded.length, before.length + 1);
  // The frame names the answer stamped before the upgrade: delivered, as ever. What it gets now is sent with a time.
  await s.clock.advance(60_000);
  const at = s.clock.now();
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual(s.frames().clients.view("paper").pictureActions?.slice(-3).map((/** @type {any} */ a) => [a.status, a.sentAt, a.deliveredAt]), [["delivered", null, at], ["sent", at, null], ["sent", at, null]]);
});

test("OpenPaper expected fetch: 200 includes transfer/draw time; 304 adds only sleep; HEAD and probe preserve it", async (t) => {
  const s = await stack(t);
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  await s.device.probe();
  assert.equal(s.frames().clients.view("paper").nextFetchAt, null);
  const answeredAt = s.clock.now();
  assert.equal((await s.device.real()).status, 200);
  const expected = answeredAt + 60_000 + TRANSFER_DRAW_MS;
  assert.equal(TRANSFER_DRAW_MS, 46_000);
  assert.equal(s.frames().clients.view("paper").nextFetchAt, expected);
  assert.equal((await s.disk()).clients.paper.nextFetchAt, expected);
  await s.call("HEAD", s.credentials.path, undefined, s.device.headers());
  assert.equal(s.frames().clients.view("paper").nextFetchAt, expected);
  // A validator-less request inside the wake window is a real-leg retry.
  await s.clock.advance(REAL_RETRY_WINDOW_MS + 1);
  await s.device.probe();
  assert.equal(s.frames().clients.view("paper").nextFetchAt, expected);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.frames().clients.view("paper").nextFetchAt, s.clock.now() + 60_000);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "a" });
  assert.equal((await s.device.wake()).status, 304, "also cover the rendered, unchanged answer path");
  assert.equal(s.frames().clients.view("paper").nextFetchAt, s.clock.now() + 60_000);
});

test("OpenPaper test mode: Smart fill edit/reset extend idle and deliver on the next timer; inspections do not", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const until = s.frames().clients.get("paper").testMode?.until;
  await s.clock.advance(14 * 60_000);
  const inspect = await s.call("GET", "/api/v2/frames/clients/paper/crops/a");
  assert.equal(inspect.status, 200);
  assert.equal(s.frames().clients.get("paper").testMode?.until, until);
  for (const crop of [{ left: 0, top: 0, width: 15, height: 20 }, null]) {
    const changedAt = s.clock.now();
    const edit = await s.call("PUT", "/api/v2/frames/clients/paper/crops/a", {
      source: inspect.body.source, aspect: inspect.body.aspect, crop,
    });
    assert.equal(edit.status, 200);
    assert.equal(s.frames().clients.get("paper").testMode?.until, changedAt + OPENPAPER_TEST_IDLE_MS);
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.guid, "a");
    assert.equal(s.device.sleep, 60);
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 304);
  }
});

test("OpenPaper test mode: night is ignored until the idle deadline, then night sleep resumes without a step", async (t) => {
  const s = await stack(t, "2026-12-10T22:30:00Z");
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const until = s.frames().clients.get("paper").testMode?.until ?? 0;
  const photo = s.current()?.guid;
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 60);
  await s.clock.advance(until - s.clock.now());
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.frames().clients.get("paper").testMode, null);
  assert.equal(s.current()?.guid, photo);
  assert.equal(s.device.sleep, Math.ceil((Date.parse("2026-12-11T06:00:00Z") - s.clock.now()) / 1000));
});

test("OpenPaper test mode: idle is 15 min from the last page action, never from a fetch; action at 14 min extends it", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const started = s.clock.now();
  await s.clock.advance(14 * 60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.frames().clients.get("paper").testMode?.until, started + OPENPAPER_TEST_IDLE_MS);
  await s.patch({ fit: "fit" });
  const until = s.clock.now() + OPENPAPER_TEST_IDLE_MS;
  assert.equal(s.frames().clients.get("paper").testMode?.until, until);
  await s.device.wake();
  await s.clock.advance(until - s.clock.now() - 1);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 60);
  await s.clock.advance(1);
  const photo = s.current()?.guid;
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 300);
  assert.equal(s.current()?.guid, photo);
  assert.equal((await s.disk()).clients.paper.testMode, null);
});

test("OpenPaper test mode: fresh USB 0 and low battery end on that wake; USB 1, high or incomplete readings keep it", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  const low = String(OPENPAPER_TEST_MIN_MILLIVOLTS - 1);
  for (const [usb, millivolts, ends] of [["1", low, false], ["0", String(OPENPAPER_TEST_MIN_MILLIVOLTS), false], ["0", String(OPENPAPER_TEST_MIN_MILLIVOLTS + 1), false], ["bad", low, false], ["0", "bad", false], ["0", low, true]]) {
    await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
    await s.clock.advance(60_000);
    const reply = await s.device.wake({ headers: {
      "X-OpenPaper-USB-Connected": String(usb),
      "X-OpenPaper-Battery-Millivolts": String(millivolts),
    } });
    assert.equal(reply.status, 304);
    assert.equal(s.device.sleep, ends ? 300 : 60);
    assert.equal(s.frames().clients.get("paper").testMode === null, ends);
    assert.equal(s.current()?.guid, "a");
  }
});

test("OpenPaper test mode: missing USB or voltage never combines stale battery measurements", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const low = String(OPENPAPER_TEST_MIN_MILLIVOLTS - 1);
  for (const missing of ["X-OpenPaper-USB-Connected", "X-OpenPaper-Battery-Millivolts", "X-OpenPaper-USB-Connected"]) {
    await s.clock.advance(60_000);
    /** @type {Record<string, string>} */
    const headers = {
      ...s.device.headers({ headers: {
        "X-OpenPaper-USB-Connected": "0",
        "X-OpenPaper-Battery-Millivolts": low,
      } }),
      "If-None-Match": s.device.etag ?? "",
    };
    delete headers[missing];
    const reply = await s.call("GET", s.credentials.path, undefined, headers);
    assert.equal(reply.status, 304);
    assert.equal(reply.headers.get("X-OpenPaper-Sleep-Seconds"), "60");
    assert.ok(s.frames().clients.get("paper").testMode, `${missing} must be fresh`);
    assert.equal(s.current()?.guid, "a");
  }
  assert.equal(s.frames().clients.get("paper").state?.usb, false);
  assert.equal(s.frames().clients.get("paper").state?.volts, Number(low) / 1000);
  const reply = await s.device.wake({ headers: {
    "X-OpenPaper-USB-Connected": "0",
    "X-OpenPaper-Battery-Millivolts": low,
  } });
  assert.equal(reply.status, 304);
  assert.equal(s.device.sleep, 300, "only the complete fresh battery report ends test mode");
  assert.equal(s.frames().clients.get("paper").testMode, null);
});

test("OpenPaper test mode: manual normal operation holds even a late first wake, then normal timers advance once", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  assert.equal((await s.device.wake()).status, 304);
  assert.equal((await s.disk()).clients.paper.testMode.served, true);
  await s.restart();
  assert.equal(s.frames().clients.get("paper").testMode?.served, true);
  assert.deepEqual(Object.keys(s.frames().clients.view("paper").testMode ?? {}).sort(), ["startedAt", "until"], "served remains private");
  await s.clock.advance(8 * 60_000);
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: false });
  await s.clock.advance(10 * 60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, "a");
  assert.equal(s.device.sleep, 300);
  const since = s.current()?.since;
  await s.clock.advance(1000);
  assert.equal((await s.device.real()).status, 304);
  assert.equal(s.current()?.since, since, "a retry keeps the resumed schedule");
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
});

for (const end of ["manual", "idle"]) {
  test(`OpenPaper test mode: ${end} exit without a test-mode wake preserves the due 180-minute timer across restart`, async (t) => {
    const s = await stack(t, "2026-12-10T10:00:00Z"); // 11:00 local; due at 14:00.
    await s.patch({ interval_min: 180, night: null });
    await s.device.wake();
    const since = s.current()?.since;
    await s.clock.advance(Date.parse("2026-12-10T11:00:00Z") - s.clock.now());
    await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
    assert.equal((await s.disk()).clients.paper.testMode.served, false);
    await s.restart();
    assert.equal(s.frames().clients.get("paper").testMode?.served, false);
    if (end === "manual") {
      await s.clock.advance(5 * 60_000);
      await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: false });
      assert.equal(s.frames().clients.get("paper").resumeNormal, false);
      assert.equal(s.frames().clients.get("paper").normalSince, null);
    }
    await s.clock.advance(Date.parse("2026-12-10T13:00:01Z") - s.clock.now());
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.guid, "b", "the acknowledged due timer must advance once");
    assert.notEqual(s.current()?.since, since);
    assert.equal(s.device.sleep, 180 * 60);
    assert.equal(s.frames().clients.get("paper").testMode, null);
    assert.equal(s.frames().clients.get("paper").normalSince, null);
  });
}

test("OpenPaper test mode: old or malformed served flags revive false; probes, HEAD and errors never set it", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  for (const served of [undefined, "true", 1, false]) {
    await s.frames().clients.save();
    const stored = await s.disk();
    stored.clients.paper.testMode.served = served;
    await writeFile(join(s.dir, "clients.json"), JSON.stringify(stored));
    // Reload directly: stop() saves the in-memory record before a full restart.
    await s.frames().clients.load();
    assert.equal(s.frames().clients.get("paper").testMode?.served, false);
  }
  // The frame's next wake: inside the 10 s of the wake before, an
  // unconditional GET would be a retry of that wake's real leg.
  await s.clock.advance(60_000);
  await s.call("HEAD", s.credentials.path, undefined, s.device.headers());
  await s.device.probe();
  assert.equal(s.frames().clients.get("paper").testMode?.served, false);
  await s.album.setSource(null);
  const deferred = await s.call("GET", s.credentials.path, undefined, s.device.headers());
  assert.equal(deferred.status, 200);
  readOpenPaperBmp(deferred.body);
  assert.equal(s.frames().clients.get("paper").testMode?.served, false);
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: false });
  assert.equal(s.frames().clients.get("paper").normalSince, null);
  assert.equal(s.frames().clients.get("paper").resumeNormal, false);
});

for (const path of ["304 shortcut", "rendered delivery"]) {
  for (const action of ["none", "manual end", "deadline extension"]) {
    test(`OpenPaper test mode: failed ${path} save rolls back served but preserves a concurrent ${action}`, async (t) => {
      const s = await stack(t);
      await s.device.wake();
      await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
      const clients = s.frames().clients;
      const client = clients.get("paper");
      const before = { testMode: client.testMode, resumeNormal: client.resumeNormal, normalSince: client.normalSince };
      assert.equal(before.testMode?.served, false);
      const save = clients.save.bind(clients);
      let blocked = false;
      let fail = () => {};
      /** @type {Promise<void>} */
      const pending = new Promise((_, reject) => {
        fail = () => reject(new Error("synthetic delivery save failure"));
      });
      clients.save = () => {
        if (!blocked && client.testMode !== before.testMode && client.testMode?.served) {
          blocked = true;
          return pending;
        }
        return save();
      };
      const failed = s.device.real({ wake: path === "304 shortcut" ? "timer" : "button" });
      try {
        await waitFor(() => blocked);
        assert.equal(client.testMode?.served, true, "the real GET wrote served before saving");
        await s.clock.advance(1000);
        if (action === "manual end") {
          assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: false })).status, 200);
          assert.equal(client.testMode, null);
          assert.equal(client.resumeNormal, true);
          assert.equal(client.normalSince, s.clock.now());
        } else if (action === "deadline extension") {
          assert.equal((await s.patch({ dither: "sierra-2" })).status, 200);
          assert.equal(client.testMode?.until, s.clock.now() + OPENPAPER_TEST_IDLE_MS);
        }
        const expected = action === "none" ? before : {
          testMode: client.testMode, resumeNormal: client.resumeNormal, normalSince: client.normalSince,
        };
        fail();
        assert.equal((await failed).status, 500);
        assert.equal(client.testMode, expected.testMode, "rollback owns only the test-mode object it wrote");
        assert.equal(client.resumeNormal, expected.resumeNormal);
        assert.equal(client.normalSince, expected.normalSince);
        if (action === "none") assert.equal(client.testMode?.served, false, "a failed real GET did not serve test mode");
      } finally {
        fail();
        clients.save = save;
        await failed;
      }
    });
  }
}

test("OpenPaper test mode: a failed first normal delivery restores the resume flag and schedule anchor", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: false });
  const clients = s.frames().clients;
  const client = clients.get("paper");
  const normalSince = client.normalSince;
  assert.equal(client.resumeNormal, true);
  await s.clock.advance(60_000);
  const save = clients.save.bind(clients);
  clients.save = () => client.resumeNormal === false
    ? Promise.reject(new Error("synthetic resume save failure"))
    : save();
  try {
    assert.equal((await s.device.real()).status, 500);
    assert.equal(client.testMode, null);
    assert.equal(client.resumeNormal, true);
    assert.equal(client.normalSince, normalSince);
  } finally {
    clients.save = save;
  }
});

test("OpenPaper test mode: restart keeps the deadline, pending choice and probe/real snapshot; buttons still step once", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  await s.clock.advance(5 * 60_000);
  const mode = structuredClone(s.frames().clients.get("paper").testMode);
  await s.restart();
  assert.deepEqual(s.frames().clients.get("paper").testMode, mode);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" });
  const until = s.frames().clients.get("paper").testMode?.until ?? 0;
  await s.device.wake({ between: async () => {
    assert.equal(s.current()?.guid, "a");
    assert.equal((await s.disk()).clients.paper.playlist.next, "c");
    await s.restart();
    assert.equal(s.frames().clients.get("paper").testMode?.until, until);
  } });
  assert.equal(s.current()?.guid, "c");
  await s.clock.advance(60_000);
  const button = await s.device.wake({ wake: "button", failDownload: 1, failAtMs: 8500 });
  assert.equal(button.status, 200);
  assert.equal(s.current()?.guid, "d");
  assert.equal(s.device.sleep, 60);
  assert.equal(s.frames().clients.get("paper").testMode?.until, until, "button and retry do not extend UI idle");
  await s.clock.advance(until - s.clock.now());
  await s.restart();
  assert.equal(s.frames().clients.view("paper").testMode, null);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, "d");
  assert.equal(s.device.sleep, 300);
});

test("OpenPaper test mode: cards use 60 s, refresh UI idle and remain undelivered through probes and failed bodies", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  for (const card of ["test-card", "comparison-card"]) {
    await s.clock.advance(60_000);
    await s.call("POST", `/api/v2/frames/clients/paper/${card}`);
    const until = s.clock.now() + OPENPAPER_TEST_IDLE_MS;
    await s.device.probe();
    assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "pending");
    await s.device.real({ failDownload: true });
    // pixdcon answered that fetch in full and cannot see that the frame lost the body: sent, never delivered by it.
    assert.deepEqual([s.frames().clients.view("paper").pictureActions?.at(-1)?.status, s.frames().clients.view("paper").pictureActions?.at(-1)?.deliveredAt], ["sent", null]);
    await s.clock.advance(60_000);
    await s.device.wake();
    assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "sent", "the frame named no answer: nothing is confirmed");
    assert.equal(s.device.sleep, 60);
    assert.equal(s.frames().clients.get("paper").testMode?.until, until);
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 304);
    assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "delivered");
  }
  await s.album.setSource(null);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: null });
  const unavailable = await s.device.wake();
  assert.equal(unavailable.status, 304);
  assert.equal(unavailable.headers.get("etag"), s.device.etag);
  assert.equal(unavailable.headers.get("x-openpaper-sleep-seconds"), "60");
});

test("OpenPaper errors: normal and expired test mode keep the original response without a sleep header", async (t) => {
  const s = await stack(t);
  await s.album.setSource(null);
  const normal = await s.call("GET", s.credentials.path, undefined, s.device.headers());
  assert.equal(normal.status, 404);
  assert.equal(normal.headers.get("x-openpaper-sleep-seconds"), null);
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const active = await s.call("GET", s.credentials.path, undefined, s.device.headers());
  assert.equal(active.status, normal.status);
  assert.deepEqual(active.body, normal.body);
  assert.equal(active.headers.get("x-openpaper-sleep-seconds"), "60");
  await s.clock.advance(OPENPAPER_TEST_IDLE_MS);
  const expired = await s.call("GET", s.credentials.path, undefined, s.device.headers());
  assert.equal(expired.status, normal.status);
  assert.deepEqual(expired.body, normal.body);
  assert.equal(expired.headers.get("x-openpaper-sleep-seconds"), null);
});

test("OpenPaper errors: removing the client during a failed request cannot mask the original error", async (t) => {
  const s = await stack(t);
  t.mock.method(s.frames().openpaper, "current", async () => {
    s.frames().clients.remove("paper");
    throw new HttpError(503, "render_pending", "Original picture error");
  });
  const reply = await s.call("GET", s.credentials.path, undefined, s.device.headers());
  assert.equal(reply.status, 503);
  assert.deepEqual(reply.body, { error: "Original picture error", code: "render_pending" });
  assert.equal(reply.headers.get("x-openpaper-sleep-seconds"), null);
});

test("OpenPaper test mode: Inkplate and iPad reject the switch without changing their state", async (t) => {
  const s = await stack(t);
  for (const type of ["inkplate", "ipad"]) {
    const token = `synthetic-${type}-pairing-token-185`;
    await s.call("POST", `/api/v2/clients/${type}/pair`, { type, code: "123456" }, { Authorization: `Bearer ${token}` });
    await s.call("POST", `/api/v2/frames/pairing/${type}/accept`, { code: "123456" });
    const before = structuredClone(s.frames().clients.get(type));
    const refused = await s.call("POST", `/api/v2/frames/clients/${type}/test-mode`, { enabled: true });
    assert.deepEqual([refused.status, refused.body.code], [409, "wrong_type"]);
    assert.match(refused.body.error, /OpenPaper/);
    assert.deepEqual(s.frames().clients.get(type), before);
  }
});

test("OpenPaper: schema and one-time Basic credentials, constant auth envelope, rotation, cross-type isolation and no credential disclosure", async (t) => {
  const s = await stack(t);
  assert.equal(
    CLIENT_TYPES.openpaper.label,
    'OpenPaper L (13.3" colour e-paper)',
  );
  assert.equal(CLIENT_TYPES.openpaper.settings.interval_min.default, 180);
  assert.ok(Buffer.from(s.credentials.password, "base64url").length >= 16);
  assert.match(s.credentials.password, /^[A-Za-z0-9_-]+$/);
  assert.equal(
    (await s.call("POST", "/api/v2/frames/openpaper", { name: "paper" }))
      .status,
    409,
  );
  const missing = await s.call("GET", s.credentials.path);
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get("www-authenticate") ?? "", /^Basic/);
  for (const [path, auth] of [
    [s.credentials.path, "Basic Zm9vOmJhcg=="],
    ["/api/v2/clients/unknown/current.bmp", "Basic Zm9vOmJhcg=="],
    [s.credentials.path, "Bearer invalid-token-0123456789"],
  ]) {
    const bad = await s.call("GET", path, undefined, { Authorization: auth });
    assert.equal(bad.status, 401);
    assert.deepEqual(bad.body, missing.body);
  }
  assert.equal(s.current(), null);
  for (const [method, suffix] of [
    ["GET", "sync"],
    ["POST", "state"],
    ["GET", "commands"],
    ["GET", "images/wedge.png"],
    ["POST", "pair"],
  ]) {
    const bad = await s.call(
      method,
      `/api/v2/clients/paper/${suffix}`,
      { type: "inkplate", code: "123456" },
      { Authorization: `Bearer ${s.credentials.password}` },
    );
    assert.ok(bad.status >= 400);
  }
  const token = "synthetic-pair-token-0123456789";
  for (const type of ["inkplate", "ipad"]) {
    await s.call(
      "POST",
      `/api/v2/clients/${type}/pair`,
      { type, code: "123456" },
      { Authorization: `Bearer ${token}` },
    );
    await s.call("POST", `/api/v2/frames/pairing/${type}/accept`, {
      code: "123456",
    });
    assert.equal(
      (
        await s.call("GET", `/api/v2/clients/${type}/current.bmp`, undefined, {
          Authorization: `Basic ${Buffer.from(`${type}:${token}`).toString("base64")}`,
        })
      ).status,
      401,
    );
    assert.equal(
      (await s.call("POST", `/api/v2/frames/clients/${type}/password`)).status,
      409,
    );
  }
  const changed = await s.call("POST", "/api/v2/frames/clients/paper/password");
  assert.equal(changed.headers.get("cache-control"), "no-store");
  assert.equal((await s.device.wake()).status, 401);
  s.device.password = changed.body.password;
  assert.equal((await s.device.wake()).status, 200);
  const overview = JSON.stringify((await s.call("GET", "/api/v2/frames")).body);
  const stored = JSON.stringify(await s.disk());
  for (const secret of [
    s.credentials.password,
    changed.body.password,
    Buffer.from(`paper:${changed.body.password}`).toString("base64"),
  ]) {
    assert.ok(
      !stored.includes(secret) &&
        !overview.includes(secret) &&
        !s.logs.join("\n").includes(secret),
    );
  }
  assert.ok(!overview.includes("tokenSha256"));
  assert.equal((await s.disk()).clients.paper.room, "Room");
});

test("OpenPaper: accepted BMP, ETag 304, early/on-time/days-late timer once, failed download retry, button/motion/reset/HEAD and restart", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  assert.equal((await s.device.wake({ method: "HEAD" })).status, 200);
  assert.equal(s.current(), null);
  const first = await s.device.wake();
  assert.equal(first.status, 200);
  readOpenPaperBmp(first.body);
  assert.equal(s.current()?.guid, "a");
  assert.equal((await s.disk()).clients.paper.current.guid, "a");
  const before = structuredClone(s.current());
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 1791, "the first body took nine seconds");
  await s.clock.advance(60_000);
  await s.device.wake({ wake: "motion" });
  assert.equal(s.device.sleep, 1731);
  await s.clock.advance(27 * 60_000);
  assert.equal(
    (await s.device.wake()).status,
    304,
    "two minutes early is not due",
  );
  await s.clock.advance(70_000);
  assert.equal(
    (await s.device.wake({ failDownload: true })).status,
    200,
    "50s early is within 3%",
  );
  assert.equal(s.current()?.guid, "b");
  const offered = structuredClone(s.current());
  await s.clock.advance(2 * 86400_000);
  const retryAt = s.clock.now();
  const retry = await s.device.wake();
  assert.equal(retry.status, 200);
  assert.deepEqual(
    s.current(),
    { ...offered, since: retryAt },
    "retry keeps photo and starts a full interval",
  );
  assert.ok(offered);
  offered.since = retryAt;
  assert.equal(s.device.sleep, 1800);
  await s.restart();
  assert.deepEqual(s.current(), offered);
  await s.device.wake({ method: "HEAD" });
  assert.deepEqual(s.current(), offered);
  await s.device.wake({ wake: "motion" });
  assert.deepEqual(s.current(), offered);
  await s.device.wake({ wake: "reset", forced: true });
  assert.deepEqual(s.current(), offered);
  await s.clock.advance(2 * 86400_000);
  await s.device.wake();
  assert.equal(
    s.current()?.guid,
    "c",
    "days late acknowledged timer steps only once",
  );
  assert.equal((await s.device.wake()).status, 304, "repeat does not step");
  await s.clock.advance(30 * 60_000);
  await s.device.wake();
  assert.equal(s.current()?.guid, "d", "exactly due");
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "a");
  assert.ok(s.current()?.since !== before?.since);
});

test("OpenPaper: failed first download and failed render never skip; settings re-render without stepping; persisted page choice, next and test card", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake({ failDownload: true });
  const first = structuredClone(s.current());
  await s.clock.advance(20 * 60_000);
  const retryAt = s.clock.now();
  await s.device.wake();
  assert.deepEqual(s.current(), { ...first, since: retryAt });
  assert.ok(first);
  first.since = retryAt;
  assert.equal(s.device.sleep, 300);
  const oldEtag = s.device.etag;
  await s.patch({ saturation: 0.6 });
  // A minute on, as the frame's shortest sleep. A validator that names A
  // within 10 s of the validator-less leg would say the frame held A all
  // along, which makes the overdue pointer step (the orphan-probe rule).
  await s.clock.advance(60_000);
  await s.device.wake();
  assert.equal(s.current()?.guid, "a");
  assert.equal(s.current()?.since, first?.since);
  assert.notEqual(s.device.etag, oldEtag);
  s.render.fail = true;
  await s.patch({ contrast: 1.4 });
  const before = structuredClone(s.current());
  assert.equal((await s.device.wake({ wake: "button" })).status, 500);
  assert.deepEqual(s.current(), before);
  s.render.fail = false;
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "b");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "d" });
  await s.restart();
  await s.device.wake({ wake: "motion" });
  assert.equal(s.current()?.guid, "d");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 });
  await s.device.wake();
  assert.equal(s.current()?.guid, "a");
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  const photo = structuredClone(s.current());
  const card = await s.device.wake();
  assert.equal(readOpenPaperBmp(card.body)[0], 5);
  assert.deepEqual(s.current(), photo);
  assert.equal((await s.device.wake()).status, 304);
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.frames().clients.get("paper").testCard, false);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" });
  await s.device.wake();
  assert.equal(s.current()?.guid, "c");
});

test("OpenPaper: left-out and removed current photos, all left out, empty/unset album, valid telemetry only and wrong-display notice", async (t) => {
  const s = await stack(t);
  await s.device.wake({
    headers: {
      "X-OpenPaper-Battery-Millivolts": "4200",
      "X-OpenPaper-USB-Connected": "0",
      "X-OpenPaper-Charging": "1",
      "X-OpenPaper-WiFi-RSSI": "-67",
      "X-OpenPaper-Orientation": "3",
      "X-OpenPaper-Firmware-Version": "1.2.3",
    },
  });
  const telemetry = s.frames().clients.get("paper").state;
  assert.deepEqual(telemetry, {
    volts: 4.2,
    usb: false,
    charging: true,
    rssi: -67,
    orientation: 3,
    release: "1.2.3",
    display: "epd13",
    wakeup: "timer",
  });
  await s.device.wake({
    headers: {
      "X-OpenPaper-Battery-Millivolts": "nan",
      "X-OpenPaper-USB-Connected": "2",
      "X-OpenPaper-Charging": "2",
      "X-OpenPaper-Firmware-Version": "x".repeat(41),
      "X-OpenPaper-WiFi-RSSI": "-999",
      "X-OpenPaper-Orientation": "4",
    },
  });
  assert.deepEqual(s.frames().clients.get("paper").state, telemetry);
  const before = structuredClone(s.current());
  assert.equal(
    (await s.device.wake({ headers: { "X-OpenPaper-Display": "epd7" } }))
      .status,
    409,
  );
  assert.deepEqual(s.current(), before);
  assert.equal(
    (await s.call("GET", "/api/v2/frames")).body.clients[0].state.display,
    "epd7",
  );
  s.frames().clients.hide("paper", "A", "device");
  const choices = await s.call("GET", "/api/v2/frames/clients/paper/photos");
  assert.equal(choices.status, 200);
  assert.deepEqual(
    choices.body.photos.map((/** @type {any} */ p) => p.guid),
    ["b", "c", "d"],
  );
  await s.device.wake();
  assert.equal(s.current()?.guid, "b");
  s.photos.splice(
    s.photos.findIndex((p) => p.guid === "b"),
    1,
  );
  await s.device.wake();
  assert.equal(s.current()?.guid, "c");
  for (const p of s.photos)
    s.frames().clients.hide("paper", p.guid.toUpperCase(), "all");
  const retained = s.device.bmp;
  assert.equal((await s.device.wake()).status, 304);
  s.photos.length = 0;
  assert.equal((await s.device.wake()).status, 304);
  await s.album.setSource(null);
  assert.equal((await s.device.wake()).status, 304);
  assert.ok(retained && s.device.bmp === retained);
});

for (const [label, start, end] of [
  ["midnight", "2026-12-10T21:50:00Z", "2026-12-11T06:00:00Z"],
  ["spring DST", "2026-03-28T21:50:00Z", "2026-03-29T05:00:00Z"],
  ["autumn DST", "2026-10-24T20:50:00Z", "2026-10-25T06:00:00Z"],
])
  test(`OpenPaper: night across ${label}, sleep through to local 07:00, no drift advance before night ends`, async (t) => {
    const s = await stack(t, start);
    await s.patch({ interval_min: 30 });
    await s.device.wake();
    const initial = structuredClone(s.current());
    await s.clock.advance(30 * 60_000);
    assert.equal((await s.device.wake()).status, 304);
    assert.deepEqual(s.current(), initial);
    assert.equal(s.device.sleep, (Date.parse(end) - s.clock.now()) / 1000);
    await s.clock.advance(Date.parse(end) - s.clock.now() - 30_000);
    await s.device.wake();
    assert.deepEqual(s.current(), initial);
    await s.clock.advance(30_000);
    await s.device.wake();
    assert.equal(s.current()?.guid, "b");
  });

test("OpenPaper: smart caches a JPEG with extraneous bytes before EOI and steps past it", async (t) => {
  const s = await stack(t);
  const jpeg = await sharp({
    create: { width: 240, height: 120, channels: 3, background: "red" },
  }).jpeg({ progressive: true }).toBuffer();
  const noisy = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(64, 42), jpeg.subarray(-2)]);
  const [a, b] = s.photos;
  a.file = join(s.dir, "warning.jpg");
  b.file = join(s.dir, "clean.jpg");
  await writeFile(a.file, noisy);
  await writeFile(b.file, jpeg);
  s.render.renderSpectra = renderSpectra;
  await s.patch({ fit: "smart", order: "date" });
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "a");
  const frames = s.frames();
  assert.equal(Object.keys(frames.faces.a.decisions ?? {}).length, 1);
  const decision = await frames.crop("paper", "a");
  assert.equal(decision.rule, "content");
  const key = `${decision.version}/${decision.aspect}`;
  assert.equal(frames.faces.a.decisions?.[key].crop, decision.crop);
  await frames.facesSaving;
  const saved = JSON.parse(await readFile(join(s.dir, "faces.json"), "utf8"));
  assert.deepEqual(saved.a.decisions[key].crop, decision.crop);
  assert.equal((await s.device.wake({ wake: "button" })).status, 200);
  assert.equal(s.current()?.guid, "b");
});

test("OpenPaper: real render pool and in-process server deliver untouched BMP and measured-colour PNG without blocking the event loop", async (t) => {
  const s = await stack(t);
  const file = join(s.dir, "synthetic.png");
  await sharp({
    create: { width: 80, height: 120, channels: 3, background: "#d2a381" },
  })
    .png()
    .toFile(file);
  for (const p of s.photos) p.file = file;
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  s.render.renderSpectra = (file, options) => pool.renderSpectra(file, options);
  s.render.renderSpectraCard = (options = {}) =>
    pool.renderSpectraCard(options);
  s.render.spectraPreview = async (bmp) =>
    Buffer.from(await pool.spectraPreview(bmp));
  // From before the setting that starts the render to the answer that needs it.
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const start = performance.now();
  loop.enable();
  await s.patch({
    saturation: 1.2,
    date: "day",
    number: "x/y",
    orientation: 90,
  });
  const response = await s.device.wake();
  loop.disable();
  const elapsed = performance.now() - start;
  const stall = loop.max / 1e6;
  t.diagnostic(
    `full render and request: ${Math.round(elapsed)} ms (local target: 3000 ms), longest event loop stall ${Math.round(stall)} ms`,
  );
  assert.equal(response.status, 200);
  readOpenPaperBmp(response.body);
  // Dithering is one block of CPU work. On this thread it stalls the loop:
  // for half of the elapsed time with the two pictures rendered here, against
  // 2 % with the worker. A slow host stretches both figures, so their ratio
  // says where the work ran (PIXD-182).
  assert.ok(stall < elapsed / 5, `the event loop stood still for ${Math.round(stall)} of ${Math.round(elapsed)} ms`);
  const png = await s.call("GET", "/api/v2/frames/clients/paper/preview.png");
  assert.equal((await sharp(png.body).metadata()).width, 1200);
});

/** Observe only. The page or the fetch must have scheduled this exact comparison.
 * @param {import("../../src/frames/openpaper.js").OpenPaperFrames} op @param {string} guid */
async function awaitComparison(op, guid) {
  const { key } = op.request("paper", guid, true);
  const job = op.jobs.pending.get(key);
  assert.ok(job || op.cache.entries.has(key), "production scheduled the comparison");
  if (job) await job.work;
  assert.equal(op.cache.entries.get(key)?.kind, "comparison");
}

test("OpenPaper: createApp's render object delivers photos, both cards and previews through the real worker", async (t) => {
  const { app, base, dataDir, api } = await startStack(t, {
    mqtt: false,
    config: (config) => {
      config.devices = [];
    },
  });
  const frames = app.modules.frames;
  // Keep the worker and guard wired by createApp. Give this success-path
  // fixture deterministic headroom regardless of the test host's free RAM.
  let checks = 0;
  frames.openpaper.jobs.guard.memory = async () => {
    checks++;
    return 1024 ** 3;
  };
  const file = join(dataDir, "synthetic.png");
  await sharp({
    create: { width: 80, height: 120, channels: 3, background: "#d2a381" },
  })
    .png()
    .toFile(file);
  const photos = [
    {
      guid: "synthetic",
      taken: "2026-01-01",
      width: 80,
      height: 120,
      file,
      bytes: 1,
    },
  ];
  const album = frames.deps.album;
  album.photos = () => photos;
  album.photo = (guid) => photos.find((p) => p.guid === guid);
  album.status = () => ({ set: true, photos: photos.length });
  // Everything that renders is the pool's: its answer and its error as they
  // are, nothing rendered in this process instead (PIXD-182). `thumbnail` is
  // sharp's own thread work. A new method has to be added to the pool's or here.
  const render = /** @type {Record<string, (...args: unknown[]) => Promise<unknown>>} */ (/** @type {unknown} */ (frames.deps.render));
  const pooled = Object.keys(render).filter((method) => method !== "thumbnail");
  assert.deepEqual([...pooled].sort(), ["focus", "renderEink", "renderSpectra", "renderSpectraCard", "renderSpectraComparison", "renderWedge", "sentPhoto", "spectraPreview"]);
  for (const method of pooled) {
    const worker = t.mock.method(RenderPool.prototype, /** @type {any} */ (method), async () => answer);
    const args = [{}, {}, {}, {}].slice(0, render[method].length);
    const answer = {};
    assert.equal(await render[method](...args), answer, `${method} answers what the pool answers`);
    assert.equal(worker.mock.callCount(), 1);
    const passed = /** @type {unknown[]} */ (worker.mock.calls[0].arguments);
    assert.ok(passed.length === args.length && passed.every((arg, i) => arg === args[i]), `${method} passes on what it was asked`);
    const error = new Error("the pool failed");
    worker.mock.mockImplementation(async () => { throw error; });
    await assert.rejects(render[method](...args), (actual) => actual === error, `${method} fails when the pool fails`);
    worker.mock.restore();
  }
  // And the frame's pictures below really come that way.
  const used = Object.fromEntries(pooled.map((method) => [method, t.mock.method(RenderPool.prototype, /** @type {any} */ (method))]));
  const added = await api("/api/v2/frames/openpaper", {
    body: { name: "paper" },
  });
  assert.equal(added.status, 201);
  const device = new FakeOpenPaper(
    base + added.body.path,
    added.body.user,
    added.body.password,
  );
  // Pin the buffer turn for this wiring test so a changing probe sensor
  // doesn't start a second full comparison. Auto has separate geometry tests.
  // And the classic method for the photo: a new frame's is Feedback
  // (PIXD-193), whose cold first fetch is answered with the calibrated
  // picture and upgraded at the next wake ("OpenPaper preset" below); here
  // the comparison is the one research render through the real worker.
  const fixed = await api("/api/v2/frames/clients/paper", {
    method: "PATCH",
    body: { settings: { orientation: 0, dither: "jarvis-judice-ninke" } },
  });
  assert.equal(fixed.status, 200);
  const tags = new Set();
  for (const mode of ["photo", "test-card", "comparison-card"]) {
    if (mode !== "photo")
      assert.equal(
        (
          await api(`/api/v2/frames/clients/paper/${mode}`, {
            method: "POST",
            body: {},
          })
        ).status,
        200,
      );
    const previous = device.etag;
    let response = await device.wake();
    if (mode === "comparison-card" && response.status === 304) {
      // The real worker can exceed the 150 ms research grace on both legs.
      assert.equal(device.etag, previous);
      assert.equal(frames.renders.comparison("paper")?.offered, false);
      await awaitComparison(frames.openpaper, "synthetic");
      response = await device.wake();
    }
    assert.equal(response.status, 200, mode);
    readOpenPaperBmp(response.body);
    tags.add(response.headers.get("etag"));
    const preview = await fetch(
      `${base}/api/v2/frames/clients/paper/preview.png`,
    );
    assert.equal(preview.status, 200, mode);
    const metadata = await sharp(
      Buffer.from(await preview.arrayBuffer()),
    ).metadata();
    assert.deepEqual(
      [metadata.format, metadata.width, metadata.height],
      ["png", 1200, 1600],
    );
    assert.equal((await device.wake()).status, 304, `${mode} stays held`);
  }
  for (const method of ["focus", "renderSpectra", "renderSpectraCard", "renderSpectraComparison", "spectraPreview"])
    assert.ok(used[method].mock.callCount() > 0, `${method} ran in the pool`);
  assert.equal(checks, 1, "only the uncached comparison needs research memory");
  assert.equal(tags.size, 3);
});

test("OpenPaper: concurrent due wakes advance once; disk failure rolls back; a removed photo keeps its place; choosing the current photo holds it", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.clock.advance(5 * 60_000);
  const auth = {
    Authorization: `Basic ${Buffer.from(`paper:${s.credentials.password}`).toString("base64")}`,
    "X-OpenPaper-Display": "epd13",
    "X-OpenPaper-Wakeup": "timer",
    "If-None-Match": s.device.etag ?? "",
  };
  const answers = await Promise.all([
    s.call("GET", s.credentials.path, undefined, auth),
    s.call("GET", s.credentials.path, undefined, auth),
  ]);
  assert.deepEqual(
    answers.map((a) => a.status),
    [200, 200],
  );
  assert.equal(answers[0].headers.get("etag"), answers[1].headers.get("etag"));
  assert.equal(s.current()?.guid, "b");
  const clients = s.frames().clients;
  const save = clients.save.bind(clients);
  clients.save = () => Promise.reject(new Error("synthetic disk failure"));
  const before = structuredClone(s.current());
  const failed = await s.device.wake({ wake: "button" });
  assert.equal(failed.status, 500);
  assert.deepEqual(s.current(), before);
  clients.save = save;
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "c");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" });
  await s.device.wake();
  assert.equal(s.current()?.guid, "c");
  s.photos.splice(
    s.photos.findIndex((p) => p.guid === "c"),
    1,
  );
  await s.device.wake();
  assert.equal(
    s.current()?.guid,
    "d",
    "removed C keeps its position after A/B",
  );
});

test("OpenPaper: a wake writes clients.json only when that changes what is on disk (PIXD-177)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  const clients = s.frames().clients;
  const file = clients.file;
  const save = clients.save.bind(clients);
  let asked = 0;
  let writes = 0;
  clients.save = async () => {
    // Every write is a new file under the old name.
    const { ino } = await stat(file);
    await save();
    if ((await stat(file)).ino !== ino) writes++;
    assert.deepEqual((await s.disk()).clients.paper, JSON.parse(JSON.stringify(clients.get("paper"))), "whoever waited for the save finds it on disk");
    asked++; // last: the counts below are read once five are through
  };
  const counts = [];
  for (const [gap, wake, status] of /** @type {const} */ ([
    [60_000, "timer", 304], // names the first picture for the first time: delivered
    [60_000, "timer", 304],
    [300_000, "timer", 200],
    [60_000, "button", 200],
    [60_000, "motion", 304],
    [60_000, "motion", 304],
  ])) {
    await s.clock.advance(gap);
    await waitFor(() => clients.saveDue === null);
    asked = writes = 0;
    assert.equal((await s.device.wake({ wake })).status, status);
    await s.clock.advance(31_000); // the telemetry's own save
    await waitFor(() => asked === 5);
    counts.push(writes);
  }
  assert.deepEqual(counts, [4, 3, 3, 4, 4, 3], "of five each; the fourth is a validator's first appearance");
  clients.save = save;

  // Nothing is taken for written that is not there.
  const text = await readFile(file, "utf8");
  const sameSize = async () => {
    // Restored in place, with its dates: only the content tells.
    const { ino, size, mtimeMs, atimeMs } = await stat(file);
    const handle = await open(file, "r+");
    await handle.write(text.replace('"room": "Room"', '"room": "Hall"'), 0);
    await handle.close();
    await utimes(file, atimeMs / 1000, mtimeMs / 1000);
    const now = await stat(file);
    assert.deepEqual([now.ino, now.size, now.mtimeMs], [ino, size, mtimeMs]);
    assert.notEqual(await readFile(file, "utf8"), text);
  };
  for (const spoil of [() => writeFile(file, "{}"), () => rm(file), sameSize]) {
    await spoil();
    await clients.save();
    assert.equal(await readFile(file, "utf8"), text);
  }
  clients.get("paper").room = "Elsewhere";
  clients.file = join(s.dir, "missing", "clients.json");
  await assert.rejects(clients.save(), { code: "ENOENT" });
  clients.file = file;
  clients.get("paper").room = "Room"; // rolled back: what is on disk again
  await clients.save();
  assert.equal(await readFile(file, "utf8"), text);
  clients.get("paper").room = "Elsewhere";
  await clients.save();
  assert.equal((await s.disk()).clients.paper.room, "Elsewhere");
});

test("OpenPaper: render deadline includes queued requests; timeout or a changed choice cannot commit a late render", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const initial = structuredClone(s.current());
  const render = s.render.renderSpectra;
  /** @type {(() => void)|undefined} */ let release;
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  s.render.renderSpectra = async (file, options) => {
    await gate;
    return render(file, options);
  };
  await s.patch({ contrast: 0.6 });
  // Start two requests while the new setting's render is held, then exhaust
  // both budgets without letting the render finish.
  const first = s.device.wake({ wake: "button" });
  const second = s.device.wake();
  // One probe plus up to three real transfers: admit each attempt before
  // exhausting its budget, while every render stays held behind the gate.
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    await s.clock.advance(8001);
  }
  assert.deepEqual(
    (await Promise.all([first, second])).map((a) => a.status),
    [503, 503],
  );
  assert.deepEqual(s.current(), initial);
  release?.();
  await s.device.wake({ wake: "reset", forced: true });
  assert.equal(
    s.current()?.guid,
    initial?.guid,
    "late timed-out button did not step",
  );
  s.render.renderSpectra = render;
});

test("OpenPaper: random order completes each round, survives restart and skips left-out photos", async (t) => {
  const s = await stack(t);
  await s.patch({ order: "random", interval_min: 5, night: null });
  /** @type {string[]} */ const seen = [];
  for (let i = 0; i < 12; i++) {
    await s.device.wake();
    seen.push(s.current()?.guid ?? "");
    await s.clock.advance(5 * 60_000);
    if (i === 5) await s.restart();
  }
  for (let i = 0; i < 12; i += 4)
    assert.equal(new Set(seen.slice(i, i + 4)).size, 4);
  const hidden = s.current()?.guid ?? "a";
  s.frames().clients.hide("paper", hidden.toUpperCase(), "device");
  for (let i = 0; i < 4; i++) {
    await s.device.wake();
    assert.notEqual(s.current()?.guid, hidden);
    await s.clock.advance(5 * 60_000);
  }
});

test("OpenPaper: unsuccessful credential writes leave no orphan frame and keep the previous password valid", async (t) => {
  const s = await stack(t);
  const clients = s.frames().clients;
  const save = clients.save.bind(clients);
  clients.save = () => Promise.reject(new Error("synthetic disk failure"));
  assert.equal(
    (await s.call("POST", "/api/v2/frames/openpaper", { name: "other" }))
      .status,
    500,
  );
  assert.equal(clients.clients.has("other"), false);
  assert.equal(
    (await s.call("POST", "/api/v2/frames/clients/paper/password")).status,
    500,
  );
  clients.save = save;
  assert.equal((await s.device.wake()).status, 200);
});

test("OpenPaper: an acknowledged due timer steps after schedule/order or render settings change", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const initial = s.current()?.guid;
  const etag = s.device.etag;
  await s.clock.advance(6 * 60_000);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  assert.notEqual(s.current()?.guid, initial);
  const stepped = s.current()?.guid;
  assert.notEqual(s.device.etag, etag);
  assert.equal(s.device.sleep, 300);
  const before = s.device.etag;
  await s.patch({ order: "random" });
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, stepped);
  assert.equal(s.device.etag, before, "order affects the next step, not the current image");
  await s.clock.advance(5 * 60_000);
  await s.patch({ saturation: 1.3 });
  await s.device.wake();
  assert.notEqual(s.current()?.guid, stepped);
  assert.equal(s.device.sleep, 300);
});

test("OpenPaper: calibration card works without an album and always sleeps a full interval, including 304, HEAD, restart and night", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  await s.device.wake();
  const pointer = structuredClone(s.current());
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  s.photos.length = 0;
  await s.album.setSource(null);
  for (const advance of [0, 31 * 60_000, 86400_000]) {
    await s.clock.advance(advance);
    const reply = await s.device.wake();
    assert.ok(reply.status === 200 || reply.status === 304);
    assert.equal(s.device.sleep, 1800);
    assert.deepEqual(s.current(), pointer);
  }
  assert.equal((await s.device.wake({ method: "HEAD" })).status, 304);
  assert.equal(s.device.sleep, 1800);
  await s.restart();
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 1800);
  await s.patch({ night: { start: "23:00", end: "07:00" } });
  await s.clock.advance(Date.parse("2026-12-12T23:00:00Z") - s.clock.now());
  assert.equal((await s.device.wake()).status, 304, "the night window leaves the card unchanged");
  assert.equal(s.device.sleep, 7 * 3600);
  assert.deepEqual(s.current(), pointer);
  assert.equal(
    (await s.call("GET", "/api/v2/frames/clients/paper/preview.png")).status,
    200,
  );
});

test("OpenPaper: comparison card requires a visible photo, holds its source/crop and uses the same sleep, restart and exit rules", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  const pointer = structuredClone(s.current());
  assert.equal(
    (await s.call("POST", "/api/v2/frames/clients/paper/comparison-card"))
      .status,
    200,
  );
  const comparison = await s.device.wake();
  assert.equal(comparison.status, 200);
  assert.equal(s.frames().clients.get("paper").comparisonPhoto, "a");
  readOpenPaperBmp(comparison.body);
  await s.clock.advance(86400_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 300);
  assert.deepEqual(s.current(), pointer);
  await s.restart();
  assert.equal((await s.device.wake()).status, 304);
  const preview = await s.call(
    "GET",
    "/api/v2/frames/clients/paper/preview.png",
  );
  assert.equal(preview.status, 200);
  await s.device.wake({ wake: "button" });
  assert.equal(s.frames().clients.get("paper").testCard, false);
  assert.equal(s.frames().clients.get("paper").comparisonPhoto, null);
  assert.equal(s.current()?.guid, "b");
  for (const p of s.photos)
    s.frames().clients.hide("paper", p.guid.toUpperCase(), "device");
  assert.equal(
    (await s.call("POST", "/api/v2/frames/clients/paper/comparison-card"))
      .status,
    404,
  );
  assert.equal(
    (await s.call("POST", "/api/v2/frames/clients/paper/test-card")).status,
    200,
  );
  assert.equal(
    (await s.device.wake()).status,
    200,
    "flat card works with all photos left out",
  );
});

wakeMatrix.push({ name: "decode failures keep the panel, skip at three, persist and retry only a changed source", async run(s) {
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  const op = s.frames().openpaper;
  await waitFor(() => !op.jobs.pending.size);
  await op.jobs.clear();
  s.photos[1].bytes++;
  s.render.bad.add("b");
  // Both legs of the button wake try the photo: the wake counts once (PIXD-178).
  op.prewarm = () => {};
  const tag = s.device.etag;
  const retained = s.device.bmp;
  assert.equal((await s.device.wake({ wake: "button" })).status, 304);
  assert.deepEqual(
    s.device.requests.slice(-2).map((r) => r.status),
    [200, 304],
  );
  assert.equal((await s.disk()).clients.paper.decodeFailures.b.count, 1);
  assert.equal(s.current()?.guid, "a");
  assert.ok(retained && s.device.bmp === retained);
  assert.equal(s.device.etag, tag);
  assert.equal(s.frames().openpaper.jobs.failures.size, 0);
  assert.equal(s.frames().clients.get("paper").retryButton, true);
  assert.equal(s.device.sleep, 60);
  await s.clock.advance(s.device.sleep * 1000);
  // The count and the wake it is of survive a restart between the legs.
  assert.equal((await s.device.wake({ between: async () => {
    await s.restart();
    s.frames().openpaper.prewarm = () => {};
  } })).status, 304);
  assert.equal((await s.disk()).clients.paper.decodeFailures.b.count, 2);
  assert.equal(s.current()?.guid, "a");
  assert.equal(s.device.sleep, 60);
  await s.clock.advance(s.device.sleep * 1000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "c");
  assert.equal(s.frames().clients.get("paper").retryButton, false);
  assert.equal(
    s.logs.filter((line) => line.includes("skipping photo b")).length,
    1,
  );
  const overview = (await s.call("GET", "/api/v2/frames")).body;
  assert.deepEqual(overview.clients[0].skippedPhotos, [
    { guid: "b", taken: "2026-01-02" },
  ]);
  assert.equal((await s.disk()).clients.paper.decodeFailures.b.count, 3);
  await s.restart();
  assert.ok(
    !s
      .frames()
      .openpaper.photos("paper")
      .some((p) => p.guid === "b"),
  );
  await s.album.syncNow();
  assert.ok(
    !s
      .frames()
      .openpaper.photos("paper")
      .some((p) => p.guid === "b"),
    "unchanged sync does not retry",
  );
  const b = s.photos.find((p) => p.guid === "b");
  assert.ok(b);
  b.bytes++;
  s.render.bad.clear();
  await s.album.syncNow();
  assert.ok(
    s
      .frames()
      .openpaper.photos("paper")
      .some((p) => p.guid === "b"),
  );
  assert.equal(
    (await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" }))
      .status,
    200,
  );
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  return { guid: "c", status: 200 };
} });

test("OpenPaper broken photo: rendering ahead, previews, samples and HEAD never count a decode failure; wakes do, unless the photo was replaced (PIXD-178)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  const op = s.frames().openpaper;
  await waitFor(() => !op.jobs.pending.size);
  const before = playback(s);
  s.render.bad.add("b");
  s.photos[1].bytes++;
  const failures = () => s.frames().clients.get("paper").decodeFailures?.b;
  const calls = s.render.calls;
  for (let attempt = 0; attempt < 4; attempt++) {
    await op.warm("paper");
    await waitFor(() => !op.jobs.pending.size);
    await assert.rejects(op.preview("paper", "b"), { code: "PHOTO_DECODE_FAILED" });
    await assert.rejects(op.rendered("paper", "b", false, true, false, { reason: "sample" }), { code: "PHOTO_DECODE_FAILED" });
  }
  assert.equal(s.render.calls, calls + 12, "every one of them tried the photo");
  assert.equal(failures(), undefined);
  assert.deepEqual(op.skipped("paper"), []);
  assert.deepEqual(playback(s), before);

  op.prewarm = () => {};
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" });
  await s.call("HEAD", s.credentials.path, undefined, s.device.headers());
  assert.equal(failures(), undefined, "a HEAD is no wake");
  // The file was replaced while the wake's render failed: that says nothing about the new one.
  const render = s.render.renderSpectra;
  s.render.renderSpectra = async (file, options) => {
    if (file === "b") s.photos[1].bytes++;
    return render(file, options);
  };
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(failures(), undefined);
  s.render.renderSpectra = render;
  // A leg that finds the photo's look-ahead under way counts by itself: once, for its wake.
  for (let count = 1; count <= 3; count++) {
    await s.clock.advance(s.device.sleep * 1000);
    void op.warm("paper");
    await s.device.wake();
    await waitFor(() => !op.jobs.pending.size);
    assert.equal((await s.disk()).clients.paper.decodeFailures.b.count, count);
  }
  assert.deepEqual(op.skipped("paper").map(photo => photo.guid), ["b"]);
  assert.equal(op.jobs.failures.size, 0);
});

test("OpenPaper broken photo: a photo that fails to decode after the frame was answered still counts for the wake that asked, and is skipped after three (PIXD-178)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null, dither: "feedback" });
  const op = s.frames().openpaper;
  op.jobs.guard.memory = async () => 1024 ** 3;
  await waitFor(() => !op.jobs.pending.size);
  await s.device.wake();
  await waitFor(() => !op.jobs.pending.size);
  assert.equal(s.current()?.guid, "a");
  op.prewarm = () => {};
  await op.jobs.clear("b");
  s.photos[1].bytes++;
  const render = s.render.renderSpectra;
  /** @type {Array<() => void>} */
  let held = [];
  s.render.renderSpectra = async (file, options) => {
    if (file !== "b") return render(file, options);
    await new Promise((resolve) => held.push(() => resolve(undefined)));
    throw Object.assign(new Error("synthetic decode failure"), { code: "PHOTO_DECODE_FAILED" });
  };
  await s.clock.advance(5 * 60_000);
  for (let count = 1; count <= 3; count++) {
    // The research method gets 150 ms: the frame has its answer before the render fails.
    const wake = s.device.wake();
    await waitFor(() => held.length);
    await s.clock.advance(200);
    assert.equal((await wake).status, 304);
    assert.equal(s.frames().clients.get("paper").decodeFailures?.b?.count ?? 0, count - 1);
    for (const release of held) release();
    held = [];
    await waitFor(() => !op.jobs.pending.size);
    await waitFor(() => s.frames().clients.get("paper").decodeFailures?.b?.count === count);
    assert.equal(s.current()?.guid, "a");
    assert.equal(s.device.sleep, 60);
    await s.clock.advance(s.device.sleep * 1000);
  }
  await s.device.wake();
  assert.equal(s.current()?.guid, "c");
});

test("OpenPaper broken photo: a file that cannot be read keeps the picture with a bounded retry and never costs the photo its method (PIXD-178)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 10, night: null, dither: "feedback" });
  const op = s.frames().openpaper;
  op.jobs.guard.memory = async () => 1024 ** 3;
  await waitFor(() => !op.jobs.pending.size);
  await s.device.wake();
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  await op.jobs.clear("b");
  const tag = s.device.etag;
  const draws = s.device.draws;
  s.render.unread.add("b");
  await s.clock.advance(10 * 60_000);
  const { key } = op.request("paper", "b");
  const sleeps = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal((await s.device.wake()).status, 304);
    sleeps.push(s.device.sleep);
    // Rendering ahead fails between the wakes too, as often as the delay allows.
    await s.clock.advance(s.device.sleep * 1000);
    await assert.rejects(op.rendered("paper", "b", false, true), { code: "PHOTO_READ_FAILED" });
    await s.clock.advance(480_000);
  }
  assert.deepEqual(sleeps, [120, 480], "doubling with every failure");
  assert.deepEqual([s.current()?.guid, s.device.etag, s.device.draws], ["a", tag, draws]);
  assert.equal(s.frames().clients.get("paper").decodeFailures?.b, undefined);
  assert.equal(op.jobs.failures.get(key)?.count, 4);
  assert.equal(op.jobs.failures.get(key)?.kind, "Photo file could not be read");
  assert.equal(op.jobs.methodFailures(key), 0);
  const [row] = op.jobs.stats().failures;
  assert.deepEqual([row.id, row.count, row.unread], [key, 4, 4], "the page can tell");
  s.render.unread.clear();
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, s.current()?.renderKey], ["b", key], "the photo, in the look the owner chose");
  assert.equal(op.jobs.failures.size, 0);
});

test("OpenPaper broken photo: a truncated photo and a missing file through the real detection and renderer: only the truncated one counts, neither ends in an HTTP error (PIXD-178)", async (t) => {
  const s = await stack(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const op = s.frames().openpaper;
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  const file = join(s.dir, "b.jpg");
  const whole = await sharp({ create: { width: 200, height: 300, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).jpeg().toBuffer();
  s.photos[1].file = file;
  // Only this photo goes to the worker. Its detection opens the file before the renderer does.
  const { focus, renderSpectra } = s.render;
  s.render.focus = /** @type {any} */ ((/** @type {any[]} */ ...args) => args[0] === file ? pool.focus(...(/** @type {[any, any, any, any]} */ (args))) : /** @type {any} */ (focus)(...args));
  s.render.renderSpectra = /** @type {any} */ ((/** @type {any[]} */ ...args) => args[0] === file ? pool.renderSpectra(...(/** @type {[any, any, any]} */ (args))) : /** @type {any} */ (renderSpectra)(...args));
  await s.clock.advance(5 * 60_000);
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal((await s.device.wake()).status, 304, `missing, wake ${attempt}`);
    await s.clock.advance(s.device.sleep * 1000);
  }
  assert.equal(s.frames().clients.get("paper").decodeFailures?.b, undefined);
  assert.equal(s.frames().faceFailures.size, 0);
  assert.notEqual(s.frames().faces.b?.source, op.fingerprint("b"), "nor is it marked as a photo without faces");
  await writeFile(file, whole.subarray(0, whole.length / 2));
  for (const status of [304, 304, 200]) {
    assert.equal((await s.device.wake()).status, status);
    await s.clock.advance(s.device.sleep * 1000);
  }
  assert.equal(s.current()?.guid, "c");
  assert.equal(s.frames().clients.get("paper").decodeFailures?.b?.count, 3);
  await writeFile(file, whole);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" });
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b", "a replaced file is a new photo");
});

/** Photo b as a path of its own, read before it is drawn. As a folder it has a size and a date like any file, and
 * nobody can read it, root neither. @param {WakeStack} s @param {boolean} [whole] a file that can be read */
async function photoOnDisk(s, whole = false) {
  const file = join(s.dir, "b.jpg");
  await (whole ? writeFile(file, "photo") : mkdir(file));
  s.photos[1].file = file;
  const { focus, renderSpectra: render } = s.render;
  const seen = { file, reads: 0 };
  // Face detection is the first to read a photo.
  s.render.focus = async (path, width, height) => {
    if (path !== file) return focus(path, width, height);
    seen.reads++;
    return withPhoto(path, () => focus(path, width, height));
  };
  s.render.renderSpectra = (path, options) => {
    if (path !== file || s.render.unread.has(path)) return render(path, options);
    seen.reads++;
    return withPhoto(path, () => render(path, options));
  };
  return seen;
}
/** An album sync ends, and what the service does about it. @param {WakeStack} s */
async function synced(s) {
  const op = s.frames().openpaper;
  const after = op.synced.bind(op);
  /** @type {Promise<void>|undefined} */
  let work;
  op.synced = () => (work = after());
  s.album.mirrored();
  op.synced = after;
  assert.ok(work, "the service passes the sync on");
  await work;
  await waitFor(() => !op.jobs.pending.size);
}
/** Real wakes at the times the frame was told, until the photo changes. @param {WakeStack} s @param {number} limit */
async function wakesUntilChange(s, limit) {
  const from = s.current()?.guid;
  const { draws, etag } = s.device;
  for (let wakes = 1; wakes <= limit; wakes++) {
    const { status } = await s.device.wake();
    if (s.current()?.guid !== from) return wakes;
    assert.deepEqual([status, s.device.etag, s.device.draws], [304, etag, draws], "the frame keeps its picture");
    assert.ok(s.device.sleep >= 60 && s.device.sleep <= Number(s.frames().clients.get("paper").settings.interval_min) * 60);
    // The album syncs every 15 minutes: before many a retry too.
    await synced(s);
    await s.clock.advance(s.device.sleep * 1000);
  }
  return Infinity;
}

test("OpenPaper broken photo: a file that stays unreadable is passed by after three wakes, whatever the album syncs between them; a changed file is back at once (PIXD-178)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 60, night: null });
  await s.device.wake();
  const b = await photoOnDisk(s);
  await synced(s);
  await s.clock.advance(3600_000);
  const { draws } = s.device;
  assert.equal(await wakesUntilChange(s, 6), 3);
  assert.equal(s.frames().clients.get("paper").decodeFailures?.b, undefined, "apart from the decode count");
  assert.ok(s.album.rechecks.includes("b"), "the next sync looks after the file");
  assert.equal(s.logs.filter((line) => line.includes("passing by photo b")).length, 1);
  // From here on it costs no wake: every photo comes at its time, with a sync before each.
  const { reads } = b;
  const shown = [];
  for (let turn = 0; turn < 4; turn++) {
    shown.push(s.current()?.guid);
    assert.equal(s.device.sleep, 3600);
    await synced(s);
    await s.clock.advance(3600_000);
    assert.equal((await s.device.wake()).status, 200);
  }
  assert.deepEqual([shown, s.device.draws - draws, b.reads], [["c", "d", "a", "c"], 5, reads]);
  assert.equal((await s.call("GET", "/api/v2/frames/clients/paper/photos")).body.photos.length, 3);
  await rmdir(b.file);
  await writeFile(b.file, "photo");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" });
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b", "no sync needed to notice");
});

test("OpenPaper broken photo: a chosen photo whose file cannot be read follows the same rule; the choice stays, and a sync that can read the file tries it again (PIXD-178)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 60, night: null });
  await s.device.wake();
  await photoOnDisk(s, true);
  const op = s.frames().openpaper;
  const { file } = s.photos[1];
  s.render.unread.add(file);
  const next = () => s.frames().clients.get("paper").playlist.next;
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" });
  await waitFor(() => !op.jobs.pending.size);
  // Not due yet: the third wake gives the choice up for now and the shown photo keeps its time.
  for (const passed of [0, 0, 1]) {
    await s.clock.advance(400_000);
    assert.equal((await s.device.wake()).status, 304);
    assert.deepEqual([op.passedBy("paper").size, s.current()?.guid, next(), s.device.draws], [passed, "a", "b", 1]);
  }
  assert.equal(s.device.sleep, 3600 - 3 * 400 - 9, "the schedule again, no retry");
  await s.clock.advance(s.device.sleep * 1000);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, next()], ["c", "b"]);
  // The file reads fine here, and the renderer still fails: one answer, no second hold.
  await synced(s);
  assert.equal(op.passedBy("paper").size, 0);
  await s.clock.advance(3600_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, next(), op.passedBy("paper").size], ["d", "b", 1]);
  s.render.unread.clear();
  await synced(s);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, next(), op.jobs.failures.size, op.unread.get(op.client("paper"))?.size], ["b", null, 0, 0]);
});

test("OpenPaper broken photo: an unreadable file found out after the answer holds the slideshow for three wakes, not again after a sync (PIXD-178)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  await s.patch({ interval_min: 60, night: null, dither: "feedback" });
  const op = s.frames().openpaper;
  op.jobs.guard.memory = async () => 1024 ** 3;
  for (const guid of ["a", "c", "d"]) await op.rendered("paper", guid);
  await s.device.wake();
  const b = await photoOnDisk(s);
  const { focus } = s.render;
  /** @type {Array<() => void>} */
  let held = [];
  s.render.focus = async (file, width, height) => {
    if (file === b.file) await new Promise((resolve) => held.push(() => resolve(undefined)));
    return focus(file, width, height);
  };
  await s.clock.advance(3600_000);
  for (let wakes = 1; wakes <= 3; wakes++) {
    const wake = s.device.wake();
    await waitFor(() => held.length);
    await s.clock.advance(200);
    assert.equal((await wake).status, 304);
    for (const release of held) release();
    held = [];
    await waitFor(() => !op.jobs.pending.size);
    await s.clock.advance(s.device.sleep * 1000);
  }
  // Nobody asks for it again, so no later failure can hold the frame.
  s.render.focus = (file, width, height) => (file === b.file ? Promise.reject(new Error("asked again")) : focus(file, width, height));
  for (const guid of ["c", "d", "a", "c"]) {
    await synced(s);
    assert.equal((await s.device.wake()).status, 200, guid);
    assert.equal(s.current()?.guid, guid);
    await s.clock.advance(3600_000);
  }
});

test("OpenPaper broken photo: rendering ahead that keeps failing cannot hold back every wake's own try and so the slideshow (PIXD-178)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  await s.patch({ interval_min: 30, night: null });
  const op = s.frames().openpaper;
  await s.device.wake();
  const b = await photoOnDisk(s);
  const ahead = () => assert.rejects(op.rendered("paper", "b", false, true), { code: "PHOTO_READ_FAILED" });
  // The retry delay has grown to a whole interval before the frame first asks for it.
  for (let sync = 0; sync < 6; sync++) {
    await ahead();
    await s.clock.advance(1800_000);
  }
  // Each time the album syncs a minute before the frame wakes, and uses the one try the delay allows.
  for (const [status, guid] of /** @type {const} */ ([[304, "a"], [304, "a"], [200, "c"]])) {
    await ahead();
    await s.clock.advance(60_000);
    const { reads } = b;
    assert.equal((await s.device.wake()).status, status);
    assert.deepEqual([s.current()?.guid, b.reads, s.device.sleep], [guid, reads, 1800]);
    await s.clock.advance(1740_000);
  }
});

test("OpenPaper broken photo: with every file unreadable no wake ends in an HTTP error, and the first readable photo is shown (PIXD-178)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  const op = s.frames().openpaper;
  await waitFor(() => !op.jobs.pending.size);
  await op.jobs.clear();
  for (const { guid } of s.photos) s.render.unread.add(guid);
  const sleeps = [];
  for (let wake = 0; wake < 16; wake++) {
    const { status } = await s.device.wake();
    assert.ok(status === 200 || status === 304, `wake ${wake} ended with ${status}`);
    assert.ok(s.device.bmp && waitingBmp(s.device.bmp, false), "the waiting picture");
    sleeps.push(s.device.sleep);
    await waitFor(() => !op.jobs.pending.size);
    await s.clock.advance(s.device.sleep * 1000);
  }
  assert.ok(sleeps.every((sleep) => sleep >= 60 && sleep <= 300), String(sleeps));
  assert.deepEqual(sleeps.slice(-4), [300, 300, 300, 300], "one try an interval in the end");
  assert.deepEqual([s.device.draws, op.passedBy("paper").size, op.photos("paper").length], [1, 4, 4]);
  s.render.unread.delete("c");
  for (let wake = 0; wake < 8 && !s.current(); wake++) {
    s.photos[2].file = "c";
    s.photos[2].bytes = 2; // the sync brought c's file back
    await s.device.wake();
    await s.clock.advance(s.device.sleep * 1000);
  }
  assert.deepEqual([s.current()?.guid, s.device.draws], ["c", 2]);
});

test("OpenPaper broken photo: a comparison of an unreadable photo ends after three wakes, a paused photo stays (PIXD-178)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 60, night: null });
  await s.device.wake();
  const op = s.frames().openpaper;
  await waitFor(() => !op.jobs.pending.size);
  s.render.unread.add("a");
  await s.call("POST", "/api/v2/frames/clients/paper/comparison-card");
  const card = () => s.frames().clients.get("paper").testCard;
  const wake = async () => {
    await waitFor(() => !op.jobs.pending.size);
    await s.clock.advance(400_000);
    return (await s.device.wake()).status;
  };
  assert.deepEqual([await wake(), card(), await wake(), card(), await wake(), card()], [304, true, 304, true, 200, false]);
  assert.deepEqual([s.current()?.guid, s.device.draws], ["b", 2], "the slideshow goes on with the next photo");

  await waitFor(() => !op.jobs.pending.size);
  s.frames().clients.pause("paper", true);
  s.render.unread.add("b");
  await s.patch({ brightness: 1.1 });
  const { etag } = s.device;
  for (let count = 0; count < 5; count++) assert.equal(await wake(), 304);
  assert.deepEqual([s.current()?.guid, s.device.etag, [...op.passedBy("paper")]], ["b", etag, ["a", "b"]]);
});

for (const code of ["PHOTO_READ_FAILED", "PHOTO_PREPARE_FAILED"])
  test(`OpenPaper broken photo: the cache cleared under a frame's render that ends in ${code} leaves the picture and a bounded retry (PIXD-178)`, async (t) => {
    const s = await stack(t, undefined, undefined, false);
    await s.patch({ interval_min: 5, night: null });
    const op = s.frames().openpaper;
    await s.device.wake();
    await op.rendered("paper", "c");
    const render = s.render.renderSpectra;
    let started = 0;
    const gate = Promise.withResolvers();
    s.render.renderSpectra = async (file, options) => {
      if (file !== "b") return render(file, options);
      started++;
      await gate.promise;
      throw Object.assign(new Error("synthetic failure"), { code });
    };
    await s.clock.advance(300_000);
    const { etag, bmp, draws } = s.device;
    const wake = s.device.wake();
    await waitFor(() => started);
    assert.equal((await s.call("DELETE", "/api/v2/frames/photos/b/renders")).status, 200);
    gate.resolve(undefined);
    assert.equal((await wake).status, 304);
    assert.equal(op.jobs.failures.size, 0, "nothing on record");
    assert.deepEqual([s.device.sleep, s.device.etag, s.device.draws, s.current()?.guid], [60, etag, draws, "a"]);
    assert.ok(s.device.bmp === bmp);
  });

test("OpenPaper broken photo: two wakes make two decode counts, whichever job ends last; an older record goes on from its count (PIXD-178)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  await s.patch({ interval_min: 60, night: null, dither: "feedback", orientation: "auto" });
  const op = s.frames().openpaper;
  op.jobs.guard.memory = async () => 1024 ** 3;
  const button = { wake: "button", headers: { "X-OpenPaper-Orientation": "1" } };
  await s.device.wake({ ...button, wake: "timer" });
  const render = s.render.renderSpectra;
  /** @type {Map<number, () => void>} by the orientation of the variant */
  const held = new Map();
  s.render.renderSpectra = async (file, options) => {
    if (file !== "b") return render(file, options);
    await new Promise((resolve) => held.set(Number(options.orientation), () => resolve(undefined)));
    throw Object.assign(new Error("synthetic decode failure"), { code: "PHOTO_DECODE_FAILED" });
  };
  await s.clock.advance(60_000);
  // Wake 1: the probe reports another orientation than the real GET, so two variants wait for the worker.
  s.device.wakes = 0;
  const probe = s.device.probe(button);
  await waitFor(() => held.size === 1);
  await s.clock.advance(200);
  await probe;
  const real = s.device.real(button);
  await waitFor(() => held.size === 2);
  await s.clock.advance(200);
  assert.equal((await real).status, 200);
  // Wake 2 is a press whose probe got lost. It joins the job of wake 1.
  await s.clock.advance(40_000);
  const second = s.device.real(button);
  await waitFor(() => op.locks.size);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await s.clock.advance(200);
  assert.equal((await second).status, 200);
  assert.deepEqual([...held.keys()].sort(), [0, 90]);
  assert.deepEqual([s.current()?.guid, s.device.draws], ["a", 1], "both presses got the shown picture again");
  const failures = () => s.frames().clients.get("paper").decodeFailures?.b;
  held.get(0)?.(); // both wakes waited for this one: 1, 2
  await waitFor(() => failures()?.count === 2);
  held.get(90)?.(); // and 1 again
  await waitFor(() => !op.jobs.pending.size);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(failures()?.count, 2);
  assert.equal((await s.disk()).clients.paper.decodeFailures.b.wakes.length, 2);
  assert.deepEqual(op.skipped("paper"), []);
  // A file from main has the count alone.
  s.frames().clients.get("paper").decodeFailures = { b: { fingerprint: op.fingerprint("b"), count: 2 } };
  await s.frames().clients.save();
  await s.restart();
  await s.clock.advance(60_000);
  await s.frames().openpaper.decodeFailed("paper", "b", op.fingerprint("b"), s.clock.now());
  assert.deepEqual(s.frames().openpaper.skipped("paper").map((photo) => photo.guid), ["b"]);
  assert.deepEqual(failures(), { fingerprint: op.fingerprint("b"), count: 3, wakes: [s.clock.now()] });
});

test("OpenPaper broken photo: a crop decision for a file that cannot be read is a 503 to ask again, for the iPad and the page, and nothing is stored (PIXD-178)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  const { clients } = s.frames();
  const token = "t".repeat(32);
  clients.requestPairing("ipad", token, { type: "ipad", code: "123456" });
  clients.acceptPairing("ipad", "123456");
  const file = join(s.dir, "b.jpg");
  await sharp({ create: { width: 900, height: 300, channels: 3, background: "#808080" } }).jpeg().toFile(file);
  Object.assign(s.photos[1], { file, width: 900, height: 300 });
  const { focus } = s.render;
  s.render.focus = async () => {
    throw Object.assign(new Error("Photo could not be read (EMFILE)"), { code: "PHOTO_READ_FAILED" });
  };
  const ask = async () => [
    await s.call("GET", "/api/v2/clients/ipad/crops/b", undefined, { Authorization: `Bearer ${token}` }),
    await s.call("GET", "/api/v2/frames/clients/ipad/crops/b"),
  ];
  for (let attempt = 0; attempt < 4; attempt++)
    for (const { status, body } of await ask()) assert.deepEqual([status, body.code], [503, "photo_unreadable"], JSON.stringify(body));
  assert.deepEqual([s.frames().faces.b, s.frames().faceFailures.size, s.album.rechecks.includes("b")], [undefined, 0, true]);
  s.render.focus = focus;
  // Detection got through and the file fails right after it: no "analysis unavailable" to keep (PIXD-198).
  const whole = await readFile(file);
  await rm(file);
  await mkdir(file);
  for (const { status, body } of await ask()) assert.deepEqual([status, body.code], [503, "photo_unreadable"], JSON.stringify(body));
  assert.deepEqual([s.frames().faces.b?.faces, s.frames().faces.b?.decisions], [0, {}]);
  await rmdir(file);
  await writeFile(file, whole);
  for (const { status, body } of await ask()) assert.deepEqual([status, body.mode, body.fallback], [200, "crop", null]);
});

for (const [stage, misses, preview] of /** @type {const} */ ([
  ["crop", 1, false], ["crop", 2, false], ["crop", 2, true],
  ["detection", 1, false], ["detection", 2, false],
  ["render", 1, false], ["render", 4, false], ["render", 2, true],
]))
  test(`Inkplate ${stage === "detection" ? "Fill" : "Smart fill"}: ${misses} failed ${stage} read${misses === 1 ? "" : "s"} for the ${preview ? "captioned preview" : "frame"} (PIXD-198)`, async (t) => {
    const s = await stack(t, undefined, undefined, false);
    const frames = s.frames();
    const token = "t".repeat(32);
    frames.clients.requestPairing("ink", token, { type: "inkplate", code: "123456" });
    frames.clients.acceptPairing("ink", "123456");
    frames.clients.get("ink").settings.fit = stage === "detection" ? "fill" : "smart";
    frames.warming = true; // exercise the image request itself, without a speculative render
    s.photos.splice(1);
    const file = join(s.dir, "a.jpg");
    s.photos[0].file = file;
    await sharp({ create: { width: 90, height: 60, channels: 3, background: "blue" } }).jpeg().toFile(file);
    let reads = 0;
    const warn = t.mock.method(frames.deps.logger, "warn");
    const focus = s.render.focus;
    let detections = 0;
    s.render.focus = async (...args) => {
      detections++;
      if (stage === "detection" && ++reads <= misses)
        throw Object.assign(new Error("Photo could not be read (EMFILE)"), { code: "PHOTO_READ_FAILED" });
      return focus(...args);
    };
    if (stage === "crop") {
      const get = frames.smartCrops.get.bind(frames.smartCrops);
      frames.smartCrops.get = (photo, input, entry) =>
        get(++reads <= misses ? { ...photo, file: s.dir } : photo, input, entry);
    }
    if (stage === "render") frames.deps.render.renderEink = (path, options) =>
      renderEink(++reads <= misses ? s.dir : path, options);
    const ask = (/** @type {string} */ path) => s.call("GET", path, undefined, { Authorization: `Bearer ${token}` });
    const sync = await ask("/api/v2/clients/ink/sync?caps=captions");
    const url = preview ? "/api/v2/frames/clients/ink/preview.png?photo=a" : sync.body.images[0].url;
    for (let attempt = 1; attempt <= Math.floor(misses / 2); attempt++) {
      const answer = await ask(url);
      assert.deepEqual([answer.status, answer.body.code], [503, "photo_unreadable"]);
      assert.deepEqual([reads, s.album.rechecks], [2 * attempt, Array(attempt).fill("a")]);
      if (stage === "crop") assert.deepEqual(frames.faces.a.decisions, {});
      if (stage === "render") assert.equal(Object.keys(frames.faces.a.decisions ?? {}).length, 1);
      assert.equal(warn.mock.callCount(), 1);
      assert.ok(warn.mock.calls[0].arguments[0].includes(`Photo could not be read (${stage === "detection" ? "EMFILE" : "EISDIR"})`));
    }
    assert.equal((await ask(url)).status, 200);
    if (misses === 1) assert.deepEqual([s.album.rechecks, warn.mock.callCount()], [[], 0]);
    assert.equal(reads, misses + 1);
    assert.equal(detections, stage === "detection" ? misses + 1 : 1);
    if (stage !== "detection") assert.equal(Object.keys(frames.faces.a.decisions ?? {}).length, 1);
  });

test("OpenPaper broken photo: a sync clears a speculative read delay before the first wake (PIXD-198)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  const op = s.frames().openpaper;
  await s.patch({ interval_min: 60, night: null });
  await s.device.wake();
  await s.clock.advance(3600_000);
  const b = await photoOnDisk(s, true);
  s.render.unread.add(b.file);
  await assert.rejects(op.rendered("paper", "b", false, true), { code: "PHOTO_READ_FAILED" });
  s.render.unread.clear();
  await synced(s);
  assert.deepEqual([(await s.device.wake()).status, s.current()?.guid], [200, "b"]);
});

test("OpenPaper broken photo: once a sync can read a file again only its read failures are forgotten; what else failed brings JJN at the third time (PIXD-198)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  await s.patch({ interval_min: 60, night: null, dither: "feedback" });
  const op = s.frames().openpaper;
  op.jobs.guard.memory = async () => 1024 ** 3;
  for (const guid of ["a", "c"]) await op.rendered("paper", guid);
  await s.device.wake();
  const b = await photoOnDisk(s, true);
  const render = s.render.renderSpectra;
  s.render.renderSpectra = (file, options) =>
    file === b.file && options.dither === "feedback" && !s.render.unread.has(file)
      ? Promise.reject(new Error("synthetic render failure")) : render(file, options);
  await s.clock.advance(3600_000);
  const { key } = op.request("paper", "b");
  const failure = () => {
    const known = op.jobs.failures.get(key);
    return [known?.count, known?.unread, known?.kind];
  };
  for (let count = 1; count <= 5; count++) {
    if (count === 3) s.render.unread.add(b.file);
    assert.equal((await s.device.wake()).status, count < 5 ? 304 : 200);
    assert.deepEqual(failure(), count < 3 ? [count, undefined, "Render failed"] : [count, count - 2, "Photo file could not be read"]);
    await s.clock.advance(s.device.sleep * 1000);
  }
  assert.equal(s.current()?.guid, "c", "passed by");
  s.render.unread.clear();
  await synced(s);
  assert.deepEqual([failure(), op.jobs.stats().failures[0]?.error], [[2, undefined, "Render failed"], "Render failed"]);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" });
  assert.equal((await s.device.wake()).status, 200, "nothing holds the third try back");
  assert.deepEqual([s.current()?.guid, s.current()?.renderKey], ["b", op.request("paper", "b", false, true).key]);

  // The delay that stays is the one of the last failure that counts.
  for (const [order, count, last] of /** @type {const} */ ([["xrr", 1, 0], ["rxr", 1, 1], ["rrx", 1, 2], ["xrx", 2, 2], ["rr", undefined, undefined]])) {
    await op.jobs.clear("b");
    const from = s.clock.now();
    for (const what of order) {
      if (what === "r") s.render.unread.add(b.file);
      else s.render.unread.clear();
      await assert.rejects(op.rendered("paper", "b", false, true));
      await s.clock.advance(3600_000);
    }
    await op.jobs.readable(key);
    const known = op.jobs.failures.get(key);
    assert.deepEqual([known?.count, known && (known.last - from) / 3600_000], [count, last], order);
  }
});

for (const changed of [false, true])
  test(`OpenPaper broken photo: with one eligible photo its comparison ends after three unreadable wakes too, for good${changed ? ", also when the photo's own picture is not there" : ""} (PIXD-198)`, async (t) => {
    const s = await stack(t);
    s.photos.splice(1);
    const file = join(s.dir, "a.jpg");
    await writeFile(file, "photo");
    s.photos[0].file = file;
    await s.patch({ interval_min: 60, night: null });
    await s.device.wake();
    const op = s.frames().openpaper;
    await waitFor(() => !op.jobs.pending.size);
    s.render.unread.add(file);
    if (changed) await s.patch({ brightness: 1.1 });
    await s.call("POST", "/api/v2/frames/clients/paper/comparison-card");
    const card = () => [s.frames().clients.get("paper").testCard, op.playback("paper").card];
    for (let count = 1; count <= 3; count++) {
      await waitFor(() => !op.jobs.pending.size);
      await s.clock.advance(400_000);
      assert.equal((await s.device.wake()).status, 304);
      assert.deepEqual(card(), count < 3 ? [true, "a"] : [false, null], `wake ${count}`);
    }
    assert.deepEqual([[...op.passedBy("paper")], op.photos("paper").length], [["a"], 1], "still the photo to try");
    const actions = structuredClone(op.client("paper").pictureActions);
    const again = await s.call("POST", "/api/v2/frames/clients/paper/comparison-card");
    assert.deepEqual([again.status, again.body.code], [503, "photo_unreadable"]);
    assert.deepEqual(card(), [false, null], "only the choice of a photo falls back on it");
    assert.deepEqual(op.client("paper").pictureActions, actions);
    await s.clock.advance(400_000);
    assert.equal((await s.device.wake()).status, 304);
    assert.deepEqual(card(), [false, null]);
    s.render.unread.clear();
    await synced(s);
    assert.deepEqual([op.passedBy("paper").size, card()], [0, [false, null]], "the file is back, the comparison is not");
    await s.clock.advance(400_000);
    assert.equal((await s.device.wake()).status, changed ? 200 : 304);
    assert.equal(s.frames().clients.get("paper").lastPicture?.key, op.request("paper", "a").key);
  });

test("OpenPaper broken photo: the page is told how many photos are passed by, apart from those in another format (PIXD-198)", async (t) => {
  const s = await stack(t);
  s.photos[3].width = 60; // the only landscape photo
  await s.patch({ interval_min: 60, night: null, match_orientation: true });
  await s.device.wake();
  await photoOnDisk(s);
  await synced(s);
  const told = async () => {
    const { clients } = (await s.call("GET", "/api/v2/frames")).body;
    const { photos, excluded } = (await s.call("GET", "/api/v2/frames/clients/paper/photos")).body;
    return [photos.map((/** @type {{guid: string}} */ p) => p.guid).join(""), clients[0].unreadablePhotos, clients[0].skippedPhotos.length, excluded];
  };
  assert.deepEqual(await told(), ["abc", 0, 0, { d: "format" }]);
  await s.clock.advance(3600_000);
  assert.equal(await wakesUntilChange(s, 6), 3);
  assert.deepEqual(await told(), ["ac", 1, 0, { b: "unreadable", d: "format" }], "each with its own reason (PIXD-212)");
  s.frames().clients.hide("paper", "B", "device");
  assert.deepEqual(await told(), ["ac", 0, 0, { d: "format" }], "a photo left out counts as that");
  s.frames().clients.unhide("paper", "B", "device");
  for (const guid of ["A", "C", "D"]) s.frames().clients.hide("paper", guid, "device");
  assert.deepEqual(await told(), ["b", 0, 0, {}], "passed by, yet offered: there is no other");
});

test("OpenPaper broken photo: a photo's shape that could not be read is read again the next time, a broken one keeps the album's (PIXD-198)", async (t) => {
  const s = await stack(t, undefined, undefined, false);
  const op = s.frames().openpaper;
  const file = join(s.dir, "exif.png");
  await asymmetricPhoto(file, true); // portrait, encoded as landscape
  const whole = await readFile(file);
  Object.assign(s.photos[1], { file, width: 80, height: 60 });
  await s.patch({ match_orientation: true, orientation: 0, night: null });
  // Too many open files or a disk error leave size, date and inode as they are.
  const { fingerprint } = op;
  op.fingerprint = (guid) => (guid === "b" ? "the same file" : fingerprint.call(op, guid));
  op.aspects.clear();
  await rm(file);
  await mkdir(file);
  const offered = async () => (await s.frames().availablePhotos("paper")).map((photo) => photo.guid).join("");
  assert.equal(await offered(), "acd", "the album's word meanwhile");
  assert.equal(op.aspects.has("b"), false);
  await rmdir(file);
  await writeFile(file, whole);
  assert.equal(await offered(), "abcd");
  op.aspects.clear();
  await writeFile(file, "no picture");
  assert.equal(await offered(), "acd");
  assert.deepEqual(op.aspects.get("b"), { fingerprint: "the same file", aspect: 80 / 60 });
});

test("OpenPaper: renderer and calibration identity invalidate every cache key; source replacement at the same size also invalidates", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  const c = s.frames().clients.get("paper");
  const expected = createHash("sha256")
    .update(
      JSON.stringify([
        RENDERER_VERSION,
        CALIBRATION_HASH,
        "a",
        op.fingerprint("a"),
        op.options("paper", "a"),
      ]),
    )
    .digest("hex");
  assert.equal(op.key("paper", "a"), expected);
  const old = createHash("sha256")
    .update(JSON.stringify([1, "a", op.options("paper", "a")]))
    .digest("hex");
  assert.notEqual(expected, old);
  await s.device.wake();
  const key = op.key("paper", "a");
  const etag = s.device.etag;
  await s.patch({ dither: "atkinson", serpentine: false });
  assert.notEqual(op.key("paper", "a"), key);
  await s.device.wake();
  assert.notEqual(s.device.etag, etag);
  assert.equal(c.current?.guid, "a");
  const photo = s.photos[0];
  photo.file = join(s.dir, "replace.png");
  await writeFile(photo.file, "first");
  const first = op.key("paper", "a");
  await writeFile(photo.file, "other");
  assert.notEqual(op.key("paper", "a"), first);
  assert.equal((await s.patch({ dither: "unknown" })).status, 400);
  assert.equal((await s.patch({ serpentine: "on" })).status, 400);
});

test("OpenPaper: an album addition with numbering cannot force a second refresh on an acknowledged due timer", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null, number: "x/y" });
  await s.device.wake();
  await s.clock.advance(5 * 60_000);
  s.photos.push({ ...s.photos[3], guid: "e", taken: "2026-01-05", file: "e" });
  await s.device.wake();
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.device.sleep, 300);
});

test("OpenPaper: a held card with an album never shortens sleep after the photo interval expires", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  await s.device.wake();
  await s.clock.advance(30 * 60_000);
  await s.device.wake();
  assert.equal(s.device.sleep, 300);
  await s.clock.advance(86400_000);
  await s.device.wake();
  assert.equal(s.device.sleep, 300);
});

test("OpenPaper: a newly added frame previews its initial photo before the device connects, without delivering it", async (t) => {
  const s = await stack(t);
  const overview = (await s.call("GET", "/api/v2/frames")).body;
  assert.equal(overview.render.frames.paper.showing, null);
  assert.equal(overview.render.frames.paper.next.guid, "a");
  assert.equal(
    (await s.call("GET", "/api/v2/frames/clients/paper/preview.png?photo=a"))
      .status,
    200,
  );
  assert.equal(s.current(), null);
});

/** @param {Awaited<ReturnType<typeof stack>>} s */
function playback(s) {
  const c = s.frames().clients.get("paper");
  // load() restores absent optional fields with their null/false defaults.
  const playlist = {
    ...c.playlist,
    handedAt: c.playlist.handedAt ?? null,
    schedule: c.playlist.schedule ?? null,
    nextHanded: c.playlist.nextHanded ?? false,
    nextFrom: c.playlist.nextFrom ?? null,
    nextHandedAt: c.playlist.nextHandedAt ?? null,
    beforeChoice: c.playlist.beforeChoice ?? null,
    resume: c.playlist.resume ?? null,
  };
  return structuredClone({
    current: c.current,
    playlist,
    testCard: c.testCard,
    comparisonPhoto: c.comparisonPhoto,
  });
}

test("OpenPaper real firmware: ten due timer wakes draw ten successive photos, probes leave due schedule untouched", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  for (let n = 1; n <= 10; n++) {
    const before = playback(s);
    const tag = s.device.etag;
    await s.clock.advance(5 * 60_000);
    const arrivedAt = s.clock.now();
    const reply = await s.device.wake({
      between: async () => {
        assert.deepEqual(playback(s), before);
        assert.equal(s.device.requests.at(-1)?.response.get("etag"), tag);
      },
    });
    assert.equal(reply.status, 200);
    assert.equal(s.current()?.guid, ["a", "b", "c", "d"][n % 4]);
    assert.equal(s.current()?.since, arrivedAt);
    assert.equal(s.device.draws, n + 1);
    assert.equal(s.device.sleep, 300);
    const [probe, real] = s.device.requests.slice(-2);
    assert.equal(probe.headers["If-None-Match"], undefined);
    assert.equal(real.headers["If-None-Match"], tag);
  }
});

for (const restart of [false, true])
  test(`OpenPaper real firmware: button pair advances exactly once, same photo on both legs, restart between legs ${restart}`, async (t) => {
    const s = await stack(t);
    await s.patch({ night: null });
    await s.device.wake();
    const before = playback(s);
    await s.device.wake({
      wake: "button",
      between: async () => {
        assert.deepEqual(playback(s), before);
        if (restart) {
          await s.restart();
          assert.deepEqual(playback(s), before);
        }
      },
    });
    assert.equal(s.current()?.guid, "b");
    assert.equal(s.device.draws, 2);
    const [probe, real] = s.device.requests.slice(-2);
    assert.equal(probe.response.get("etag"), real.response.get("etag"));
    assert.equal(
      probe.response.get("last-modified"),
      real.response.get("last-modified"),
    );
    // After a picture finishes (~45 s), a force/double press can reach
    // the server immediately, without a 30 s press-time debounce.
    await s.clock.advance(45_000);
    await s.device.wake({ wake: "button", forced: true });
    assert.equal(s.current()?.guid, "c");
    assert.equal(s.device.draws, 3);
  });

test("OpenPaper real firmware: first ever fetch commits immediately despite changing RSSI and newly available orientation", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  const start = s.clock.now();
  await s.device.wake({
    between: async () => {
      assert.equal(s.current(), null);
    },
  });
  assert.equal(s.current()?.guid, "a");
  assert.equal(s.current()?.since, start);
  assert.equal((await s.disk()).clients.paper.current.etag, s.device.etag);
  const [probe, real] = s.device.requests;
  assert.notEqual(
    probe.headers["X-OpenPaper-WiFi-RSSI"],
    real.headers["X-OpenPaper-WiFi-RSSI"],
  );
  assert.equal(probe.headers["X-OpenPaper-Orientation"], undefined);
  assert.equal(real.headers["X-OpenPaper-Orientation"], "0");
  assert.equal(s.device.draws, 1);
  await s.clock.advance(5 * 60_000);
  await s.device.wake();
  assert.equal(s.current()?.guid, "b", "first photo gets exactly one interval");
});

for (const mode of [
  "double press",
  "button after error",
  "test-card after error",
  "comparison-card after error",
])
  test(`OpenPaper real firmware: ${mode} commits one step without a validator and never returns to the old photo/card`, async (t) => {
    const s = await stack(t);
    await s.patch({ interval_min: 5, night: null });
    await s.device.wake();
    if (mode.includes("card")) {
      await s.call(
        "POST",
        `/api/v2/frames/clients/paper/${mode.split(" ")[0]}`,
      );
      await s.device.wake();
    }
    await s.clock.advance(45_000);
    if (mode.includes("error")) s.device.error();
    const before = playback(s);
    const draws = s.device.draws;
    await s.device.wake({
      wake: "button",
      forced: mode === "double press",
      between: async () => {
        assert.deepEqual(playback(s), before, "probe consumes nothing");
        await s.restart();
      },
    });
    const [probe, real] = s.device.requests.slice(-2);
    assert.equal(probe.headers["If-None-Match"], undefined);
    assert.equal(real.headers["If-None-Match"], undefined);
    assert.notEqual(
      probe.headers["X-OpenPaper-WiFi-RSSI"],
      real.headers["X-OpenPaper-WiFi-RSSI"],
    );
    assert.equal(probe.response.get("etag"), real.response.get("etag"));
    assert.equal(s.current()?.guid, "b");
    assert.equal(s.device.draws, draws + 1);
    assert.equal(s.device.sleep, 300);
    const saved = (await s.disk()).clients.paper;
    assert.equal(saved.current.etag, s.device.etag);
    assert.equal(saved.testCard, false);
    assert.equal(saved.comparisonPhoto, null);
    await s.clock.advance(5 * 60_000);
    await s.device.wake();
    assert.equal(
      s.current()?.guid,
      "c",
      "next timer continues from the committed photo",
    );
    await s.clock.advance(45_000);
    await s.device.wake({ wake: "button", forced: true });
    assert.equal(
      s.current()?.guid,
      "d",
      "another double press still changes photo",
    );
  });

for (const mode of [
  "timer",
  "button",
  "double press",
  "button after error",
  "overdue recovery",
  "first fetch",
])
  test(`OpenPaper real firmware: ${mode} retries two incomplete real downloads within one wake, retaining its original validator and decision`, async (t) => {
    const s = await stack(t);
    await s.patch({ interval_min: 5, night: null });
    if (mode !== "first fetch") await s.device.wake();
    await s.clock.advance(5 * 60_000);
    if (mode.includes("error") || mode === "overdue recovery") s.device.error();
    const validator =
      mode === "double press" ? undefined : (s.device.etag ?? undefined);
    const draws = s.device.draws;
    const start = s.clock.now();
    const response = await s.device.wake({
      wake:
        mode.includes("button") || mode === "double press" ? "button" : "timer",
      forced: mode === "double press",
      failDownload: 2,
    });
    assert.equal(response.status, 200);
    const [probe, ...attempts] = s.device.requests.slice(-4);
    assert.equal(probe.headers["If-None-Match"], undefined);
    assert.equal(attempts.length, 3);
    assert.deepEqual(
      attempts.map((r) => r.headers["If-None-Match"]),
      [validator, validator, validator],
    );
    assert.equal(new Set(attempts.map((r) => r.response.get("etag"))).size, 1);
    assert.equal(
      s.current()?.guid,
      mode === "first fetch" || mode === "overdue recovery" ? "a" : "b",
    );
    assert.equal(s.current()?.since, start);
    assert.equal(
      s.clock.now() - start,
      2 * 7500 + 4000 + BODY_TRANSFER_MS,
      "two late body failures, 1/3 s retry gaps and a complete 9 s body",
    );
    assert.equal(s.device.sleep, 281);
    assert.equal(s.device.draws, draws + 1);
    assert.equal(s.current()?.etag, s.device.etag);
  });

for (const timing of [
  { label: "7.5 s body failure", failAtMs: 7500, stallMs: 0 },
  {
    label: "8 s body failure with a 15 s stall",
    failAtMs: 8000,
    stallMs: 15000,
  },
  // Weak Wi-Fi (PIXD-180). The stall counts from the last byte, so the retry
  // comes 31 s, then 33 s after the request it repeats.
  {
    label: "16 s body that stalls at 15 s",
    failAtMs: 15000,
    stallMs: 15000,
    bodyMs: 16000,
  },
])
  for (const mode of [
    "double press",
    "single press",
    "button after error",
    "test-card exit",
    "comparison-card exit",
    "test-card after error",
    "comparison-card after error",
  ])
    test(`OpenPaper late retry: ${mode}, ${timing.label}, restart between attempts`, async (t) => {
      const s = await stack(t);
      await s.patch({ interval_min: 5, night: null });
      await s.device.wake();
      if (mode.includes("card")) {
        await s.call(
          "POST",
          `/api/v2/frames/clients/paper/${mode.split(" ")[0]}`,
        );
        await s.device.wake();
      }
      await s.clock.advance(46_000);
      if (mode.includes("error")) s.device.error();
      const before = playback(s);
      const draws = s.device.draws;
      const validator =
        mode === "double press" ? undefined : (s.device.etag ?? undefined);
      const start = s.clock.now();
      // Reconstruct the persisted session between every attempt, including
      // when the second retry is later than the window after the first real request.
      s.device.delay = async (ms) => {
        await s.clock.advance(ms);
        await s.restart();
      };
      const reply = await s.device.wake({
        wake: "button",
        forced: mode === "double press",
        failDownload: 2,
        failAtMs: timing.failAtMs,
        stallMs: timing.stallMs,
        bodyMs: timing.bodyMs,
        between: async () => {
          assert.deepEqual(playback(s), before, "probe preserves playback");
          await s.clock.advance(1000);
        },
      });
      const [probe, ...attempts] = s.device.requests.slice(-4);
      assert.equal(reply.status, 200);
      assert.equal(attempts.length, 3);
      assert.deepEqual(
        attempts.map((r) => r.status),
        [200, 200, 200],
      );
      assert.deepEqual(
        attempts.map((r) => r.headers["If-None-Match"]),
        [validator, validator, validator],
      );
      assert.equal(
        new Set(attempts.map((r) => r.response.get("etag"))).size,
        1,
      );
      assert.equal(probe.response.get("etag"), reply.headers.get("etag"));
      assert.equal(s.current()?.guid, "b", "only one button step");
      assert.equal(s.current()?.since, start + 1000, "first real arrival wins");
      assert.equal(
        s.current()?.etag,
        s.device.etag,
        "draw matches saved pointer",
      );
      assert.equal(s.device.draws, draws + 1);
      assert.equal(s.frames().clients.get("paper").testCard, false);
      assert.equal(s.frames().clients.get("paper").comparisonPhoto, null);
      const retryAt =
        start + 1000 + 2 * (timing.failAtMs + timing.stallMs) + 4000;
      assert.ok(retryAt - start > WAKE_WINDOW_MS);
      if (timing.stallMs) assert.ok(retryAt - start > REAL_RETRY_WINDOW_MS);
      assert.equal(s.clock.now(), retryAt + (timing.bodyMs ?? BODY_TRANSFER_MS));
      assert.deepEqual((await s.disk()).clients.paper.wake.real, {
        at: retryAt,
        validator: validator ?? null,
        body: true,
      });
      // A new wake following download + conversion + drawing must step.
      await s.clock.advance(37_000);
      await s.device.wake({ wake: "button", forced: true });
      assert.equal(s.current()?.guid, "c");
      assert.equal(s.device.draws, draws + 2);
      const settled = structuredClone(s.current());
      assert.equal((await s.device.wake()).status, 304);
      assert.deepEqual(s.current(), settled, "next timer never goes back to B");
    });

for (const gap of [REAL_RETRY_WINDOW_MS, REAL_RETRY_WINDOW_MS + 1])
  test(`OpenPaper late retry: validator-less real window boundary ${gap} ms`, async (t) => {
    const s = await stack(t);
    await s.patch({ night: null });
    await s.device.wake();
    await s.clock.advance(46_000);
    await s.device.probe({ wake: "button" });
    const at = s.clock.now();
    const failed = await s.device.real({
      wake: "button",
      forced: true,
      failDownload: true,
      failAtMs: 8000,
    });
    assert.equal(failed.retryable, true);
    assert.ok(failed.body.length < 960118, "the incomplete body is truncated");
    await s.clock.advance(gap - 8000);
    await s.restart();
    assert.equal(s.clock.now() - at, gap);
    await s.device.wake({ wake: "button", forced: true });
    assert.equal(s.current()?.guid, gap === REAL_RETRY_WINDOW_MS ? "b" : "c");
    assert.equal(s.current()?.etag, s.device.etag);
  });

test("OpenPaper late retry: the longer window swallows no new wake: double presses with the fastest body, and test mode's 60 s polls without a validator (PIXD-180)", async (t) => {
  const s = await stack(t);
  await s.patch({ night: null });
  await s.device.wake();
  await s.clock.advance(46_000);
  // A forced download names no validator, so only the time separates two of them:
  // 1 s of body, 10 s of conversion, 27 s of drawing, 2 s to wake and connect.
  const press = { wake: "button", forced: true, bodyMs: 1000 };
  for (const guid of ["b", "c", "d"]) {
    assert.equal((await s.device.wake(press)).status, 200);
    assert.equal(s.current()?.guid, guid);
    await s.clock.advance(39_000);
  }
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  for (let poll = 0; poll < 3; poll++) {
    // The clock of a sleeping frame may run 5 % fast.
    await s.clock.advance(57_000);
    s.device.error();
    const at = s.clock.now();
    await s.device.wake();
    assert.equal(s.frames().clients.get("paper").wake?.at, at, "each poll is a wake of its own");
    assert.equal(s.current()?.guid, "d", "and none advances");
  }
});

test("OpenPaper late retry: the longer window is for answers with a body: a press 35 s after a 304 steps, the same press 25 s after it does not (PIXD-180)", async (t) => {
  for (const [seconds, guid] of /** @type {const} */ ([[25, "a"], [30, "a"], [31, "b"], [35, "b"]])) {
    const s = await stack(t);
    await s.patch({ night: null });
    await s.device.wake();
    await s.clock.advance(46_000);
    await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "a" });
    assert.equal((await s.device.wake({ wake: "button" })).status, 304, "the choice is on the panel already");
    assert.equal((await s.disk()).clients.paper.wake.real.body, undefined);
    await s.clock.advance(seconds * 1000);
    await s.restart();
    // Its probe got lost: only the time tells it from a retry.
    await s.device.real({ wake: "button" });
    assert.deepEqual([seconds, s.current()?.guid, s.device.draws], [seconds, guid, guid === "a" ? 1 : 2]);
  }
  assert.equal(BODYLESS_RETRY_WINDOW_MS, 30_000);
});

test("OpenPaper late retry: a pending record without the note about its body keeps the 30 s it had (PIXD-180)", async (t) => {
  for (const [seconds, guid] of /** @type {const} */ ([[30, "b"], [31, "c"]])) {
    const s = await stack(t);
    await s.patch({ night: null });
    await s.device.wake();
    await s.clock.advance(46_000);
    await s.device.probe({ wake: "button" });
    await s.device.real({ wake: "button", failDownload: true, failAtMs: 8000 });
    const { real } = s.frames().clients.get("paper").wake ?? {};
    assert.equal(real?.body, true);
    delete real?.body;
    await s.frames().clients.save();
    await s.restart();
    assert.equal(s.frames().clients.get("paper").wake?.real?.body, undefined);
    await s.clock.advance(seconds * 1000 - 8000);
    await s.device.real({ wake: "button" });
    assert.equal(s.current()?.guid, guid);
  }
});

test("OpenPaper late retry: the night check allows for the slow body too, and moves no other alarm (PIXD-180)", async (t) => {
  const s = await stack(t, "2026-12-10T21:00:00Z", undefined, false);
  await s.device.wake();
  const op = s.frames().openpaper;
  const busy = Object.assign(new Error("worker busy"), { code: "POOL_UNAVAILABLE" });
  s.render.renderSpectra = async () => { throw busy; };
  const night = Date.parse("2026-12-10T22:00:00Z"); // 23:00 in Vienna
  const morning = Date.parse("2026-12-11T06:00:00Z");
  // The last sleep before 23:00 that each kind of answer may still be given, in seconds before it.
  const latest = (/** @type {number} */ transfer) => {
    const left = (night - s.clock.now()) / 1000;
    let seconds = Math.ceil(left) - 1;
    while (op.deviceSleep("paper", seconds, transfer) !== seconds) seconds--;
    return left - seconds;
  };
  const kinds = [0, BODY_TRANSFER_MS, TRANSFER_DRAW_MS];
  assert.deepEqual(kinds.map(latest).map(Math.round), [9, 21, 58], "304 as before, 3 s more with a body: 8 s for a slow one, 3 s instead of 8 s for its save");
  await s.clock.advance(Date.parse("2026-12-10T21:58:42Z") - s.clock.now());
  const at = s.clock.now();
  // The press repeats the picture with a 60 s retry. 2 s for the save and a 16 s body make that alarm 23:00:00.
  const repeat = await s.device.wake({ wake: "button", bodyMs: 16_000 });
  assert.deepEqual([repeat.status, s.device.draws], [200, 1]);
  assert.equal(at + 2000 + 16_000 + 60_000, night);
  assert.equal(at + s.device.sleep * 1000, morning);
});

for (const mismatch of ["validator added", "validator removed", "signature"])
  test(`OpenPaper late retry: ${mismatch} cannot reuse the extended window`, async (t) => {
    const s = await stack(t);
    await s.patch({ night: null });
    await s.device.wake();
    await s.clock.advance(46_000);
    await s.device.probe({ wake: "button" });
    await s.device.real({
      wake: "button",
      forced: mismatch !== "validator removed",
      failDownload: true,
      failAtMs: 8000,
    });
    await s.clock.advance(3000);
    await s.restart();
    if (mismatch === "validator added") await s.device.real({ wake: "button" });
    else
      await s.device.wake({
        wake: "button",
        forced: true,
        ...(mismatch === "signature"
          ? { headers: { "X-OpenPaper-Battery-Millivolts": "4799" } }
          : {}),
      });
    assert.equal(
      s.current()?.guid,
      "c",
      "a different request starts a new decision",
    );
    assert.equal(s.current()?.etag, s.device.etag);
  });

for (const status of [404, 500, 503])
  test(`OpenPaper fake firmware: HTTP ${status} ends a wake without retrying`, async (t) => {
    const s = await stack(t);
    await s.device.wake();
    const before = playback(s);
    const draws = s.device.draws;
    const op = s.frames().openpaper;
    const current = op.current.bind(op);
    op.current = () =>
      Promise.reject(
        new HttpError(status, "synthetic", "Synthetic HTTP failure"),
      );
    const start = s.clock.now();
    const count = s.device.requests.length;
    const reply = await s.device.wake({ wake: "button", failDownload: true });
    assert.equal(reply.status, status);
    assert.equal(reply.failed, true);
    assert.equal(reply.retryable, false);
    assert.deepEqual(
      s.device.requests.slice(count).map((r) => r.status),
      [status, status],
    );
    assert.equal(
      s.clock.now(),
      start,
      "no retry gap or BMP transfer for an HTTP error",
    );
    assert.deepEqual(playback(s), before);
    assert.equal(s.device.draws, draws);
    assert.equal(s.device.validator, "");
    assert.equal(s.device.bmp, null);
    op.current = current;
  });

test("OpenPaper fake firmware: a truncated HTTP error body cannot turn its status into a transport retry", async (t) => {
  requireNetGuard();
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(503, { "Content-Length": "100", Connection: "close" });
    res.end("incomplete");
  });
  t.after(
    () => new Promise((resolve) => server.close(() => resolve(undefined))),
  );
  await new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(undefined)),
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const device = new FakeOpenPaper(
    `http://127.0.0.1:${address.port}/current.bmp`,
    "paper",
    "synthetic-password",
    async () => assert.fail("HTTP errors must not schedule a retry"),
  );
  const reply = await device.wake();
  assert.equal(reply.status, 503);
  assert.equal(reply.failed, true);
  assert.equal(requests, 2, "one probe and one real GET");
});

test("OpenPaper real firmware: probe HTTP error is ignored, the real GET keeps its validator and advances a due timer", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.clock.advance(5 * 60_000);
  const validator = s.device.validator;
  const op = s.frames().openpaper;
  const current = op.current.bind(op);
  let probe = true;
  op.current = (...args) => {
    if (probe) {
      probe = false;
      return Promise.reject(new Error("synthetic probe-only failure"));
    }
    return current(...args);
  };
  await s.device.wake({
    between: async () => {
      assert.equal(s.device.validator, validator);
    },
  });
  assert.deepEqual(
    s.device.requests.slice(-2).map((r) => r.status),
    [500, 200],
  );
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.device.draws, 2);
  assert.equal(s.device.sleep, 300);
});

test("OpenPaper real firmware: pairing uses arrival before the lock even when a queued real GET runs after the window", async (t) => {
  const s = await stack(t);
  // This test moves the shared clock around two concurrent requests itself.
  s.device.transferDelay = async () => {};
  await s.device.wake();
  await s.clock.advance(45_000);
  const probe = await s.device.probe({ wake: "button" });
  const before = playback(s);
  await s.clock.advance(9000);
  const op = s.frames().openpaper;
  const deliver = op.deliver.bind(op);
  let entered = false;
  /** @type {(() => void)|undefined} */ let release;
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  op.deliver = async (...args) => {
    entered = true;
    await gate;
    return deliver(...args);
  };
  const first = s.device.real({ wake: "button", forced: true });
  await waitFor(() => entered);
  const held = op.locks.get("paper");
  await s.clock.advance(500);
  const queued = s.device.real({ wake: "button", forced: true });
  await waitFor(() => op.locks.get("paper") !== held);
  await s.clock.advance(1500);
  assert.deepEqual(playback(s), before);
  release?.();
  const responses = await Promise.all([first, queued]);
  assert.deepEqual(
    responses.map((r) => r.headers.get("etag")),
    [probe.headers.get("etag"), probe.headers.get("etag")],
  );
  assert.equal(s.current()?.guid, "b");
  assert.equal(
    (await s.disk()).clients.paper.current.etag,
    probe.headers.get("etag"),
  );
});

test("OpenPaper real firmware: lost validator after errors redraws the offered photo, resets overdue interval only on real GET", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.clock.advance(5 * 60_000);
  await s.device.wake({ failDownload: true });
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.device.validator, "");
  assert.equal(s.device.bmp, null);
  for (const minutes of [5, 15, 60]) {
    await s.clock.advance(minutes * 60_000);
    const before = playback(s);
    const draws = s.device.draws;
    const arrivedAt = s.clock.now();
    const reply = await s.device.wake({
      between: async () => {
        assert.deepEqual(playback(s), before);
        await s.restart();
        assert.deepEqual(playback(s), before);
      },
    });
    assert.equal(reply.status, 200);
    assert.equal(s.current()?.guid, "b");
    assert.equal(s.current()?.since, arrivedAt);
    assert.equal(s.device.sleep, 300);
    assert.equal(s.device.draws, draws + 1);
    assert.ok(s.device.bmp);
    const [probe, real] = s.device.requests.slice(-2);
    assert.equal(probe.headers["If-None-Match"], undefined);
    assert.equal(real.headers["If-None-Match"], undefined);
    assert.equal(probe.response.get("etag"), real.response.get("etag"));
    assert.equal(
      probe.response.get("last-modified"),
      real.response.get("last-modified"),
    );
    s.device.error(); // Wi-Fi loss clears the validator too.
  }
});

test("OpenPaper real firmware: probe only preserves initial, chosen, due and card state, including restart and expiration", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  for (const mode of [
    "initial",
    "due",
    "choice",
    "test-card",
    "comparison-card",
  ]) {
    if (mode === "due") await s.clock.advance(5 * 60_000);
    // Each mode is a wake of its own, at least the shortest sleep after the
    // one before. Inside 10 s an unconditional GET is a leg of that wake.
    else if (mode !== "initial") await s.clock.advance(60_000);
    if (mode === "choice")
      await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "d" });
    if (mode.endsWith("card"))
      await s.call("POST", `/api/v2/frames/clients/paper/${mode}`);
    const before = playback(s);
    const wake = mode.endsWith("card") ? "button" : "timer";
    const probe = await s.device.probe({ wake });
    assert.equal(probe.status, 200);
    assert.deepEqual(playback(s), before, mode);
    await s.restart();
    assert.deepEqual(playback(s), before, mode);
    // The restarted real leg commits the exact same candidate (or a due
    // timer's successor, proven by the stored ETag).
    if (mode !== "due") {
      const real = await s.device.real({ wake });
      assert.equal(probe.headers.get("etag"), real.headers.get("etag"), mode);
      assert.equal(
        probe.headers.get("last-modified"),
        real.headers.get("last-modified"),
        mode,
      );
    } else {
      await s.clock.advance(WAKE_WINDOW_MS + 1);
      assert.deepEqual(playback(s), before);
      await s.device.wake();
      assert.equal(
        s.current()?.guid,
        "b",
        "expired probe did not consume the due step",
      );
    }
  }
  const before = playback(s);
  await s.device.probe({ wake: "button" });
  await s.clock.advance(5 * 60_000);
  await s.restart();
  assert.deepEqual(playback(s), before);
  await s.device.wake({ wake: "button" });
  assert.equal(
    s.current()?.guid,
    "c",
    "a lone button probe did not skip its candidate",
  );
  assert.ok(
    !s.logs.some((line) =>
      /ECONNRESET|unhandled|request failed after/.test(line),
    ),
  );
});

test("OpenPaper real firmware: Last-Modified is valid on every 200/304/HEAD, stable per ETag and unique across same-second changes/restarts/cards", async (t) => {
  const s = await stack(t);
  /** @type {Map<string, string>} */ const dates = new Map();
  /** @param {{headers: Headers}} reply */
  const check = (reply) => {
    const tag = reply.headers.get("etag");
    const date = reply.headers.get("last-modified");
    assert.ok(tag && date);
    assert.equal(new Date(date).toUTCString(), date);
    assert.ok(Date.parse(date) <= s.clock.now());
    if (dates.has(tag)) assert.equal(date, dates.get(tag));
    else {
      assert.ok(![...dates.values()].includes(date));
      dates.set(tag, date);
    }
  };
  check(await s.device.wake());
  assert.equal(s.device.validator, `etag:${s.device.etag}`);
  check(await s.device.wake());
  for (const contrast of [0.7, 0.8, 0.9]) {
    await s.patch({ contrast });
    check(await s.device.wake());
  }
  check(await s.device.wake({ method: "HEAD" }));
  await s.restart();
  check(await s.device.wake());
  for (const card of ["test-card", "comparison-card"]) {
    await s.call("POST", `/api/v2/frames/clients/paper/${card}`);
    check(await s.device.wake());
    check(await s.device.wake());
  }
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "a" });
  check(await s.device.wake()); // Same ETag as a previous photo visit.
  for (const req of s.device.requests)
    if (req.status === 200 || req.status === 304)
      check({ headers: req.response });
  assert.ok(dates.size >= 6);
});

test("OpenPaper fake firmware: missing Last-Modified means empty equals empty, errors clear etag: memory, recovery draws", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  const original = op.current.bind(op);
  op.current = async (...args) => ({
    ...(await original(...args)),
    modified: "",
  });
  await s.device.wake();
  assert.equal(
    s.device.draws,
    0,
    "firmware skips a 200 with empty Last-Modified and empty stored string",
  );
  assert.equal(s.device.validator, "");
  op.current = original;
  await s.device.wake();
  assert.equal(s.device.draws, 1);
  const stored = s.device.validator;
  await s.patch({ saturation: 1.3, dither: "sierra-2" });
  op.current = async (...args) => ({
    ...(await original(...args)),
    modified: stored,
  });
  await s.device.wake();
  assert.equal(
    s.device.draws,
    1,
    "Last-Modified equal to stored string also suppresses drawing a new ETag",
  );
  assert.equal(s.device.validator, stored);
  op.current = original;
  const password = s.device.password;
  s.device.password = "synthetic-invalid";
  assert.equal((await s.device.wake()).status, 401);
  assert.equal(s.device.validator, "");
  s.device.password = password;
  await s.device.wake();
  assert.equal(s.device.draws, 2);
  assert.equal(s.current()?.guid, "a");
});

test("OpenPaper real firmware: failed real-leg persistence or unavailable album preserves a held card and pending choice", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  await s.device.wake();
  const before = playback(s);
  const clients = s.frames().clients;
  const save = clients.save.bind(clients);
  clients.save = () =>
    clients.get("paper").testCard === false
      ? Promise.reject(new Error("synthetic final pointer write failure"))
      : save();
  assert.equal((await s.device.wake({ wake: "button" })).status, 500);
  assert.deepEqual(
    playback(s),
    before,
    "failed commit restores card and pointer",
  );
  clients.save = save;
  await s.album.setSource(null);
  const waiting = await s.device.wake({ wake: "button" });
  assert.equal(waiting.status, 200);
  readOpenPaperBmp(waiting.body);
  assert.equal(clients.get("paper").retryButton, true);
  assert.deepEqual(
    playback(s),
    before,
    "unavailable album cannot exit the card",
  );
  await s.album.setSource("synthetic");
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "b");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "d" });
  const chosen = playback(s);
  const failing = clients.save;
  clients.save = () =>
    clients.get("paper").current?.guid === "d"
      ? Promise.reject(new Error("synthetic choice write failure"))
      : save();
  assert.equal((await s.device.wake()).status, 500);
  assert.deepEqual(playback(s), chosen);
  clients.save = failing;
  await s.device.wake();
  assert.equal(s.current()?.guid, "d");
});

for (const wake of ["timer", "button"])
  test(`OpenPaper real firmware: orphan ${wake} probe followed by another pair inside the window never skips`, async (t) => {
    const s = await stack(t);
    await s.patch({ interval_min: 5, night: null });
    await s.device.wake();
    await s.clock.advance(5 * 60_000);
    const before = playback(s);
    await s.device.probe({ wake });
    assert.deepEqual(playback(s), before);
    await s.restart();
    await s.device.wake({ wake });
    assert.equal(s.current()?.guid, "b");
    assert.equal(s.device.draws, 2);
    assert.equal(s.device.sleep, 300);
    // More unconditional/replayed legs from that same wake still offer B.
    const since = s.current()?.since;
    await s.clock.advance(1000);
    const repeat = await s.device.probe({ wake });
    assert.equal(repeat.headers.get("etag"), s.device.etag);
    assert.equal(s.current()?.guid, "b");
    assert.equal(s.current()?.since, since);
    await s.restart();
    if (wake === "timer") {
      assert.equal((await s.device.real({ wake })).status, 304);
      assert.equal(s.current()?.guid, "b");
    } else {
      // Replaying the pre-wake validator must not take another step.
      const old = before.current?.etag;
      const reply = await s.call("GET", s.credentials.path, undefined, {
        ...s.device.headers({ wake }),
        "If-None-Match": old ?? "",
      });
      assert.equal(reply.headers.get("etag"), s.device.etag);
      assert.equal(s.current()?.guid, "b");
    }
  });

/** Synthetic asymmetric quadrant; no personal photos or runtime network.
 * @param {string} file @param {boolean} [exif]
 */
async function asymmetricPhoto(file, exif = false) {
  const width = 80, height = 60;
  const rgb = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height / 2; y++)
    for (let x = 0; x < width / 2; x++) rgb.fill(0, (y * width + x) * 3, (y * width + x) * 3 + 3);
  let pipeline = sharp(rgb, { raw: { width, height, channels: 3 } });
  if (exif) pipeline = pipeline.withMetadata({ orientation: 6 });
  await pipeline.png().toFile(file);
}

/** @param {Awaited<ReturnType<typeof stack>>} s @param {import('node:test').TestContext} t */
async function useRealRenderer(s, t) {
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  s.render.renderSpectra = (file, options) => pool.renderSpectra(file, options);
  s.render.renderSpectraCard = (options = {}) => pool.renderSpectraCard(options);
  s.photos.splice(1);
  const file = join(s.dir, "asymmetric.png");
  await asymmetricPhoto(file);
  Object.assign(s.photos[0], { file, width: 80, height: 60 });
  await s.patch({ date: "off", night: null, orientation: "auto" });
}

/** @param {Buffer} bmp */
function corners(bmp) {
  const pixels = readOpenPaperBmp(bmp);
  return [[300, 400], [900, 400], [300, 1200], [900, 1200]].map(([x, y]) => pixels[y * 1200 + x]);
}

test("OpenPaper orientation: real server/BMP geometry for four sensor directions, missing/invalid readings, overrides and ETags", async (t) => {
  const s = await stack(t);
  await useRealRenderer(s, t);
  const get = (/** @type {string|undefined} */ orientation) => {
    /** @type {Record<string, string>} */
    const headers = s.device.headers({ wake: "motion" });
    delete headers["X-OpenPaper-Orientation"];
    if (orientation !== undefined) headers["X-OpenPaper-Orientation"] = orientation;
    return s.call("GET", s.credentials.path, undefined, headers);
  };
  // No valid reading ever means portrait, including initial malformed readings.
  for (const invalid of [undefined, "-1", "bad"])
    assert.deepEqual(corners((await get(invalid)).body), [0, 6, 6, 6]);
  const tags = new Set();
  const expected = [[6, 6, 0, 6], [0, 6, 6, 6], [6, 6, 0, 6], [0, 6, 6, 6]];
  for (let sensor = 0; sensor < 4; sensor++) {
    const reply = await get(String(sensor));
    assert.equal(reply.status, 200);
    assert.deepEqual(corners(reply.body), expected[sensor], `sensor ${sensor}`);
    tags.add(reply.headers.get("etag"));
  }
  assert.equal(tags.size, 2, "only the two physical photo orientations affect identity");
  const held = await get("3");
  for (const invalid of [undefined, "-1", "4", "bad", "2.5", ""]) {
    const reply = await get(invalid);
    assert.deepEqual(reply.body, held.body);
    assert.equal(reply.headers.get("etag"), held.headers.get("etag"));
  }
  // Explicit settings keep the deployed buffer turn, without compensation.
  for (const [orientation, expectedCorners] of [
    [0, [0, 6, 6, 6]], [180, [6, 6, 6, 0]],
    [90, [6, 6, 0, 6]], [270, [6, 0, 6, 6]],
  ]) {
    await s.patch({ orientation });
    assert.deepEqual(corners((await get("2")).body), expectedCorners, `override ${orientation}`);
  }
  await s.restart();
  assert.equal(s.frames().clients.get("paper").state?.orientation, 2);
});

/** fd76be6 passed these defaults and the numeric setting straight through to
 * renderSpectra. Independent of openPaperOrientation/options and headers.
 * @param {Awaited<ReturnType<typeof stack>>} s @param {number} orientation
 */
function legacyPhoto(s, orientation) {
  return s.render.renderSpectra(s.photos[0].file, {
    orientation, fit: "fill", date: "month", number: "",
    saturation: 1, contrast: 1, dither: "jarvis-judice-ninke",
    serpentine: true, caption_inset: 36, taken: s.photos[0].taken, focus: null,
  });
}

/** @param {Awaited<ReturnType<typeof stack>>} s @param {string|undefined} sensor */
function sensorPicture(s, sensor) {
  /** @type {Record<string, string>} */
  const headers = s.device.headers({ wake: "motion" });
  delete headers["X-OpenPaper-Orientation"];
  if (sensor !== undefined) headers["X-OpenPaper-Orientation"] = sensor;
  return s.call("GET", s.credentials.path, undefined, headers);
}

for (const orientation of [0, 90, 180, 270])
test(`OpenPaper legacy regression: explicit ${orientation} BMP retains fd76be6 semantics across headers and restart`, async (t) => {
  const s = await stack(t);
  await useRealRenderer(s, t);
  // fd76be6 drew the Classic caption; a frame that names it gets that picture (PIXD-194).
  await s.patch({ date: "month", caption_font: "classic", orientation });
  const legacy = await legacyPhoto(s, orientation);
  let tag;
  for (const sensor of [undefined, "0", "1", "2", "3", "-1", "bad"]) {
    const reply = await sensorPicture(s, sensor);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, legacy, `explicit ${orientation}, header ${sensor}`);
    tag ??= reply.headers.get("etag");
    assert.equal(reply.headers.get("etag"), tag, "headers cannot alter explicit picture identity");
  }
  await s.restart();
  assert.equal(s.frames().clients.get("paper").settings.orientation, orientation, "saved numeric value survives schema conformance/restart");
  assert.deepEqual((await sensorPicture(s, "2")).body, legacy);
});

test("OpenPaper legacy regression: Auto 0/2 equals fd76be6 explicit 90 and 1/3 equals explicit 0", async (t) => {
  const s = await stack(t);
  await useRealRenderer(s, t);
  await s.patch({ date: "month", caption_font: "classic" });
  /** @type {Map<number, Buffer>} */
  const legacy = new Map();
  for (const orientation of [0, 90]) legacy.set(orientation, await legacyPhoto(s, orientation));
  assert.notDeepEqual(legacy.get(0), legacy.get(90), "asymmetric source distinguishes portrait and landscape");
  for (const [sensor, orientation] of [[2, 90], [0, 90], [1, 0], [3, 0]]) {
    assert.deepEqual((await sensorPicture(s, String(sensor))).body, legacy.get(orientation), `Auto ${sensor} equals fd76be6 explicit ${orientation}, including caption`);
    const frame = (await s.call("GET", "/api/v2/frames")).body.clients[0];
    assert.equal(frame.effectiveOrientation.buffer, orientation);
    assert.equal(frame.effectiveOrientation.label, `${orientation === 90 ? "Landscape" : "Portrait"} (auto, sensor ${sensor})`);
  }
  await sensorPicture(s, "2");
  await s.restart();
  for (const invalid of [undefined, "-1", "bad"])
    assert.deepEqual((await sensorPicture(s, invalid)).body, legacy.get(90), "latest valid landscape persists across restart and invalid readings");
  assert.equal((await s.call("POST", "/api/v2/frames/openpaper", { name: "new-paper" })).status, 201);
  assert.equal(s.frames().clients.get("new-paper").settings.orientation, "auto", "new frames default to Auto");
});

test("OpenPaper direction card: Auto arrow uses measured legacy buffer mapping for every sensor", async (t) => {
  const s = await stack(t);
  await useRealRenderer(s, t);
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  for (const sensor of [0, 1, 2, 3]) {
    const reply = await s.device.real({ wake: "motion", forced: true, headers: { "X-OpenPaper-Orientation": String(sensor) } });
    assert.equal(reply.status, 200);
    const pixels = readOpenPaperBmp(reply.body);
    const landscape = sensor === 0 || sensor === 2;
    const w = landscape ? 1600 : 1200, h = landscape ? 1200 : 1600;
    // Independent inverse of the legacy 90/0 buffer placement. Firmware and
    // mounting supply the remaining turn, as anchored by the measured panel.
    const at = (/** @type {number} */ x, /** @type {number} */ y) =>
      pixels[landscape ? (w - 1 - x) * 1200 + y : y * 1200 + x];
    const cx = w / 2, top = h / 2 - 130;
    assert.equal(at(cx, top + 8), 0, `sensor ${sensor}: arrow tip`);
    assert.equal(at(cx + 30, top + 8), 6, "outside arrow head");
    assert.equal(at(cx + 30, top + 40), 0, "arrow head widens downwards");
    assert.equal(at(cx, top + 100), 0, "stem below head");
    assert.equal(at(cx + 30, top + 100), 6, "outside stem");
    let ink = 0;
    for (let y = top + 184; y < top + 248; y++)
      for (let x = cx - 320; x < cx + 320; x++)
        if (at(x, y) === 0) ink++;
    assert.ok(ink > 200, "full effective orientation label has visible ink");
  }
});

test("OpenPaper fit: real server fill crop versus white-border whole photo; EXIF upright in both modes", async (t) => {
  const s = await stack(t);
  await useRealRenderer(s, t);
  await s.patch({ orientation: 0 });
  const get = () => s.device.real({ wake: "motion", headers: { "X-OpenPaper-Orientation": "1" } });
  // A black landscape photo leaves white top/bottom bars in portrait Fit.
  const file = s.photos[0].file;
  await sharp({ create: { width: 80, height: 40, channels: 3, background: "black" } }).png().toFile(file);
  await s.patch({ fit: "fit" });
  const fit = readOpenPaperBmp((await get()).body);
  assert.equal(fit[100 * 1200 + 600], 6);
  assert.equal(fit[800 * 1200 + 600], 0);
  assert.equal(fit[1500 * 1200 + 600], 6);
  await s.patch({ fit: "fill" });
  const fill = readOpenPaperBmp((await get()).body);
  assert.equal(fill[100 * 1200 + 600], 0);
  assert.equal(fill[1500 * 1200 + 600], 0);
  const tagged = join(s.dir, "exif.png");
  await asymmetricPhoto(tagged, true);
  for (const mode of ["fit", "fill"]) {
    await s.patch({ fit: mode });
    s.photos[0].file = tagged;
    const exif = await get();
    assert.equal(exif.status, 200);
    assert.deepEqual(corners(exif.body), [6, 0, 6, 6], `${mode} honours EXIF: black top-left turns to top-right`);
  }
});

for (const order of ["date", "random"])
test(`OpenPaper fresh album records: choose, next/previous and matching in ${order} order`, async (t) => {
  const s = await stack(t);
  assert.notStrictEqual(s.album.photos()[0], s.album.photos()[0]);
  for (const [i, p] of s.photos.entries()) Object.assign(p, {
    width: [200, 100, 100, 200][i], height: [100, 200, 100, 100][i],
  });
  await s.patch({ order, night: null });
  const choose = (/** @type {{photo?: string, step?: number}} */ body) => s.call("POST", "/api/v2/frames/clients/paper/next", body);
  assert.equal((await choose({ photo: "b" })).status, 200, "default matching-off choice accepts a fresh record");
  await s.patch({ match_orientation: true, orientation: 90 });
  const listed = (await s.call("GET", "/api/v2/frames/clients/paper/photos")).body.photos;
  assert.deepEqual(listed.map((/** @type {{guid: string}} */ p) => p.guid), ["a", "c", "d"]);
  const portrait = (await s.call("GET", "/api/v2/frames/clients/paper/photos?shape=portrait")).body.photos;
  assert.deepEqual(portrait.map((/** @type {{guid: string}} */ p) => p.guid), ["b", "c"]);
  assert.equal(s.frames().clients.get("paper").settings.orientation, 90);
  for (const photo of listed) {
    const result = await choose({ photo: photo.guid.toUpperCase() });
    assert.equal(result.status, 200, `visible match ${photo.guid} is selectable by normalized guid`);
    assert.equal(result.body.next.guid, photo.guid);
  }
  assert.equal((await choose({ photo: "b" })).status, 409, "wrong shape is still excluded");
  assert.equal((await choose({ photo: "missing" })).status, 404);
  s.frames().clients.hide("paper", "C", "device");
  assert.equal((await choose({ photo: "c" })).status, 409, "hidden square is still excluded");
  assert.equal((await choose({ photo: "d" })).body.next.guid, "d");
  assert.equal((await choose({ step: 1 })).body.next.guid, "a", "next wraps past wrong shape and hidden photos");
  assert.equal((await choose({ step: -1 })).body.next.guid, "d", "previous skips wrong shape and hidden photos");
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "d", "chosen fresh record reaches the frame");
});

test("OpenPaper matching: chooser, date/random playback, steps, EXIF axes, near-square, empty fallback and restart", async (t) => {
  const s = await stack(t);
  const shapes = [[160, 90], [90, 160], [100, 100], [90, 100]];
  for (const [i, p] of s.photos.entries()) Object.assign(p, { width: shapes[i][0], height: shapes[i][1] });
  // Encoded landscape dimensions, but EXIF makes this photo portrait.
  const file = join(s.dir, "exif.png");
  await asymmetricPhoto(file, true);
  s.photos[1].file = file;
  s.photos[1].width = 80;
  s.photos[1].height = 60;
  await s.patch({ match_orientation: true, orientation: 90, night: null });
  const list = async () => (await s.call("GET", "/api/v2/frames/clients/paper/photos")).body.photos.map((/** @type {{guid: string}} */ p) => p.guid);
  assert.deepEqual(await list(), ["a", "c", "d"]);
  assert.deepEqual((await s.call("GET", "/api/v2/frames/clients/paper/photos")).body.excluded, { b: "format" });
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "b" })).status, 409);
  for (const order of ["date", "random"]) {
    await s.patch({ order });
    for (let i = 0; i < 6; i++) {
      await s.clock.advance(60_000);
      await s.device.wake({ wake: "button", headers: { "X-OpenPaper-Orientation": "1" } });
      assert.ok(["a", "c", "d"].includes(s.current()?.guid ?? ""));
    }
  }
  for (const step of [1, -1]) {
    const result = await s.call("POST", "/api/v2/frames/clients/paper/next", { step });
    assert.ok(["a", "c", "d"].includes(result.body.next.guid));
  }
  await s.patch({ orientation: 0 });
  assert.deepEqual(await list(), ["b", "c", "d"]);
  await s.restart();
  assert.deepEqual(await list(), ["b", "c", "d"]);
  s.photos.splice(1); // only landscape remains, so portrait matching falls back
  assert.deepEqual(await list(), ["a"]);
  let overview = (await s.call("GET", "/api/v2/frames")).body;
  assert.equal(overview.clients[0].orientationFallback, true);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "a" });
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "a");
  await s.patch({ match_orientation: false });
  overview = (await s.call("GET", "/api/v2/frames")).body;
  assert.equal(overview.clients[0].orientationFallback, false);
});

test("OpenPaper Auto pairing: changed orientation across probe/restart/real changes ETag and geometry, consumes one button step", async (t) => {
  const s = await stack(t);
  await s.patch({ orientation: "auto", night: null });
  await s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } });
  await s.clock.advance(60_000);
  const before = playback(s);
  // Fake probe changes 1 to 2; real returns to 1. Orientation is deliberately
  // excluded from the wake signature, even though its render key differs.
  await s.device.wake({ wake: "button", headers: { "X-OpenPaper-Orientation": "1" }, between: async () => {
    assert.deepEqual(playback(s), before);
    await s.restart();
  } });
  const [probe, real] = s.device.requests.slice(-2);
  assert.notEqual(probe.response.get("etag"), real.response.get("etag"));
  assert.equal(s.current()?.guid, "b");
  const since = s.current()?.since;
  await s.device.real({ wake: "button", forced: true, headers: { "X-OpenPaper-Orientation": "3" } });
  assert.equal(s.current()?.guid, "b", "changed sensor still reuses wake decision");
  assert.equal(s.current()?.since, since);
});

test("OpenPaper matching: Auto follows physical shape, inclusive square boundaries, new random-round photos and hidden-only fallback", async (t) => {
  const s = await stack(t);
  for (const [i, p] of s.photos.entries()) Object.assign(p, {
    width: [200, 100, 90, 110][i], height: [100, 200, 100, 100][i],
  });
  await s.patch({ match_orientation: true, orientation: "auto", night: null });
  const list = async () => (await s.call("GET", "/api/v2/frames/clients/paper/photos")).body.photos.map((/** @type {{guid: string}} */ p) => p.guid);
  await s.device.wake({ headers: { "X-OpenPaper-Orientation": "2" } });
  assert.deepEqual(await list(), ["a", "c", "d"]);
  await s.clock.advance(60_000);
  await s.device.wake({ headers: { "X-OpenPaper-Orientation": "3" } });
  assert.deepEqual(await list(), ["b", "c", "d"]);
  assert.ok(["b", "c", "d"].includes(s.current()?.guid ?? ""));
  for (const guid of ["c", "d"]) s.frames().clients.hide("paper", guid.toUpperCase(), "device");
  await s.patch({ order: "random", orientation: 90 });
  await s.clock.advance(60_000);
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "a");
  s.photos.push({ ...s.photos[0], guid: "e", file: "e", taken: "2026-01-05" });
  s.frames().clients.hide("paper", "A", "device");
  const next = await s.call("POST", "/api/v2/frames/clients/paper/next", { step: -1 });
  assert.equal(next.body.next.guid, "e", "newly synced match joins the stored random round");
  s.frames().clients.hide("paper", "E", "device");
  assert.deepEqual(await list(), ["b"], "fallback excludes hidden photos");
  assert.equal((await s.frames().overview()).clients[0].orientationFallback, true);
  s.frames().clients.hide("paper", "B", "device");
  assert.deepEqual(await list(), []);
  assert.equal((await s.frames().overview()).clients[0].orientationFallback, false);
});

test("OpenPaper v3: a cold due render holds the panel and playlist, retries and delivers once", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  const first = structuredClone(s.current());
  const bmp = s.device.bmp;
  const tag = s.device.etag;
  const op = s.frames().openpaper;
  const gate = Promise.withResolvers();
  const original = s.render.renderSpectra;
  s.render.renderSpectra = async (file, options) => {
    if (options.dither === "balance") await gate.promise;
    return original(file, options);
  };
  await s.clock.advance(300000);
  await s.patch({ mixing: "balance" });
  await op.warm("paper");
  const previous = structuredClone(op.client("paper").playlist);
  const rendered = op.rendered.bind(op);
  let legs = 0;
  op.rendered = async (name, guid, card, background) => {
    legs++;
    return rendered(name, guid, card, background);
  };
  try {
    const start = s.clock.now();
    const wake = s.device.wake();
    for (let i = 1; i <= 2; i++) {
      await waitFor(() => legs >= i);
      await s.clock.advance(200);
    }
    const waiting = await wake;
    assert.equal(waiting.status, 304);
    assert.ok(s.clock.now() - start < 8000);
    assert.equal(s.device.etag, tag);
    assert.equal(s.device.sleep, 60);
    assert.equal(s.device.bmp, bmp);
    assert.deepEqual(s.current(), first);
    assert.deepEqual(op.client("paper").playlist, previous);
    assert.equal(op.renderStatus("paper")?.guid, "b");
    assert.ok(
      op.jobs
        .stats()
        .queue.some((q) => q.guid === "b" && q.mixing === "balance"),
    );
  } finally {
    gate.resolve(undefined);
  }
  await waitFor(() => !op.jobs.pending.size);
  await s.clock.advance(60000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.device.sleep, 300);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, "b");
  assert.deepEqual(
    (await s.call("GET", "/api/v2/frames/clients/paper/preview.png?photo=b"))
      .body,
    await spectraPreview(/** @type {Buffer} */ (s.device.bmp)),
  );
});

test("OpenPaper v3: a renderer with no room is pending for the frame, never an HTTP error; it counts nothing and the picture comes on a later wake (PIXD-190 A1)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  assert.equal((await s.device.wake()).status, 200);
  const first = structuredClone(s.current());
  const bmp = s.device.bmp;
  const tag = s.device.etag;
  const op = s.frames().openpaper;
  op.prewarm = () => {};
  const original = s.render.renderSpectra;
  // The page's work filled the render pool: the pool refuses the frame's cold render at once. Nothing is wrong with
  // the photo; before, this left the frame with HTTP 500 and nothing that would bring the picture later.
  let refused = 0;
  s.render.renderSpectra = async () => {
    refused++;
    throw Object.assign(new Error("render pool busy"), { code: "POOL_UNAVAILABLE" });
  };
  await s.clock.advance(300000);
  // (Another method: nothing of it is rendered yet, the next photo's picture is cold.)
  await s.patch({ dither: "atkinson" });
  const previous = structuredClone(op.client("paper").playlist);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const waiting = await s.device.wake();
    assert.equal(waiting.status, 304, `wake ${attempt}: the frame keeps its picture`);
    assert.deepEqual([s.device.etag, s.device.sleep, s.device.bmp === bmp], [tag, 60, true], "its validators, and a retry in a minute: no growing pause, the photo did not fail");
    assert.deepEqual(s.current(), first);
    assert.deepEqual(op.client("paper").playlist, previous);
    assert.equal(op.jobs.failures.size, 0, "no room says nothing about the photo: no failure, no fallback");
    assert.equal(op.jobs.pending.size, 0);
    await s.clock.advance(60000);
  }
  assert.ok(refused >= 3);
  // The same when the jobs' own queue has no room left, which answered 503 before: 64 renders wait, the frame's is
  // refused, and the frame is told to keep its picture and come back.
  s.render.renderSpectra = original;
  const hold = Promise.withResolvers();
  const fillers = Array.from({ length: 64 }, (_, i) =>
    op.jobs.run({ key: createHash("sha256").update(`filler ${i}`).digest("hex"), guid: "a", look: "natural", mixing: "atkinson", kind: "photo", frame: "other", reason: "preview" }, i < 56, async () => {
      await hold.promise;
      return Buffer.from("x");
    }).catch(() => {}),
  );
  // (The page's own interactive renders stop at 60: the last four places are a frame's.)
  assert.equal(op.jobs.pending.size, 60);
  for (let i = 0; i < 4; i++)
    void op.jobs.run({ key: createHash("sha256").update(`fetch ${i}`).digest("hex"), guid: "a", look: "natural", mixing: "atkinson", kind: "photo", frame: "other", reason: "fetch" }, false, async () => {
      await hold.promise;
      return Buffer.from("x");
    }).catch(() => {});
  assert.equal(op.jobs.pending.size, 64);
  const full = await s.device.wake();
  assert.deepEqual([full.status, s.device.sleep, op.jobs.failures.size], [304, 60, 0]);
  assert.deepEqual(s.current(), first);
  hold.resolve(undefined);
  await Promise.all(fillers);
  await waitFor(() => !op.jobs.pending.size);
  // Room again: the next wake brings the picture that was due, once.
  await s.clock.advance(60000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.device.sleep, 300);
  assert.notEqual(s.device.etag, tag);
  // Even the first unconditional GET could be the real leg after a lost probe.
  const t2 = await stack(t);
  const op2 = t2.frames().openpaper;
  op2.prewarm = () => {};
  await waitFor(() => !op2.jobs.pending.size);
  await op2.jobs.clear();
  t2.render.renderSpectra = async () => {
    throw Object.assign(new Error("render pool busy"), { code: "POOL_UNAVAILABLE" });
  };
  const path = new URL(t2.device.url).pathname;
  const cold = await t2.device.real();
  assert.deepEqual([cold.status, t2.device.sleep, cold.body.length, t2.current() ?? null, op2.jobs.failures.size], [200, 60, cardTemplate.length, null, 0]);
  // An error that is the renderer's own (not "no room") is still the frame's HTTP error, as before.
  t2.render.renderSpectra = async () => {
    throw new Error("synthetic render failure");
  };
  await t2.clock.advance(60000);
  assert.equal((await t2.call("GET", path, undefined, t2.device.headers())).status, 500);
});

test("OpenPaper v3: test mode photo override survives restart, holds until ready and never advances", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const path = "/api/v2/frames/clients/paper";
  await s.call("POST", path + "/test-mode", { enabled: true });
  await s.call("PATCH", path + "/photos/a/look", { look: "ink" });
  const tag = s.device.etag;
  await s.restart();
  assert.equal(s.frames().openpaper.options("paper", "a").dither, "none");
  assert.equal(s.frames().openpaper.options("paper", "b").look, "natural");
  assert.equal((await s.device.wake()).status, 200);
  assert.notEqual(s.device.etag, tag);
  assert.equal(s.current()?.guid, "a");
  assert.equal(s.device.sleep, 60);
  await s.clock.advance(60000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, "a");
});

test("OpenPaper v3: every pixel setting participates in identity, non-picture settings share the cache", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  const client = op.client("paper");
  const base = op.key("paper", "a");
  for (const [key, value] of Object.entries({
    look: "vivid",
    dither: "feedback",
    prepare: "mixtures",
    inks: "custom",
    optimize: true,
    saturation: 1.2,
    contrast: 1.2,
    brightness: 0.8,
    serpentine: false,
    caption_inset: 42,
    caption_font: "small",
    caption_edge: "shadow",
    orientation: 90,
    date: "day",
    number: "x",
    fit: "fill",
    interval_min: 5,
    night: null,
    order: "random",
  })) {
    const old = client.settings[key];
    client.settings[key] = value;
    assert.equal(
      op.key("paper", "a") !== base,
      CLIENT_TYPES.openpaper.renderKeys.includes(key),
      key,
    );
    client.settings[key] = old;
  }
  for (const [mode, key, value] of /** @type {const} */ ([
    ["accent", "accent", "blue"],
    ["custom", "custom_inks", ["blue"]],
  ])) {
    const old = client.settings[key];
    client.settings[key] = value;
    assert.equal(op.key("paper", "a"), base, `inactive ${key}`);
    client.settings.inks = mode;
    const active = op.key("paper", "a");
    client.settings[key] = old;
    assert.notEqual(op.key("paper", "a"), active, `active ${key}`);
    client.settings.inks = "calibrated";
  }
  const input = op.options("paper", "a").smart;
  assert.ok(input);
  client.crops ??= {};
  client.crops[input.slot] = {
    source: input.source,
    crop: { left: 1, top: 2, width: 15, height: 20 },
  };
  assert.notEqual(op.key("paper", "a"), base);
});

test("OpenPaper v3: a cold button preserves a held card and retries the step on the next test timer", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", {
    enabled: true,
  });
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  await s.device.wake();
  const previous = s.device.bmp;
  const gate = Promise.withResolvers();
  const render = s.render.renderSpectra;
  s.render.renderSpectra = async (file, options) => {
    if (options.dither === "feedback") await gate.promise;
    return render(file, options);
  };
  await s.patch({ dither: "feedback" });
  const op = s.frames().openpaper;
  await op.warm("paper");
  const rendered = op.rendered.bind(op);
  let legs = 0;
  op.rendered = async (name, guid, card, background) => {
    legs++;
    return rendered(name, guid, card, background);
  };
  try {
    const wake = s.device.wake({ wake: "button" });
    for (let i = 1; i <= 2; i++) {
      await waitFor(() => legs >= i);
      await s.clock.advance(200);
    }
    const waiting = await wake;
    assert.equal(waiting.status, 200);
    assert.deepEqual(waiting.body, previous);
    assert.equal(s.current()?.guid, "a");
    assert.equal(op.client("paper").testCard, true);
    assert.equal(s.device.sleep, 60);
  } finally {
    gate.resolve(undefined);
  }
  await waitFor(() => !op.jobs.pending.size);
  await s.restart();
  await s.device.wake({ wake: "motion" });
  assert.equal(s.current()?.guid, "a", "motion does not consume the pending button");
  assert.equal(s.frames().openpaper.client("paper").testCard, true);
  await s.clock.advance(60000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.frames().openpaper.client("paper").testCard, false);
  assert.equal(s.device.sleep, 60);
});

test("OpenPaper v3: late failures back off, stop at three and serve the same photo in calibrated JJN",
  t => lateFailure(t, "Render timed out"));
test("OpenPaper v3: a late cache write failure backs off and reaches JJN after three attempts",
  t => lateFailure(t, "Cannot store render"));

/** @param {import("node:test").TestContext} t @param {"Render timed out"|"Cannot store render"} fault */
async function lateFailure(t, fault) {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  await s.device.wake();
  const op = s.frames().openpaper;
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  await s.patch({ mixing: "balance", brightness: 1.1 });
  await s.clock.advance(30 * 60_000);
  const original = s.render.renderSpectra;
  const put = op.cache.put.bind(op.cache);
  op.cache.put = async (variant, bmp, geometry) => {
    if (fault === "Cannot store render" && variant.mixing === "balance")
      throw new Error("storage fault");
    return put(variant, bmp, geometry);
  };
  let attempts = 0;
  let gate = Promise.withResolvers();
  s.render.renderSpectra = async (file, options) => {
    if (file !== "b") return original(file, options);
    if (options.dither === "balance") {
      attempts++;
      await gate.promise;
      if (fault === "Cannot store render") return original(file, options);
      throw Object.assign(new Error("late"), { code: "RENDER_TIMEOUT" });
    }
    assert.equal(file, "b");
    assert.equal(options.dither, "jarvis-judice-ninke");
    assert.equal(options.prepare, "calibrated");
    assert.equal(options.brightness, 1.1);
    return original(file, options);
  };
  const wanted = op.key("paper", "b");
  for (const [i, seconds] of [60, 120, 240].entries()) {
    gate = Promise.withResolvers();
    try {
      const wake = s.device.real();
      await waitFor(() => attempts === i + 1);
      await s.clock.advance(151);
      assert.equal((await wake).status, 304);
      assert.equal(s.device.sleep, seconds);
      assert.equal(s.current()?.guid, "a");
    } finally {
      gate.resolve(undefined);
    }
    await waitFor(() => !op.jobs.pending.size);
    assert.deepEqual(op.jobs.failures.get(wanted), {
      guid: "b", count: i + 1, last: s.clock.now(), kind: fault,
    });
    if (i < 2) {
      await op.warm("paper");
      await waitFor(() => !op.jobs.pending.size);
      assert.equal(attempts, i + 1, "warm-up cannot bypass the retry delay");
      assert.equal((await s.device.real()).status, 304);
      assert.equal(s.device.sleep, seconds * 2);
    }
    await s.clock.advance(seconds * 1000);
  }
  // (PIXD-219 round 3) What pixdcon says the next wake brings names both renders: the stand-in the frame gets
  // (`key`), and the one that was to be made for it (`job`), which is the render job the page is told of: so the
  // page says of the next picture that it comes with the method until now, and why.
  const said = op.upcoming("paper");
  assert.deepEqual([said.kind, said.guid, said.change, said.key, said.job], ["photo", "b", true, op.request("paper", "b", false, true).key, wanted]);
  const told = (await s.call("GET", "/api/v2/frames")).body;
  assert.deepEqual([told.clients[0].render.id, told.clients[0].render.fallback, told.clients[0].upcoming.job], [wanted, true, wanted]);
  const { paperNext } = await import(new URL("../../web/frames/renders.js", import.meta.url).href);
  assert.match(paperNext(told.clients[0], told.render.frames.paper, { looks: told.types.openpaper.looks, total: 4, now: s.clock.now() }).html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), /The next photo by date\s+Next picture comes with Jarvis–Judice–Ninke · Balance failed three times/);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.device.sleep, 1800);
  const fallback = op.request("paper", "b", false, true);
  assert.equal(s.current()?.renderKey, fallback.key);
  assert.equal(op.handed("paper")?.key, said.key, "the frame got the render that was said");
  assert.equal(op.cache.entries.has(wanted), false);
  assert.deepEqual(s.device.bmp, await op.rendered("paper", "b"));
  const view = (await s.call("GET", "/api/v2/frames")).body.clients[0].render;
  assert.equal(view.guid, "b");
  assert.equal(view.state, "failed");
  assert.equal(view.error, fault);
  assert.equal(view.fallback, true);
  assert.equal(attempts, 3);
}

test("OpenPaper v3: three interrupted attempts survive restarts, select JJN and reset on DELETE", async (t) => {
  const s = await stack(t);
  let op = s.frames().openpaper;
  op.prewarm = () => {};
  await s.patch({ mixing: "balance", night: null });
  const request = op.request("paper", "a");
  const path = join(s.dir, "spectra", request.key + ".running");
  for (let count = 1; count <= 3; count++) {
    const started = s.clock.now();
    op.jobs.guard.memory = async () => 1024 ** 3;
    // Capture a real in-flight marker and restore just that disk state
    // after a normal cleanup, simulating a process kill without an OOM.
    let marker = "";
    await assert.rejects(op.jobs.run(request, false, async control => {
      await control.research?.start();
      marker = await readFile(path, "utf8");
      throw new Error("simulated failure");
    }), /simulated failure/);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    await writeFile(path, marker);
    await s.restart();
    op = s.frames().openpaper;
    assert.deepEqual(op.jobs.failures.get(request.key),
      { guid: "a", count, last: started, kind: "Render interrupted" });
    assert.equal(op.fallback(request), count === 3);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    if (count < 3) await assert.rejects(op.rendered("paper", "a"), { code: "render_pending" });
  }
  await s.restart();
  op = s.frames().openpaper;
  assert.equal(op.jobs.failures.get(request.key)?.count, 3);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.renderKey, op.request("paper", "a", false, true).key);
  await op.jobs.clear("a");
  await s.restart();
  assert.equal(s.frames().openpaper.jobs.failures.has(request.key), false);
});

test("OpenPaper v3: cold JJN promotes the shared background face detection", async (t) => {
  const s = await stack(t);
  const frames = s.frames(), op = frames.openpaper;
  op.prewarm = () => {};
  await s.patch({ mixing: "balance", fit: "fill" });
  await waitFor(() => !op.jobs.pending.size);
  delete frames.faces.a;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  let calls = 0, promotions = 0;
  frames.deps.render.focus = async (_file, _width, _height, control) => {
    calls++;
    assert.ok(control?.background);
    control.promote = () => { promotions++; };
    started.resolve(undefined);
    await resume.promise;
    assert.equal(control.background, false);
    return { box: null, faces: 0 };
  };
  const warm = op.rendered("paper", "a", false, true);
  await started.promise;
  const cold = op.rendered("paper", "a", false, false, true);
  resume.resolve(undefined);
  await Promise.all([warm, cold]);
  assert.equal(calls, 1);
  assert.equal(promotions, 1);
});

test("OpenPaper v3: a cached research BMP can take longer than 150 ms to read", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  await s.patch({ mixing: "feedback" });
  const expected = await op.rendered("paper", "a");
  const get = op.cache.get.bind(op.cache);
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  op.cache.get = async (key, geometry) => {
    if (key === op.key("paper", "a")) {
      reading.resolve(undefined);
      await resume.promise;
    }
    return get(key, geometry);
  };
  const wake = s.device.real();
  await reading.promise;
  await s.clock.advance(200);
  resume.resolve(undefined);
  assert.equal((await wake).status, 200);
  assert.deepEqual(s.device.bmp, expected);
});

test("OpenPaper v3: first pairing serves JJN, then upgrades the same photo even in test mode", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  const original = s.render.renderSpectra;
  const gate = Promise.withResolvers();
  s.render.renderSpectra = async (file, options) => {
    if (options.dither === "print") await gate.promise;
    return original(file, options);
  };
  await s.patch({ mixing: "print" });
  try {
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.renderKey, op.request("paper", "a", false, true).key);
    assert.equal(s.device.sleep, 60);
  } finally {
    gate.resolve(undefined);
  }
  const initial = s.device.etag;
  await waitFor(() => !op.jobs.pending.size);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.notEqual(s.device.etag, initial);
  assert.equal(s.current()?.renderKey, op.key("paper", "a"));
  assert.equal(s.current()?.guid, "a");
});

test("OpenPaper v3: a validator-less pending button never borrows a lost picture's validators", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const op = s.frames().openpaper;
  await waitFor(() => !op.jobs.pending.size);
  await op.jobs.clear();
  const gate = Promise.withResolvers();
  const original = s.render.renderSpectra;
  let started = false;
  s.render.renderSpectra = async (file, options) => {
    started = true;
    await gate.promise;
    return original(file, options);
  };
  try {
    const wake = s.device.probe({ wake: "button" });
    await waitFor(() => started);
    await s.clock.advance(5501);
    const pending = await wake;
    assert.equal(pending.status, 200);
    assert.notEqual(pending.headers.get("etag"), s.device.etag);
    assert.equal(pending.headers.get("last-modified"), new Date(1000).toUTCString());
    assert.equal(s.current()?.guid, "a");
  } finally {
    gate.resolve(undefined);
  }
});

test("OpenPaper v3: startup and DELETE defer research and respect the effective per-photo look", async (t) => {
  const s = await stack(t);
  await s.patch({ mixing: "feedback" });
  await s.call("PATCH", "/api/v2/frames/clients/paper/photos/a/look", { look: "ink" });
  const before = s.frames().openpaper;
  await waitFor(() => !before.jobs.pending.size);
  await before.jobs.clear();
  const original = s.render.renderSpectra;
  /** @type {string[]} */
  const calls = [];
  s.render.renderSpectra = async (file, options) => {
    calls.push(file + "/" + options.dither);
    return original(file, options);
  };
  await s.restart();
  const op = s.frames().openpaper;
  await waitFor(() => op.cache.entries.size === 1);
  await s.call("DELETE", "/api/v2/frames/render-cache");
  await waitFor(() => op.cache.entries.size === 1);
  await s.clock.advance(119999);
  assert.deepEqual(calls, ["a/none", "a/none"]);
  await s.clock.advance(1);
  await waitFor(() => op.cache.entries.size === 2);
  assert.deepEqual(calls, ["a/none", "a/none", "b/feedback"]);
  await s.call("DELETE", "/api/v2/frames/photos/b/renders");
  await waitFor(() => op.cache.entries.size === 2);
  assert.equal(calls.filter((v) => v === "b/feedback").length, 2);
});

test("OpenPaper v3: inactive ink colours persist without a redraw, active colours change the ETag", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const tag = s.device.etag;
  const key = s.current()?.renderKey;
  assert.equal((await s.patch({ accent: "blue", custom_inks: ["red"] })).status, 200);
  await s.restart();
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.etag, tag);
  assert.equal(s.current()?.renderKey, key);
  assert.equal(s.frames().openpaper.client("paper").settings.accent, "blue");
  await s.patch({ inks: "accent" });
  assert.equal((await s.device.wake()).status, 200);
  const blue = s.device.etag;
  await s.patch({ custom_inks: ["green"] });
  assert.equal((await s.device.wake()).status, 304);
  await s.patch({ accent: "red" });
  assert.equal((await s.device.wake()).status, 200);
  assert.notEqual(s.device.etag, blue);
});

test("OpenPaper v3: equivalent custom ink sets and sensor rotations share photo keys, labelled cards differ", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  await s.patch({ orientation: "auto", inks: "custom", custom_inks: ["red", "blue"] });
  const c = op.client("paper");
  c.state = { orientation: 0 };
  const key = op.key("paper", "a");
  const card = op.request("paper", "test-card", true).key;
  const rev = c.rev;
  await s.patch({ custom_inks: ["blue", "red", "blue"] });
  c.state = { orientation: 2 };
  assert.equal(c.rev, rev);
  assert.equal(op.key("paper", "a"), key);
  assert.notEqual(op.request("paper", "test-card", true).key, card);
});

test("OpenPaper v3: DELETE during a render re-warms only after the discarded result settles", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  // The fixture's own look-ahead first: started late, its "a" was call 1.
  await waitFor(() => !op.jobs.pending.size);
  const original = s.render.renderSpectra;
  const gate = Promise.withResolvers();
  let calls = 0;
  s.render.renderSpectra = async (file, options) => {
    if (file === "a" && ++calls === 1) await gate.promise;
    return original(file, options);
  };
  await s.patch({ brightness: 1.15 });
  const key = op.key("paper", "a");
  try {
    await waitFor(() => calls === 1);
    const preview = op.rendered("paper", "a");
    const result = await s.call("DELETE", "/api/v2/frames/photos/a/renders");
    assert.equal(result.status, 200);
    assert.equal(op.cache.entries.has(key), false);
    gate.resolve(undefined);
    await preview;
  } finally {
    gate.resolve(undefined);
  }
  await waitFor(() => op.cache.entries.has(key));
  assert.equal(calls, 2);
});

test("OpenPaper v3: retry sleeps respect night end, normal interval and test mode", async (t) => {
  const s = await stack(t, "2026-12-10T05:58:30Z");
  const op = s.frames().openpaper;
  assert.equal(op.retrySeconds("paper", 2), 90);
  await s.patch({ interval_min: 5, night: null });
  assert.equal(op.retrySeconds("paper", 5), 300);
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  assert.equal(op.retrySeconds("paper", 2), 60);
});

test("OpenPaper v3: a cold button with an evicted repeat source immediately offers JJN and upgrades once", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const op = s.frames().openpaper;
  const original = s.render.renderSpectra;
  const gate = Promise.withResolvers();
  await waitFor(() => !op.jobs.pending.size);
  await op.jobs.clear();
  s.render.renderSpectra = async (file, options) => {
    if (options.dither === "feedback") await gate.promise;
    return original(file, options);
  };
  await s.patch({ mixing: "feedback" });
  try {
    assert.equal((await s.device.wake({ wake: "button" })).status, 200);
    assert.equal(s.current()?.renderKey, op.request("paper", "b", false, true).key);
    assert.equal(s.device.sleep, 60);
  } finally {
    gate.resolve(undefined);
  }
  await waitFor(() => !op.jobs.pending.size);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.renderKey, op.key("paper", "b"));
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, "b");
});

// --- PIXD-193: pause and resume of the slideshow, and Natural with Feedback ---------------------------------

test("OpenPaper pause: a paused frame's timer wakes keep the picture and its validator, however late; Next, a setting and the frame's button still go out; Resume goes on where the show stood; a restart keeps the state (PIXD-193)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  const commands = "/api/v2/frames/clients/paper/commands";
  const view = () => /** @type {any} */ (s.frames().clients.view("paper"));
  const showing = async () => (await s.call("GET", "/api/v2/frames")).body.render.frames.paper.showing;
  assert.deepEqual([view().commands, view().paused, view().pauseTaken], [["pause", "resume"], false, true]);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "a");
  assert.equal(typeof (await showing()).nextChangeAt, "number");

  // Pause: pixdcon carries it out and has it on disk before it answers. Nothing is queued for the frame, and it is
  // no change of the picture: nothing waits to be delivered.
  const actions = view().pictureActions.length;
  const paused = await s.call("POST", commands, { name: "pause" });
  assert.deepEqual([paused.status, paused.body], [200, { name: "pause", paused: true, pauseTaken: true }]);
  assert.equal((await s.disk()).clients.paper.paused, true);
  assert.deepEqual([view().paused, view().pauseTaken, view().pendingCommands, view().pictureActions.length], [true, true, 0, actions]);
  assert.deepEqual((await s.call("POST", commands, { name: "pause" })).body, paused.body, "said again: nothing changes");
  assert.equal((await showing()).nextChangeAt, null, "no change is due while it is paused");

  // A timer wake, due, overdue, hours and days late: the frame names its picture and gets 304, draws nothing, the
  // pointer and its time stay, and it sleeps a full interval again (its wake cadence is the one it had).
  const pointer = structuredClone(s.current());
  const tag = s.device.etag;
  const draws = s.device.draws;
  for (const minutes of [5, 6, 60, 3 * 24 * 60]) {
    await s.clock.advance(minutes * 60_000);
    const before = s.device.requests.length;
    assert.equal((await s.device.wake()).status, 304, `${minutes} min later`);
    assert.deepEqual([s.device.etag, s.device.draws, s.device.sleep], [tag, draws, 300], `${minutes} min later`);
    assert.deepEqual(s.current(), pointer, `${minutes} min later`);
    // The validator path is the one every wake has: the probe unconditional, the real fetch with the tag it holds.
    assert.deepEqual(s.device.requests.slice(before).map((r) => [r.headers["If-None-Match"] ?? null, r.status]), [[null, 200], [tag, 304]]);
  }
  const head = await s.call("HEAD", s.credentials.path, undefined, s.device.headers());
  assert.deepEqual([head.status, head.headers.get("x-openpaper-sleep-seconds"), head.headers.get("etag")], [200, "300", tag]);
  assert.deepEqual(s.current(), pointer);
  assert.equal(view().lastSeenAt, s.clock.now(), "it is seen at every wake, as before");

  // A manual Next while paused is delivered at the frame's next wake; the new picture then stays.
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 })).status, 200);
  assert.equal(view().pictureActions.at(-1).status, "pending");
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, s.device.sleep, s.device.draws], ["b", 300, draws + 1]);
  await s.clock.advance(20 * 60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, "b");
  assert.equal(view().pictureActions.at(-1).status, "delivered", "its validator confirmed the delivery, paused or not");
  // A setting made in the page goes out too: the same photo, rendered anew.
  await s.patch({ dither: "sierra-2" });
  await s.clock.advance(5 * 60_000);
  const kept = s.device.etag;
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.notEqual(s.device.etag, kept);
  // … and so does a photo's own look, and a photo chosen by name.
  assert.equal((await s.call("PATCH", "/api/v2/frames/clients/paper/photos/b/look", { look: "bw" })).status, 200);
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "d" })).status, 200);
  await s.clock.advance(5 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "d");
  // The button on the frame is a person's doing as well: it steps.
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake({ wake: "button" })).status, 200);
  assert.equal(s.current()?.guid, "a");

  // A restart keeps the pause.
  const held = structuredClone(s.current());
  await s.restart();
  assert.deepEqual([view().paused, (await s.disk()).clients.paper.paused], [true, true]);
  await s.clock.advance(30 * 60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.deepEqual(s.current(), held);

  // Resume: the schedule goes on where it stood. This picture's time passed long ago, so the next timer wake changes
  // it, once, and from there the interval counts as ever.
  const resumed = await s.call("POST", commands, { name: "resume" });
  assert.deepEqual([resumed.status, resumed.body], [200, { name: "resume", paused: false, pauseTaken: true }]);
  assert.equal("paused" in (await s.disk()).clients.paper, false, "a frame that runs is stored as it always was");
  assert.equal(view().paused, false);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304, "not due yet");
  assert.equal(s.current()?.guid, "b");
  await s.clock.advance(4 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "c");
  assert.equal(typeof (await showing()).nextChangeAt, "number");
  // Nothing of it was a command for the frame, and other commands are still not an e-paper frame's.
  const other = await s.call("POST", commands, { name: "next" });
  assert.deepEqual([other.status, other.body.code], [409, "no_commands"]);
});

test("OpenPaper pause: a pause shorter than the picture's time leaves the schedule as it was; a pause or a resume between a wake's probe and its fetch counts for that fetch; the night pause and test mode work as ever beside it; only `true` in the file is a pause (PIXD-193)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  const commands = "/api/v2/frames/clients/paper/commands";
  const view = () => /** @type {any} */ (s.frames().clients.view("paper"));
  assert.equal((await s.device.wake()).status, 200);
  const due = /** @type {number} */ (s.frames().openpaper.nextAt("paper"));
  // Paused and resumed before the picture's time: it changes when it would have.
  await s.clock.advance(2 * 60_000);
  await s.call("POST", commands, { name: "pause" });
  assert.equal(s.frames().openpaper.nextAt("paper"), null);
  await s.clock.advance(60_000);
  await s.call("POST", commands, { name: "resume" });
  assert.equal(s.frames().openpaper.nextAt("paper"), due);
  await s.clock.advance(due - s.clock.now());
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b");

  // Paused between the probe and the real fetch of a due wake: the real fetch decides, and the picture stays (a probe
  // commits nothing).
  await s.clock.advance(5 * 60_000);
  const tag = s.device.etag;
  const between = await s.device.wake({ between: async () => void (await s.call("POST", commands, { name: "pause" })) });
  assert.deepEqual([between.status, s.current()?.guid, s.device.etag, s.device.sleep], [304, "b", tag, 300]);
  // Resumed between the two: the real fetch steps, once.
  await s.clock.advance(5 * 60_000);
  const after = await s.device.wake({ between: async () => void (await s.call("POST", commands, { name: "resume" })) });
  assert.deepEqual([after.status, s.current()?.guid], [200, "c"]);

  // The night pause is a setting of its own and works the same: a paused frame sleeps to the night's end, never
  // into the night, and wakes at its interval by day.
  await s.patch({ night: { start: "23:00", end: "07:00" } });
  assert.equal((await s.device.wake()).status, 304, "the night window leaves the photo unchanged");
  await s.call("POST", commands, { name: "pause" });
  const morning = Date.parse("2026-12-11T06:00:00Z"); // 07:00 in Vienna
  await s.clock.advance(Date.parse("2026-12-10T21:58:00Z") - s.clock.now());
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, (morning - s.clock.now()) / 1000, "22:58, five minutes on is in the night: until 07:00");
  await s.clock.advance(4 * 3600_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, (morning - s.clock.now()) / 1000, "in the night: until its end, as for every frame");
  await s.clock.advance(morning - s.clock.now());
  assert.equal((await s.device.wake()).status, 304, "the night is over and it is still paused");
  assert.deepEqual([s.current()?.guid, s.device.sleep], ["c", 300]);

  // Test mode is a mode of its own: it sleeps 60 s and holds, paused or not, and leaving it leaves the pause.
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true })).status, 200);
  assert.deepEqual([view().paused, view().testMode !== null], [true, true]);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 60);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: false })).status, 200);
  assert.deepEqual([view().paused, view().testMode], [true, null]);
  await s.clock.advance(10 * 60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.deepEqual([s.current()?.guid, s.device.sleep], ["c", 300]);

  // In the file: exactly `true` is a pause. A file from before there was one, and anything else, is a frame that runs.
  await s.frames().stop();
  const file = join(s.dir, "clients.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.clients.paper.paused, true);
  for (const value of [undefined, false, "true", 1, null, { on: true }]) {
    if (value === undefined) delete stored.clients.paper.paused;
    else stored.clients.paper.paused = value;
    await writeFile(file, JSON.stringify(stored));
    await s.restart();
    assert.deepEqual([view().paused, s.frames().clients.get("paper").paused], [false, undefined], JSON.stringify(value));
    await s.frames().stop();
  }
  await s.restart();
  // Not paused: the schedule runs. (Leaving test mode anchored it afresh at the first wake after it, as ever: the
  // picture's time is five minutes from that wake.)
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304, "not due yet");
  await s.clock.advance(4 * 60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "d");
});

test("OpenPaper preset: Natural mixes with Feedback on the ink mixtures, for a new frame and for a look reset; a cold first fetch starts with the calibrated picture and gets Feedback at the next wake; three failures fall back to Jarvis–Judice–Ninke (PIXD-193)", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  // The preset, and with it a new frame's settings: one source, the look.
  assert.deepEqual([preset("natural").dither, preset("natural").prepare], ["feedback", "mixtures"]);
  for (const look of CLIENT_TYPES.openpaper.settings.look.kind === "enum" ? CLIENT_TYPES.openpaper.settings.look.values : [])
    if (look !== "natural") assert.equal(preset(String(look)).prepare, "calibrated", `${look} is as it was`);
  assert.deepEqual([preset("vivid").dither, preset("bw").dither, preset("twotone").dither, preset("twotone-warm").dither, preset("poster").dither, preset("ink").dither, preset("newspaper").dither, preset("grain").dither], ["jarvis-judice-ninke", "jarvis-judice-ninke", "jarvis-judice-ninke", "jarvis-judice-ninke", "none", "none", "bayer", "blue-noise"]);
  const defaults = /** @type {Record<string, unknown>} */ (defaultsOf(CLIENT_TYPES.openpaper.settings));
  for (const [key, value] of Object.entries(preset("natural"))) assert.deepEqual(defaults[key], value, `a new frame's ${key} is Natural's`);
  const added = await s.call("POST", "/api/v2/frames/openpaper", { name: "fresh" });
  assert.equal(added.status, 201);
  const fresh = /** @type {any} */ (s.frames().clients.view("fresh"));
  assert.deepEqual([fresh.settings.look, fresh.settings.dither, fresh.settings.prepare, fresh.settingsRev, fresh.pictureActions], ["natural", "feedback", "mixtures", 1, []]);
  assert.equal((await s.disk()).clients.fresh.presetsRev, PRESETS_REV);
  // The stack's frame holds the classic method (its fixture); sending the look resets it to the preset.
  await waitFor(() => !op.jobs.pending.size);
  const reset = await s.patch({ look: "natural" });
  assert.deepEqual([reset.body.settings.dither, reset.body.settings.prepare], ["feedback", "mixtures"]);
  // … and a method chosen with the look, or after it, wins: the classic one stays selectable.
  assert.deepEqual((await s.patch({ look: "natural", dither: "jarvis-judice-ninke" })).body.settings.prepare, "calibrated");
  assert.equal((await s.patch({ dither: "feedback" })).body.settings.prepare, "mixtures");
  assert.equal(op.options("paper", "a").dither, "feedback");
  // A photo with Natural as its own look follows the preset too, whatever the frame's method is.
  await s.patch({ look: "vivid" });
  assert.equal((await s.call("PATCH", "/api/v2/frames/clients/paper/photos/c/look", { look: "natural" })).status, 200);
  assert.deepEqual([op.options("paper", "c").dither, op.options("paper", "c").prepare, op.options("paper", "b").dither], ["feedback", "mixtures", "jarvis-judice-ninke"]);
  await s.patch({ look: "natural" });

  // The frame's first fetch, with nothing rendered: the calibrated picture at once, Feedback at the next wake.
  await waitFor(() => !op.jobs.pending.size);
  await op.jobs.clear();
  const original = s.render.renderSpectra;
  const gate = Promise.withResolvers();
  s.render.renderSpectra = async (file, options) => {
    if (options.dither === "feedback") await gate.promise;
    return original(file, options);
  };
  // (PIXD-219 round 4, 4) What pixdcon says of that first fetch names both: the render the frame is to have, and
  // the one it gets first while that is not made.
  const cold = op.upcoming("paper");
  assert.deepEqual([cold.guid, cold.change, cold.why, cold.key, cold.job, cold.standIn], ["a", true, "first", op.key("paper", "a"), op.key("paper", "a"), op.request("paper", "a", false, true).key]);
  assert.notEqual(cold.standIn, cold.key);
  try {
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.renderKey, op.request("paper", "a", false, true).key, "Jarvis–Judice–Ninke on the calibrated inks first");
    assert.equal(s.device.sleep, 60);
    assert.equal(op.handed("paper")?.key, cold.standIn, "the stand-in that was said");
  } finally {
    gate.resolve(undefined);
  }
  await waitFor(() => !op.jobs.pending.size);
  await s.clock.advance(60_000);
  // Once it names a picture no stand-in goes out any more: the render it is to have comes, and that is said.
  const full = op.upcoming("paper");
  assert.deepEqual([full.guid, full.change, full.why, full.key, full.standIn], ["a", true, "anew", cold.key, null]);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, s.current()?.renderKey], ["a", op.key("paper", "a")]);
  assert.equal(op.handed("paper")?.key, full.key);
  assert.equal(op.upcoming("paper").standIn, null);
  assert.equal(op.request("paper", "a").mixing, "feedback");
  assert.equal((await s.device.wake()).status, 304);

  // Three failed Feedback renders of a photo: it comes with Jarvis–Judice–Ninke, as before.
  const wanted = op.request("paper", "b");
  op.jobs.failures.set(wanted.key, { guid: "b", count: 3, last: s.clock.now(), kind: "photo" });
  assert.equal(op.fallback(wanted), true);
  const calibrated = op.request("paper", "b", false, true);
  assert.deepEqual([calibrated.mixing, calibrated.calibrated], ["jarvis-judice-ninke", true]);
});

test("OpenPaper preset: a stored frame that follows Natural as it was takes Feedback once, as a change that waits for the frame; a method that was chosen stays, and so does Jarvis–Judice–Ninke picked afterwards (PIXD-193)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  assert.equal((await s.device.wake()).status, 200);
  const view = (/** @type {string} */ name = "paper") => /** @type {any} */ (s.frames().clients.view(name));
  for (const name of ["tuned", "balance", "vivid", "mixed", "bare"]) assert.equal((await s.call("POST", "/api/v2/frames/openpaper", { name })).status, 201);
  await waitFor(() => !s.frames().openpaper.jobs.pending.size);
  await s.frames().stop();
  const file = join(s.dir, "clients.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  // The store as the release before wrote it: no presetsRev, and Natural's method Jarvis–Judice–Ninke.
  const old = { look: "natural", dither: "jarvis-judice-ninke", prepare: "calibrated" };
  for (const client of Object.values(stored.clients)) delete /** @type {any} */ (client).presetsRev;
  assert.deepEqual([stored.clients.paper.settings.look, stored.clients.paper.settings.dither, stored.clients.paper.settings.prepare], Object.values(old));
  Object.assign(stored.clients.tuned.settings, old, { brightness: 1.1 });
  Object.assign(stored.clients.balance.settings, old, { dither: "balance", prepare: "mixtures" });
  Object.assign(stored.clients.vivid.settings, preset("vivid"));
  Object.assign(stored.clients.mixed.settings, old, { prepare: "mixtures" });
  for (const key of ["look", "dither", "prepare"]) delete stored.clients.bare.settings[key];
  const before = structuredClone(stored.clients);
  await writeFile(file, JSON.stringify(stored));
  await s.restart();
  const loadedAt = s.clock.now();

  // Followed Natural: Feedback and the ink mixtures now, a new revision, and one change of the picture on record.
  const paper = view();
  assert.deepEqual([paper.settings.look, paper.settings.dither, paper.settings.prepare], ["natural", "feedback", "mixtures"]);
  assert.equal(paper.settingsRev, before.paper.rev + 1);
  assert.deepEqual(paper.pictureActions.at(-1), { id: before.paper.pictureRevision + 1, kind: "Settings: dither, prepare", at: loadedAt, sentAt: null, deliveredAt: null, status: "pending" });
  assert.equal(paper.pictureActions.length, before.paper.pictureActions.length + 1);
  // Its tone was its own: that stays, the method follows the look.
  const tuned = view("tuned");
  assert.deepEqual([tuned.settings.dither, tuned.settings.prepare, tuned.settings.brightness, tuned.settingsRev], ["feedback", "mixtures", 1.1, before.tuned.rev + 1]);
  // A method that was chosen, another look, and the mixtures chosen for the classic method: as they were.
  for (const name of ["balance", "vivid", "mixed"]) {
    const kept = view(name);
    assert.deepEqual([kept.settings, kept.settingsRev, kept.pictureActions], [before[name].settings, before[name].rev, []], name);
  }
  // A file that never had the settings gets them as every added setting: the defaults, a new revision, no action.
  const bare = view("bare");
  assert.deepEqual([bare.settings.look, bare.settings.dither, bare.settings.prepare, bare.settingsRev, bare.pictureActions], ["natural", "feedback", "mixtures", before.bare.rev + 1, []]);
  // Written with the number that says it was done.
  await s.frames().clients.save();
  const disk = await s.disk();
  for (const name of Object.keys(before)) assert.equal(disk.clients[name].presetsRev, PRESETS_REV, name);
  assert.deepEqual(followPresets(disk.clients.paper.settings), disk.clients.paper.settings, "nothing more follows");

  // The frame gets the same photo in the new method at its next wake, without a step, and its validator confirms it.
  const pointer = s.current();
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, pointer?.guid);
  assert.equal(view().pictureActions.at(-1).status, "sent");
  await waitFor(() => !s.frames().openpaper.jobs.pending.size);
  await s.clock.advance(60_000);
  await s.device.wake();
  assert.equal(view().pictureActions.at(-1).status, "delivered");

  // Jarvis–Judice–Ninke picked in Fine-tune afterwards stays across restarts: the step runs once.
  await s.patch({ dither: "jarvis-judice-ninke" });
  const chosen = view();
  await s.restart();
  assert.deepEqual([view().settings.dither, view().settings.prepare, view().settingsRev, view().pictureActions.length], ["jarvis-judice-ninke", "calibrated", chosen.settingsRev, chosen.pictureActions.length]);
});

test("OpenPaper caption (PIXD-194): a new frame has Tiny with a ring, named in its render and its key; Classic is the renderer's own and keeps the key of before; with neither date nor number the letters change nothing, but a comparison's labels follow them", async (t) => {
  const s = await stack(t);
  const op = () => s.frames().openpaper;
  const view = (/** @type {string} */ name = "paper") => /** @type {any} */ (s.frames().clients.view(name));
  /** The frame's render options. @param {string} guid @param {boolean} [card] */
  const opts = (guid, card = false) => /** @type {Record<string, unknown>} */ (op().options("paper", guid, card));
  // Generated by OpenPaperFrames.key with 784366f's options and schema, on the fixture's photo A.
  const month = "11e5e6f30a98c58c5e53a54e64f33a43f752e8bcd4bdbbe9be44ea20a88f5c1a";
  const off = "55fb9695d012a69f588396b3813a21efb0ce3aa61d86395f9b240169eca3e0d0";
  const defaults = /** @type {Record<string, unknown>} */ (defaultsOf(CLIENT_TYPES.openpaper.settings));
  assert.deepEqual([defaults.caption_font, defaults.caption_edge], ["tiny", "ring"]);
  assert.ok(["caption_font", "caption_edge"].every((key) => CLIENT_TYPES.openpaper.renderKeys.includes(key)));
  assert.deepEqual([view().settings.caption_font, view().settings.caption_edge], ["tiny", "ring"]);
  assert.deepEqual([opts("a").caption_font, opts("a").caption_edge], ["tiny", "ring"]);
  assert.notEqual(op().key("paper", "a"), month);
  // Each choice is a picture of its own.
  const keys = new Set();
  for (const caption_font of ["tiny", "small"])
    for (const caption_edge of ["none", "shadow", "ring"]) {
      await s.patch({ caption_font, caption_edge });
      keys.add(op().key("paper", "a"));
    }
  assert.equal(keys.size, 6);
  // Classic: not named, so the key (and the cached picture) of before; its edge is its own ring, whatever is stored.
  await s.patch({ caption_font: "classic" });
  assert.deepEqual(["caption_font" in opts("a"), "caption_edge" in opts("a")], [false, false]);
  const classic = op().key("paper", "a");
  assert.equal(classic, month);
  await s.patch({ caption_edge: "shadow" });
  assert.equal(op().key("paper", "a"), classic);
  // Neither date nor number: no caption, so the letters are not in the key.
  await s.patch({ date: "off", number: "off", caption_font: "small" });
  assert.equal("caption_font" in opts("a"), false);
  assert.equal(op().key("paper", "a"), off);
  await s.patch({ number: "x/y" });
  assert.equal(opts("a").caption_font, "small", "a number alone is a caption");
  await s.patch({ number: "off" });
  // A comparison writes its labels in the frame's letters, with or without a date.
  s.frames().clients.get("paper").comparisonPhoto = "a";
  assert.deepEqual([opts("a", true).caption_font, opts("a", true).caption_edge], ["small", "shadow"]);
  assert.equal(op().request("paper", "a", true).kind, "comparison");
  s.frames().clients.get("paper").comparisonPhoto = null;
  // The direction card draws no caption: with a date on, its key still has no letters (PIXD-194 gate LOW).
  await s.patch({ date: "day" });
  assert.equal(opts("a").caption_font, "small");
  assert.equal("caption_font" in opts("a", true), false);
  assert.equal("caption_edge" in opts("a", true), false);
  // Refused as any setting outside its choices.
  for (const bad of [{ caption_font: "huge" }, { caption_edge: "glow" }, { caption_font: null }]) {
    const refused = await s.patch(bad);
    assert.deepEqual([refused.status, refused.body.code], [400, "invalid_setting"], JSON.stringify(bad));
  }
});

test("OpenPaper caption (PIXD-194): a stored frame from before gets Tiny with a ring, a new revision and one change that waits for the frame; its next wake brings the photo with the new letters, in test mode too; a frame without a caption keeps its key and gets no change", async (t) => {
  const s = await stack(t);
  const op = () => s.frames().openpaper;
  const view = (/** @type {string} */ name = "paper") => /** @type {any} */ (s.frames().clients.view(name));
  const file = join(s.dir, "clients.json");
  /** Write the store as the release before wrote it (no caption keys), and start from it. */
  const fromBefore = async () => {
    await waitFor(() => !op().jobs.pending.size);
    // The fixture can warm Tiny before the render observer is installed.
    // A pre-caption release could only have cached Classic.
    await op().jobs.clear();
    await s.frames().stop();
    const stored = JSON.parse(await readFile(file, "utf8"));
    for (const client of Object.values(stored.clients)) {
      delete client.settings.caption_font;
      delete client.settings.caption_edge;
    }
    await writeFile(file, JSON.stringify(stored));
    await s.restart();
    return stored.clients;
  };
  /** @type {Array<Record<string, unknown>>} */
  const seen = [];
  const original = s.render.renderSpectra;
  s.render.renderSpectra = async (file, options) => (seen.push(options), original(file, options));
  t.after(() => {
    s.render.renderSpectra = original;
  });

  // Before the release every frame drew Classic: its key and picture are those of a frame on Classic now.
  await s.patch({ interval_min: 5, night: null, caption_font: "classic" });
  assert.equal((await s.call("POST", "/api/v2/frames/openpaper", { name: "plain" })).status, 201);
  assert.equal((await s.call("PATCH", "/api/v2/frames/clients/plain", { settings: { date: "off", number: "off" } })).status, 200);
  assert.equal((await s.device.wake()).status, 200);
  const pointer = structuredClone(s.current());
  assert.ok(pointer);
  const tag = s.device.etag;
  const plainKey = op().key("plain", "a");
  const was = await fromBefore();
  const loadedAt = s.clock.now();

  // The frame on the defaults: Tiny with a ring, a new revision, one change of the picture on record, a new key.
  const paper = view();
  assert.deepEqual([paper.settings.caption_font, paper.settings.caption_edge, paper.settingsRev], ["tiny", "ring", was.paper.rev + 1]);
  assert.deepEqual(paper.pictureActions.at(-1), { id: was.paper.pictureRevision + 1, kind: "Settings: caption_font, caption_edge", at: loadedAt, sentAt: null, deliveredAt: null, status: "pending" });
  assert.notEqual(op().key("paper", pointer.guid), pointer.renderKey);
  // A frame that shows no caption: the defaults and a new revision, as every added setting, but no change and the same key.
  const plain = view("plain");
  assert.deepEqual([plain.settings.caption_font, plain.settingsRev, plain.pictureActions.length], ["tiny", was.plain.rev + 1, was.plain.pictureActions.length]);
  assert.ok(plain.pictureActions.every((/** @type {any} */ action) => !action.kind.includes("caption")));
  assert.equal(op().key("plain", "a"), plainKey);
  // ... and the same ETag identity, so its next wake gets a 304, not the same picture redrawn (PIXD-194 gate MEDIUM).
  const plainRecord = /** @type {any} */ (s.frames().clients.get("plain"));
  assert.equal(plainRecord.etagRev ?? plainRecord.rev, was.plain.etagRev ?? was.plain.rev);
  assert.equal(/** @type {any} */ (s.frames().clients.get("paper")).etagRev ?? view().settingsRev, was.paper.etagRev ?? was.paper.rev, "the new key alone changes the ETag");
  // Written with them: the next start finds nothing to add.
  await s.frames().clients.save();
  assert.deepEqual([(await s.disk()).clients.paper.settings.caption_font, (await s.disk()).clients.paper.settings.caption_edge], ["tiny", "ring"]);

  // The next wake, not due yet: the same photo, rendered with the pixel letters, under a new ETag; it is sent, and
  // delivered once the frame's validator says so.
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, s.current()?.renderKey], [pointer.guid, op().key("paper", pointer.guid)]);
  assert.notEqual(s.device.etag, tag);
  assert.ok(seen.some((options) => options.caption_font === "tiny" && options.caption_edge === "ring"));
  assert.equal(view().pictureActions.at(-1).status, "sent");
  await waitFor(() => !op().jobs.pending.size);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(view().pictureActions.at(-1).status, "delivered");
  const settled = { rev: view().settingsRev, actions: view().pictureActions.length };
  await s.restart();
  assert.deepEqual([view().settingsRev, view().pictureActions.length, view().settings.caption_font], [settled.rev, settled.actions, "tiny"], "once");

  // In test mode a timer that confirms the picture keeps it; the change on record still brings the new letters.
  await s.patch({ caption_font: "classic" });
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true })).status, 200);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  await waitFor(() => !op().jobs.pending.size);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304, "held, as test mode holds");
  const held = s.device.etag;
  await fromBefore();
  assert.notEqual(view().testMode, null, "still in test mode");
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.notEqual(s.device.etag, held);
  assert.equal(s.current()?.renderKey, op().key("paper", s.current()?.guid ?? ""));
});

test("OpenPaper v3: a paused validator survives eviction, pending changes sleep normally and drawing cannot land a wake in the night", async (t) => {
  const s = await stack(t, "2026-12-10T18:00:00Z");
  const op = s.frames().openpaper;
  await s.patch({ look: "natural", interval_min: 180 });
  await op.rendered("paper", "a");
  await s.device.wake();
  s.frames().clients.pause("paper", true);
  await s.clock.advance(Date.parse("2026-12-10T18:59:30Z") - s.clock.now());
  const morning = Date.parse("2026-12-11T06:00:00Z");
  await s.patch({ brightness: 1.1 });
  await op.rendered("paper", "a");
  assert.equal((await s.device.wake()).status, 200);
  assert.ok(Number(op.client("paper").nextFetchAt) >= morning, "the 46 s transfer and draw cross 23:00");
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  await op.jobs.clear();
  let attempts = 0;
  const render = s.render.renderSpectra;
  s.render.renderSpectra = async () => {
    attempts++;
    throw Object.assign(new Error("busy"), { code: "POOL_UNAVAILABLE" });
  };
  await s.clock.advance(Date.parse("2026-12-10T21:59:30Z") - s.clock.now());
  await s.device.probe();
  const probes = attempts;
  assert.equal((await s.device.real()).status, 304);
  assert.equal(attempts, probes, "no render on the confirming leg");
  assert.equal(s.device.sleep, 28830);
  assert.equal(op.client("paper").nextFetchAt, morning);
  await s.patch({ brightness: 1.2 });
  await s.clock.advance(90_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.ok(attempts > probes, "a pending page change still tries");
  assert.equal(op.client("paper").nextFetchAt, morning);
  assert.equal(op.retrySeconds("paper", 0), 60, "job backoff is independent");
  await s.clock.advance(morning - s.clock.now());
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 60, "by day the outstanding change is asked for again in a minute, paused or not");
  s.render.renderSpectra = render;
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.device.sleep, 10800, "nothing outstanding: a full interval");
});

test("OpenPaper pause: a 24-hour alarm stays outside the night when the clocks go back", async (t) => {
  const s = await stack(t, "2026-10-24T05:30:00Z"); // 07:30 Vienna, 24 hours later is 06:30
  await s.patch({ interval_min: 1440 });
  s.frames().clients.pause("paper", true);
  await s.device.wake();
  const wake = Number(s.frames().openpaper.client("paper").nextFetchAt);
  assert.ok(wake < Date.parse("2026-10-24T21:00:00Z"), "07:00 after the change is outside the firmware's 24-hour limit");
  assert.ok(wake >= Date.parse("2026-10-24T20:59:00Z"));
});

test("OpenPaper v3: first Natural fetch takes the single worker from a foreground Feedback preview, which resumes", async (t) => {
  const clock = systemClock();
  const s = await stack(t, undefined, clock);
  const op = s.frames().openpaper;
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  await s.patch({ look: "natural", night: null });
  const file = join(s.dir, "pairing.png");
  await sharp({ create: { width: 80, height: 120, channels: 3, background: "#d2a381" } }).png().toFile(file);
  s.photos[0].file = file;
  const pool = new RenderPool({ clock, logger: quiet });
  s.render.renderSpectra = pool.renderSpectra.bind(pool);
  const preview = Promise.allSettled([op.preview("paper")]);
  try {
    await waitFor(() => pool.active && pool.pending.get(pool.active)?.control?.research);
    const first = pool.active;
    const worker = pool.worker;
    const start = clock.now();
    const wake = s.device.wake();
    await waitFor(() => pool.worker !== worker || pool.pending.size > 1, "delivery reached the worker queue");
    assert.notEqual(pool.worker, worker, "foreground Feedback yielded to the frame");
    assert.equal((await wake).status, 200);
    assert.ok(clock.now() - start < 5500, "both legs finish within the fast grace on loopback");
    assert.deepEqual([s.device.draws, s.device.sleep], [1, 60]);
    assert.equal(s.current()?.renderKey, op.request("paper", "a", false, true).key);
    await waitFor(() => pool.active === first, "preview resumed after JJN");
    const [result] = await preview;
    if (result.status === "rejected") throw result.reason;
    assert.equal((await sharp(result.value).metadata()).format, "png");
    assert.ok(op.cache.entries.has(op.key("paper", "a")), "Feedback finished");
    assert.equal(op.jobs.failures.size, 0);
    // A changed battery reading identifies the next timer on this real clock.
    assert.equal((await s.device.wake({ headers: { "X-OpenPaper-Battery-Millivolts": "4799" } })).status, 200);
    assert.deepEqual([s.current()?.guid, s.current()?.renderKey, s.device.draws], ["a", op.key("paper", "a"), 2]);
  } finally {
    await pool.stop();
    await preview;
  }
});

/** @param {Awaited<ReturnType<typeof stack>>} s @param {boolean} [legacyNatural] */
export async function upgradeCaptions(s, legacyNatural = false) {
  await s.frames().stop();
  const stored = await s.disk();
  delete stored.clients.paper.settings.caption_font;
  delete stored.clients.paper.settings.caption_edge;
  if (legacyNatural) delete stored.clients.paper.presetsRev;
  await writeFile(join(s.dir, "clients.json"), JSON.stringify(stored));
  await s.restart();
}

for (const date of ["month", "off"])
  for (const forced of [false, true])
    test(`OpenPaper caption: one button across upgrade, date ${date}, validator ${!forced}`, async (t) => {
      const s = await stack(t);
      await s.patch({ date, caption_font: "classic" });
      await s.device.wake();
      await s.clock.advance(60_000);
      const button = { wake: "button", forced };
      await s.device.probe(button);
      assert.equal((await s.device.real({ ...button, failDownload: true })).failed, true);
      assert.equal(s.current()?.guid, "b");
      const since = s.current()?.since;
      await upgradeCaptions(s);
      await s.clock.advance(8000); // Outside the probe window, inside the real retry window.
      assert.equal((await s.device.real(button)).status, 200);
      assert.equal(s.device.etag, s.current()?.etag, "the real leg received the committed picture");
      assert.deepEqual([s.current()?.guid, s.current()?.since], ["b", since]);
      assert.equal(s.current()?.renderKey, s.frames().openpaper.key("paper", "b"));
    });

for (const classic of [false, true])
  test(`OpenPaper caption: inactive Edge preserves the panel and a pending button, Classic ${classic}`, async (t) => {
    const s = await stack(t);
    await s.patch(classic ? { caption_font: "classic" } : { date: "off", number: "off" });
    await s.device.wake();
    const op = s.frames().openpaper;
    const c = op.client("paper");
    const revision = c.pictureRevision;
    const tag = s.device.etag;
    await s.patch({ caption_edge: "shadow" });
    await s.clock.advance(60_000);
    assert.deepEqual([(await s.device.wake()).status, s.device.etag, c.pictureRevision], [304, tag, revision]);
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await op.jobs.clear("b");
    const original = s.render.renderSpectra;
    s.render.renderSpectra = async () => { throw Object.assign(new Error("busy"), { code: "POOL_UNAVAILABLE" }); };
    await s.device.wake({ wake: "button" });
    assert.equal(c.retryButton, true);
    await s.patch({ caption_edge: "none", ...(!classic ? { caption_font: "small" } : {}) });
    assert.equal(c.retryButton, true);
    s.render.renderSpectra = original;
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.guid, "b");
    assert.equal(s.device.draws, 2);
  });

for (const mode of [false, true]) {
  test(`OpenPaper caption: migration starts slow Feedback before the first minute, test mode ${mode}`, async (t) => {
    const s = await stack(t);
    await s.patch({ look: "natural", caption_font: "classic" });
    if (mode) await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
    await s.frames().openpaper.rendered("paper", "a");
    await s.device.wake();
    const render = s.render.renderSpectra;
    let started = false;
    s.render.renderSpectra = async (file, options) => {
      if (options.caption_font === "tiny" && options.dither === "feedback") {
        assert.equal(file, "a", "only the picture due now gets priority");
        started = true;
        await s.clock.sleep(28_000);
      }
      return render(file, options);
    };
    await upgradeCaptions(s);
    const op = s.frames().openpaper;
    await waitFor(() => started, "migration queues Feedback at startup");
    await s.clock.advance(60_000);
    await waitFor(() => !op.jobs.pending.size);
    s.render.renderSpectra = render;
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.renderKey, op.key("paper", "a"));
    assert.equal((await s.device.wake()).status, 304);
  });

  test(`OpenPaper caption: a direction card has no letters to migrate, test mode ${mode}`, async (t) => {
    const s = await stack(t);
    await s.patch({ caption_font: "classic" });
    if (mode) await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
    await s.call("POST", "/api/v2/frames/clients/paper/test-card");
    await s.device.wake();
    const tag = s.device.etag;
    const rev = s.frames().openpaper.client("paper").pictureRevision;
    await upgradeCaptions(s);
    await s.clock.advance(60_000);
    assert.deepEqual([(await s.device.wake()).status, s.device.etag, s.frames().openpaper.client("paper").pictureRevision], [304, tag, rev]);
    assert.equal(s.device.draws, 1);
  });
}

test("OpenPaper caption: migrate comparison labels with date and number off on an acknowledged test timer", async (t) => {
  const s = await stack(t);
  await s.patch({ date: "off", number: "off", caption_font: "classic" });
  await s.call("POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true });
  await s.call("POST", "/api/v2/frames/clients/paper/comparison-card");
  await s.device.wake();
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  const old = s.device.etag;
  await upgradeCaptions(s);
  await s.frames().openpaper.rendered("paper", "a", true);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.notEqual(s.device.etag, old);
  assert.equal((await s.device.wake()).status, 304);
});

test("OpenPaper pause: a new orientation match leaves the fallback photo in place until navigation, hiding or removal", async (t) => {
  const s = await stack(t);
  for (const p of s.photos) p.width = 60;
  await s.patch({ match_orientation: true });
  await s.device.wake();
  const op = s.frames().openpaper;
  const since = s.current()?.since;
  s.frames().clients.pause("paper", true);
  s.photos.push({ ...s.photos[0], guid: "e", file: "e", taken: "2026-01-05", width: 20 });
  await s.clock.advance(60_000);
  assert.deepEqual(op.photos("paper").map(p => p.guid), ["e"]);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.requests.at(-2)?.response.get("etag"), s.device.etag, "probe also holds A");
  await s.patch({ brightness: 1.1 });
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([s.current()?.guid, s.current()?.since], ["a", since], "manual render still targets A");
  assert.equal((await s.device.wake({ wake: "button" })).status, 200);
  assert.equal(s.current()?.guid, "e");
  s.photos.pop();
  await s.clock.advance(60_000);
  await s.device.wake();
  assert.equal(s.current()?.guid, "a", "removed photo cannot be held");
  s.frames().clients.hide("paper", "A", "all");
  await s.clock.advance(60_000);
  await s.device.wake();
  assert.equal(s.current()?.guid, "b", "hidden photo cannot be held");
});

test("OpenPaper: Undo of a hidden photo that was chosen to come next gives the choice back, also when the slideshow went on by itself meanwhile (PIXD-212)", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 60, night: null, order: "date" });
  await s.device.wake();
  const set = (/** @type {any} */ body) => s.call("POST", "/api/v2/frames/hidden/set", body);
  const next = () => s.frames().clients.get("paper").playlist.next ?? null;
  assert.equal(s.current()?.guid, "a");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" });
  assert.equal((await set({ step: "slip-0001", changes: [{ hide: true, frames: "all", photos: ["c"] }] })).status, 200);
  assert.equal(next(), null);
  await s.clock.advance(3600_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "b", "the slideshow went on");
  await set({ step: "undo-0001", undo: "slip-0001" });
  assert.equal(next(), "c");
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, "c");
});

test("OpenPaper preset: partial legacy looks and explicit methods inherit calibrated preparation", async (t) => {
  const s = await stack(t);
  await s.frames().stop();
  const disk = await s.disk();
  const raw = disk.clients.paper;
  delete raw.presetsRev;
  raw.settings = { look: "vivid" };
  disk.clients.floyd = { ...raw, settings: { dither: "floyd-steinberg" } };
  disk.clients.natural = { ...raw, settings: { look: "natural" } };
  await writeFile(join(s.dir, "clients.json"), JSON.stringify(disk));
  await s.restart();
  for (const [name, method, preparation] of [
    ["paper", "jarvis-judice-ninke", "calibrated"],
    ["floyd", "floyd-steinberg", "calibrated"],
    ["natural", "feedback", "mixtures"],
  ]) {
    const { dither, prepare } = s.frames().clients.get(name).settings;
    assert.deepEqual([dither, prepare], [method, preparation], name);
  }
});

test("OpenPaper preset: a Vivid frame warms its current Natural override after the startup delay", async (t) => {
  const s = await stack(t);
  await s.patch({ look: "vivid" });
  await s.call("PATCH", "/api/v2/frames/clients/paper/photos/a/look", { look: "natural" });
  const before = s.frames().openpaper;
  await before.rendered("paper", "a");
  await s.device.wake();
  await waitFor(() => !before.jobs.pending.size);
  await before.jobs.clear();
  await s.restart();
  const op = s.frames().openpaper;
  await waitFor(() => op.cache.entries.has(op.key("paper", "b")));
  await s.clock.advance(119999);
  assert.ok(!op.cache.entries.has(op.key("paper", "a")));
  await s.clock.advance(1);
  await waitFor(() => op.cache.entries.has(op.key("paper", "a")), "override warmed without a device request");
});

test("OpenPaper pause: a repeated 200 downloads without drawing, its alarm still skips night", async (t) => {
  const s = await stack(t, "2026-12-10T18:00:00Z");
  const op = s.frames().openpaper;
  await s.device.wake();
  s.frames().clients.pause("paper", true);
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  await op.jobs.clear("b");
  s.render.renderSpectra = async () => { throw Object.assign(new Error("busy"), { code: "POOL_UNAVAILABLE" }); };
  // The step is owed, so the frame asks again after a minute (as without
  // pause). 22:58:51 in Vienna. The write alone reaches 22:59:59.
  // The download alone reaches exactly 23:00.
  const at = Date.parse("2026-12-10T21:58:51Z");
  await s.clock.advance(at - s.clock.now());
  const tag = s.device.etag;
  const result = await s.device.wake({ wake: "button" });
  assert.deepEqual([result.status, s.device.etag, s.device.draws, s.clock.now() - at], [200, tag, 1, BODY_TRANSFER_MS]);
  const alarm = s.clock.now() + s.device.sleep * 1000;
  assert.ok(alarm >= Date.parse("2026-12-11T06:00:00Z"), "the nine-second body crosses 23:00");
  assert.equal((await s.disk()).clients.paper.nextFetchAt, alarm);
  assert.equal(op.client("paper").retryButton, true);
});

for (const changed of [true, false])
  test(`OpenPaper pause: the last write crosses the night boundary, changed ${changed}`, async (t) => {
    const s = await stack(t, "2026-12-10T18:00:00Z");
    await s.device.wake();
    const clients = s.frames().clients;
    clients.pause("paper", true);
    if (changed) await s.patch({ brightness: 1.1 });
    const transfer = changed ? TRANSFER_DRAW_MS : 0;
    const at = Date.parse("2026-12-10T18:59:59Z") - transfer;
    await s.clock.advance(at - s.clock.now());
    const save = clients.save.bind(clients);
    let delayed = false;
    clients.save = async () => {
      if (!delayed && clients.get("paper").wake?.real?.at === at) {
        delayed = true;
        await s.clock.advance(2000);
      }
      await save();
    };
    const result = await s.device.wake();
    clients.save = save;
    assert.equal(delayed, true);
    assert.equal(result.status, changed ? 200 : 304);
    const morning = Date.parse("2026-12-11T06:00:00Z");
    assert.ok(at + 2000 + transfer + 1000 * s.device.sleep >= morning, "the alarm runs from the response");
    assert.ok((await s.disk()).clients.paper.nextFetchAt >= morning);
  });

wakeMatrix.push({ name: "changing inactive Edge during the real button render preserves the wake", async run(s) {
  const op = s.frames().openpaper;
  await s.patch({ orientation: "auto", date: "off", number: "off" });
  await s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } });
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  await op.jobs.clear("b");
  await s.clock.advance(60_000);
  const button = { wake: "button", headers: { "X-OpenPaper-Orientation": "2" } };
  await s.device.probe(button); // sensor 3, the real leg needs the other shape
  const render = s.render.renderSpectra;
  const gate = Promise.withResolvers();
  let started = false;
  s.render.renderSpectra = async (file, options) => {
    started = file === "b" && options.orientation === 90;
    await gate.promise;
    return render(file, options);
  };
  const real = s.device.real(button);
  try {
    await waitFor(() => started, "real button render started");
    const key = op.key("paper", "b");
    const rev = op.client("paper").pictureRevision;
    assert.equal((await s.patch({ caption_edge: "shadow" })).status, 200);
    assert.deepEqual([op.key("paper", "b"), op.client("paper").pictureRevision], [key, rev]);
  } finally {
    gate.resolve(undefined);
  }
  assert.equal((await real).status, 200);
  assert.deepEqual([s.current()?.guid, s.device.draws, s.current()?.etag], ["b", 2, s.device.etag]);
  assert.equal(op.client("paper").wake?.offered?.guid, "b", "the wake holds its answer for a retry");
  s.frames().clients.pause("paper", true);
  return { guid: "b", status: 304, headers: button.headers };
} });

test("OpenPaper pause: a paused first direction card can use calibrated inks while Feedback is cold", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  s.frames().clients.pause("paper", true);
  await s.patch({ look: "natural" });
  const gate = Promise.withResolvers();
  const render = s.render.renderSpectraCard;
  let cold = false;
  s.render.renderSpectraCard = async (options) => {
    if (options?.dither === "feedback") {
      cold = true;
      await gate.promise;
    }
    return render(options);
  };
  try {
    await s.call("POST", "/api/v2/frames/clients/paper/test-card");
    await waitFor(() => cold);
    const rendered = op.rendered.bind(op);
    let attempts = 0;
    op.rendered = (...args) => {
      attempts++;
      return rendered(...args);
    };
    const wake = s.device.wake();
    for (let leg = 1; leg <= 2; leg++) {
      await waitFor(() => attempts >= leg);
      await s.clock.advance(151);
    }
    const reply = await wake;
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, cardTemplate);
    assert.equal(op.client("paper").lastPicture?.key, op.request("paper", "test-card", true, true).key);
    assert.equal(s.current() ?? null, null);
  } finally {
    gate.resolve(undefined);
  }
});

test("OpenPaper pause: a waiting BMP gets a bounded retry even on a paused frame, outside night", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  s.frames().clients.pause("paper", true);
  op.prewarm = () => {};
  await s.patch({ look: "natural" });
  s.render.renderSpectraCard = async () => { throw Object.assign(new Error("busy"), { code: "POOL_UNAVAILABLE" }); };
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  for (const [at, seconds] of [["2026-12-10T09:05:00Z", 60], ["2026-12-10T21:59:30Z", 28830]]) {
    await s.clock.advance(Date.parse(String(at)) - s.clock.now());
    for (const leg of ["probe", "real"]) {
      const landscape = leg === "probe";
      await s.patch({ orientation: landscape ? 90 : 0 });
      const r = await s.call("GET", s.credentials.path, undefined, s.device.headers());
      assert.deepEqual([r.status, r.body.length, Number(r.headers.get("x-openpaper-sleep-seconds"))],
        [200, cardTemplate.length, seconds], leg);
      readOpenPaperBmp(r.body);
      assert.ok(waitingBmp(r.body, landscape));
    }
    assert.equal(op.client("paper").lastPicture ?? null, null);
  }
});

test("OpenPaper pause: a confirmed timer follows Auto when the sensor changes shape", async (t) => {
  const s = await stack(t);
  await s.patch({ orientation: "auto" });
  await s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } });
  s.frames().clients.pause("paper", true);
  const since = s.current()?.since;
  await s.clock.advance(60_000);
  const landscape = { headers: { "X-OpenPaper-Orientation": "2" } };
  assert.equal((await s.device.wake(landscape)).status, 200);
  assert.deepEqual([s.current()?.guid, s.current()?.since, s.device.draws], ["a", since, 2]);
  assert.equal(s.current()?.renderKey, s.frames().openpaper.key("paper", "a"));
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake(landscape)).status, 304);
});

test("OpenPaper pause: admin Retry replaces three-failure JJN with the recovered Feedback render once", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  const clients = s.frames().clients;
  clients.pause("paper", true);
  clients.update("paper", { settings: { look: "natural" } });
  const wanted = op.key("paper", "a");
  op.jobs.failures.set(wanted, { guid: "a", count: 3, last: s.clock.now(), kind: "photo" });
  await s.device.wake();
  assert.equal(s.current()?.renderKey, op.request("paper", "a", false, true).key);
  await s.frames().renders.retry(wanted);
  await waitFor(() => op.cache.entries.has(wanted));
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.renderKey, wanted);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.draws, 2);
});

test("OpenPaper caption: migration warms B for the scheduled acknowledged timer a minute after restart", async (t) => {
  const s = await stack(t);
  s.photos.splice(2); // Only A and B, both with the full cold-render delay.
  await s.patch({ look: "natural", caption_font: "classic", night: null });
  await s.frames().openpaper.rendered("paper", "a");
  await s.device.wake();
  const at = Number(s.frames().openpaper.client("paper").nextFetchAt);
  await s.clock.advance(at - 60_000 - s.clock.now());
  const render = s.render.renderSpectra;
  const started = /** @type {string[]} */ ([]);
  s.render.renderSpectra = async (file, options) => {
    if (options.caption_font === "tiny" && options.dither === "feedback") {
      started.push(file);
      await s.clock.sleep(28_000);
    }
    return render(file, options);
  };
  await upgradeCaptions(s);
  const op = s.frames().openpaper;
  await waitFor(() => started.length);
  await s.clock.advance(60_000);
  await waitFor(() => !op.jobs.pending.size);
  assert.deepEqual(started, ["b"], "the due successor is the migration priority");
  assert.equal(s.clock.now(), at);
  assert.ok(op.cache.entries.has(op.key("paper", "b")));
  const probe = s.device.probe();
  await waitFor(() => started.includes("a"), "the unconditional leg still asks for A");
  await s.clock.advance(151);
  await probe;
  assert.equal(s.current()?.guid, "a", "probe never advances");
  const reply = await s.device.real();
  assert.equal(reply.status, 200);
  assert.deepEqual([s.current()?.guid, s.current()?.renderKey], ["b", op.key("paper", "b")]);
  await s.clock.advance(28_000);
});

for (const forced of [false, true])
  test(`OpenPaper caption: an album insertion cannot redirect the offered button retry, validator ${!forced}`, async (t) => {
    const s = await stack(t);
    await s.patch({ caption_font: "classic" });
    await s.device.wake();
    await s.clock.advance(60_000);
    const button = { wake: "button", forced };
    await s.device.probe(button);
    assert.equal((await s.device.real({ ...button, failDownload: true })).failed, true);
    assert.equal(s.current()?.guid, "b");
    const since = s.current()?.since;
    s.photos.push({ ...s.photos[0], guid: "x", file: "x", taken: "2026-01-01T12:00" });
    await upgradeCaptions(s);
    await s.clock.advance(8500);
    assert.equal((await s.device.real(button)).status, 200);
    assert.deepEqual([s.current()?.guid, s.current()?.since, s.current()?.etag], ["b", since, s.device.etag]);
    const op = s.frames().openpaper;
    assert.equal(s.current()?.renderKey, op.key("paper", "b"));
    assert.deepEqual(op.client("paper").playlist.handed.map(p => p.guid), ["b"]);
    assert.equal(op.plan("paper").items[0].guid, "c");
  });

test("OpenPaper pause: a retry keeps the offered fallback photo when the first matching photo arrives", async (t) => {
  const s = await stack(t);
  for (const p of s.photos) p.width = 60;
  await s.patch({ match_orientation: true, caption_font: "classic" });
  await s.device.wake();
  s.frames().clients.pause("paper", true);
  const button = { wake: "button" };
  await s.device.probe(button);
  assert.equal((await s.device.real({ ...button, failDownload: true })).failed, true);
  const since = s.current()?.since;
  assert.equal(s.current()?.guid, "b");
  s.photos.push({ ...s.photos[0], guid: "e", file: "e", taken: "2026-01-05", width: 20 });
  await upgradeCaptions(s);
  await s.clock.advance(8500);
  assert.equal((await s.device.real(button)).status, 200);
  assert.deepEqual([s.current()?.guid, s.current()?.since], ["b", since]);
  assert.equal(s.frames().openpaper.plan("paper").items[0].guid, "e");
});

test("OpenPaper pause: samples and comparison use the held photo after a new orientation match", async (t) => {
  const s = await stack(t);
  for (const p of s.photos) p.width = 60;
  await s.patch({ match_orientation: true });
  await s.device.wake();
  s.frames().clients.pause("paper", true);
  // B was selectable when queued but no longer matches at the next sync.
  s.frames().openpaper.choose("paper", { photo: "b" });
  s.photos.push({ ...s.photos[0], guid: "e", file: "e", taken: "2026-01-05", width: 20 });
  const samples = await s.frames().renders.samples("paper");
  const response = await s.call("POST", "/api/v2/frames/clients/paper/comparison-card");
  assert.deepEqual([response.status, samples.guid, s.frames().renders.comparison("paper")?.guid], [200, "a", "a"]);
  assert.deepEqual(s.frames().openpaper.photos("paper").map(p => p.guid), ["e"]);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.frames().renders.comparison("paper")?.offered, true);
});

test("OpenPaper pause: an evicted timer probe never starts urgent work, a real leg needing bytes still can", async (t) => {
  const s = await stack(t);
  const op = s.frames().openpaper;
  await s.patch({ look: "natural" });
  await op.rendered("paper", "a");
  await s.device.wake();
  s.frames().clients.pause("paper", true);
  await waitFor(() => !op.jobs.pending.size);
  op.prewarm = () => {};
  await op.jobs.clear();
  await s.clock.advance(60_000);
  const calls = s.render.calls;
  const probe = await s.device.probe();
  assert.equal(s.render.calls, calls, "no discarded JJN or Feedback");
  assert.equal(probe.status, 200);
  assert.notEqual(probe.headers.get("etag"), s.device.etag, "the waiting BMP has its own validators");
  assert.equal(probe.headers.get("last-modified"), new Date(1000).toUTCString());
  assert.equal(probe.headers.get("x-openpaper-sleep-seconds"), "60");
  assert.equal((await s.device.real()).status, 304);
  assert.equal(s.device.sleep, 10800, "only the real leg confirms it has a picture");
  assert.equal(s.render.calls, calls);
  s.frames().clients.openPaperTestMode("paper", true);
  await s.clock.advance(60_000);
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.render.calls, calls, "paused in test mode too");
  await s.clock.advance(60_000);
  s.device.error();
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.render.calls, calls + 1);
  assert.equal(s.current()?.renderKey, op.request("paper", "a", false, true).key);
});

const paperPath = "/api/v2/frames/clients/paper";
const busy = () => Object.assign(new Error("worker busy"), { code: "POOL_UNAVAILABLE" });

/** @param {WakeStack} s */
async function fallbackFrame(s) {
  for (const p of s.photos) p.width = 60;
  await s.patch({ match_orientation: true, look: "natural" });
  await s.frames().openpaper.rendered("paper", "a");
  await s.device.wake();
  s.frames().clients.pause("paper", true);
  await s.clock.advance(60_000);
  return () => s.photos.push({ ...s.photos[0], guid: "e", file: "e", width: 20, taken: "2026-01-05" });
}

for (const exit of ["resume", "lost validator", "hide", "remove", "different source"])
  wakeMatrix.push({
    name: `comparison of the fallback, ${exit}`,
    async run(s) {
      const match = await fallbackFrame(s);
      const source = exit === "different source" ? "b" : "a";
      if (source === "a") match();
      else await s.call("POST", paperPath + "/next", { photo: source });
      assert.equal((await s.frames().renders.samples("paper")).guid, source);
      assert.equal((await s.call("POST", paperPath + "/comparison-card")).status, 200);
      await s.frames().openpaper.rendered("paper", source, true);
      assert.equal((await s.device.wake()).status, 200);
      const tag = s.device.etag;
      const before = structuredClone(s.current());
      if (source === "b") match();
      await s.call("POST", paperPath + "/commands", { name: "resume" });
      await s.restart();
      await s.clock.advance(60_000);
      if (exit === "lost validator") s.device.error();
      const lost = exit === "hide" || exit === "remove";
      if (exit === "hide") s.frames().clients.hide("paper", "A", "device");
      if (exit === "remove") s.photos.shift();
      if (lost) await s.frames().openpaper.rendered("paper", "e");
      const reply = await s.device.wake();
      assert.equal(reply.status, lost || exit === "lost validator" ? 200 : 304);
      if (lost) {
        assert.equal(s.frames().renders.comparison("paper"), null);
        assert.equal(s.current()?.guid, "e");
        return { guid: "e", status: 304 };
      }
      assert.equal(s.device.etag, tag);
      assert.deepEqual(s.current(), before);
      assert.equal(s.frames().renders.comparison("paper")?.guid, source);
      return { guid: "a", status: 304, check() {
        assert.equal(s.frames().renders.comparison("paper")?.offered, true);
        assert.equal(s.device.etag, tag);
        if (source === "b")
          assert.equal(s.frames().clients.view("paper").pictureActions?.find(a => a.kind === "Choose photo")?.status, "pending");
      } };
    },
  });

for (const change of ["Inkplate hide", "filtered choice", "both", "new variant", "comparison"]) {
  wakeMatrix.push({
    name: `evicted paused Natural, ${change}`,
    async run(s) {
      const match = await fallbackFrame(s);
      const op = s.frames().openpaper;
      const { clients } = s.frames();
      const queued = change !== "Inkplate hide";
      if (queued) await s.call("POST", paperPath + "/next", { photo: "b" });
      match();
      if (change === "Inkplate hide" || change === "both") {
        clients.requestPairing("inkplate6", "offline-fixture-pairing-123456", { type: "inkplate", code: "123456" });
        clients.acceptPairing("inkplate6", "123456");
        clients.hide("inkplate6", "C", "device");
        assert.equal(clients.hiddenFor("paper").size, 0);
      }
      if (change === "comparison") {
        await s.call("POST", paperPath + "/comparison-card");
        await op.rendered("paper", "a", true);
        await s.device.wake();
        await s.clock.advance(60_000);
      }
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear();
      const rendered = op.rendered.bind(op);
      let attempts = 0;
      // The fetch's own calls alone: looking ahead, begun before this and still reading the photos' sizes, may ask too.
      op.rendered = async (/** @type {any[]} */ ...args) => { if (args[5]?.reason === "fetch") attempts++; throw busy(); };
      if (change === "new variant") await s.patch({ brightness: 1.1 });
      const before = playback(s);
      const probe = await s.device.probe();
      const duringProbe = attempts;
      assert.deepEqual(playback(s), before);
      op.rendered = rendered;
      const modified = change === "new variant";
      if (modified) await op.rendered("paper", "a");
      const real = await s.device.real();
      assert.equal(real.status, modified ? 200 : 304);
      assert.equal(s.device.sleep, 10800);
      assert.equal(s.current()?.guid, "a");
      const choice = () => s.frames().clients.view("paper").pictureActions?.find(a => a.kind === "Choose photo");
      if (queued) {
        assert.equal(choice()?.status, "pending");
        assert.equal(choice()?.sentAt, null);
        assert.equal((await s.disk()).clients.paper.playlist.next, "b");
      }
      assert.deepEqual([probe.status, duringProbe], [200, 0], "no render on the discarded leg");
      await s.restart();
      if (!queued || change === "comparison") return { guid: "a", status: 304, check() {
        if (queued) assert.equal(choice()?.status, "pending");
      } };
      s.photos.pop();
      await s.frames().openpaper.rendered("paper", "b");
      return { guid: "b", status: 200, async check() {
        assert.equal(choice()?.status, "sent");
        assert.equal(s.frames().clients.get("paper").playlist.next, null);
        await s.clock.advance(60_000);
        assert.equal((await s.device.wake()).status, 304);
        assert.equal(choice()?.status, "delivered");
      } };
    },
  });
}

for (const offer of ["Classic migration", "emergency JJN", "warm migration", "preset migration", "other frame hide"])
  for (const forced of [false, true])
    wakeMatrix.push({
      name: `failed button body, ${offer}, validator ${!forced}`,
      async run(s) {
        const op = s.frames().openpaper;
        const legacy = offer === "preset migration";
        await s.patch({ caption_font: "classic", look: "natural", date: "month",
          ...(legacy ? { dither: "jarvis-judice-ninke", prepare: "calibrated" } : {}) });
        await op.rendered("paper", "a");
        await s.device.wake();
        s.frames().clients.pause("paper", true);
        await s.clock.advance(60_000);
        await waitFor(() => !op.jobs.pending.size);
        const render = s.render.renderSpectra;
        const emergency = offer === "emergency JJN";
        const migrate = offer.endsWith("migration");
        const cold = emergency || offer === "Classic migration";
        if (emergency) await op.jobs.clear();
        else await op.rendered("paper", "b");
        if (cold) s.render.renderSpectra = async (file, options) => {
          if (options.dither === "feedback") throw busy();
          return render(file, options);
        };
        const button = { wake: "button", forced };
        await s.device.probe(button);
        const failed = await s.device.real({ ...button, failDownload: true });
        assert.ok(failed.retryable);
        const committed = structuredClone(s.current());
        assert.equal(committed?.guid, "b");
        assert.equal(!!op.client("paper").lastPicture?.upgrade, emergency);
        s.photos.push({ ...s.photos[0], guid: "x", file: "x", taken: "2026-01-01T12:00" });
        if (offer === "other frame hide") s.frames().clients.hide("inkplate6", "C", "device");
        if (migrate) await upgradeCaptions(s, legacy);
        else await s.restart();
        const live = s.frames().openpaper;
        assert.equal(live.client("paper").settings.dither, "feedback");
        if (!cold) await live.rendered("paper", "b");
        await s.clock.advance(8500);
        const repeated = await s.device.real(button);
        assert.equal(repeated.status, 200);
        assert.deepEqual([s.current()?.guid, s.current()?.since], ["b", committed?.since]);
        assert.equal(s.device.etag, s.current()?.etag);
        if (cold) assert.equal(s.device.etag, committed?.etag);
        const debt = (await s.disk()).clients.paper.retryButton;
        s.render.renderSpectra = render;
        await live.rendered("paper", "b");
        return { guid: "b", status: cold ? 200 : 304, check() {
          assert.equal(debt, false, "the committed successor cannot re-arm a button");
          assert.equal(s.current()?.renderKey, live.key("paper", "b"));
          assert.equal(s.current()?.since, committed?.since, "an upgrade while paused keeps the original schedule");
          assert.equal(live.plan("paper").items[0].guid, "c");
        } };
      },
    });

for (const classic of [true, false])
  wakeMatrix.push({
    name: `uncommitted cold button, inactive Edge, Classic ${classic}`,
    start: "2026-12-10T18:00:00Z",
    async run(s) {
      await s.patch(classic ? { caption_font: "classic" } : { date: "off", number: "off" });
      const op = s.frames().openpaper;
      assert.equal(op.key("paper", "a"), classic
        ? "11e5e6f30a98c58c5e53a54e64f33a43f752e8bcd4bdbbe9be44ea20a88f5c1a"
        : "55fb9695d012a69f588396b3813a21efb0ce3aa61d86395f9b240169eca3e0d0");
      await s.device.wake();
      s.frames().clients.pause("paper", true);
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear("b");
      const render = s.render.renderSpectra;
      s.render.renderSpectra = async () => { throw busy(); };
      // 22:58:51 Vienna. Only the repeated body's nine seconds cross
      // into night. The eight-second write allowance alone falls short.
      await s.clock.advance(Date.parse("2026-12-10T21:58:51Z") - s.clock.now());
      const tag = s.device.etag;
      const repeat = await s.device.wake({ wake: "button" });
      assert.deepEqual([repeat.status, s.device.draws, s.device.etag, op.client("paper").retryButton], [200, 1, tag, true]);
      assert.ok(s.clock.now() + s.device.sleep * 1000 >= Date.parse("2026-12-11T06:00:00Z"));
      await s.patch({ caption_edge: "shadow" });
      s.render.renderSpectra = render;
      await s.restart();
      assert.equal(s.frames().clients.get("paper").retryButton, true);
      return { guid: "b", status: 200 };
    },
  });

for (const [label, start, night] of /** @type {const} */ ([
  ["spring gap", "2026-03-28T01:15:00Z", { start: "03:00", end: "02:00" }],
  ["autumn overlap", "2026-10-24T05:30:00Z", { start: "23:00", end: "07:00" }],
  ["night during transfer", "2026-12-10T18:59:13Z", { start: "23:00", end: "07:00" }],
  ["night during save", "2026-12-10T18:59:59Z", { start: "23:00", end: "07:00" }],
])) wakeMatrix.push({
  name: `alarm across ${label}`, start,
  async run(s) {
    await s.patch({ interval_min: label.startsWith("night") ? 180 : 1440, night });
    s.frames().clients.pause("paper", true);
    const at = s.clock.now();
    const real = await s.device.wake();
    assert.equal(real.status, 200);
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" });
    for (const ms of [0, BODY_TRANSFER_MS, TRANSFER_DRAW_MS, TRANSFER_DRAW_MS + 8000]) {
      const local = clock.format(at + s.device.sleep * 1000 + ms);
      assert.ok(local >= night.end && local < night.start, `${local} is inside night`);
    }
    return { guid: "a", status: 304, check() {
      if (label === "spring gap") assert.ok(s.logs.some(message => /no safe.*alarm/i.test(message)), "the next 24 h have no daylight slot");
    } };
  },
});

for (const kind of ["test-card", "comparison-card", "due photo", "paused photo", "test mode"])
  wakeMatrix.push({
    name: `legacy caption migration, ${kind}`,
    async run(s) {
      const card = kind.endsWith("card");
      const due = kind === "due photo";
      const comparison = kind === "comparison-card";
      await s.patch({ look: "natural", caption_font: "classic", night: null, ...(card ? { date: "off", number: "off" } : {}) });
      if (card) await s.call("POST", paperPath + "/" + kind);
      if (comparison || kind === "test mode") await s.call("POST", paperPath + "/test-mode", { enabled: true });
      if (kind === "paused photo") s.frames().clients.pause("paper", true);
      const target = kind === "test-card" ? "test-card" : "a";
      await s.frames().openpaper.rendered("paper", target, card);
      await s.device.wake();
      const old = s.device.etag;
      const at = Number(s.frames().clients.get("paper").nextFetchAt);
      if (due) await s.clock.advance(at - 60_000 - s.clock.now());
      await upgradeCaptions(s);
      const op = s.frames().openpaper;
      const guid = due ? "b" : target;
      const key = op.request("paper", guid, card).key;
      await waitFor(() => op.cache.entries.has(key), "startup warmed the expected offer");
      await s.clock.advance(60_000);
      const reply = await s.device.wake();
      assert.equal(reply.status, kind === "test-card" ? 304 : 200);
      assert.equal(old === s.device.etag, kind === "test-card");
      assert.equal(op.client("paper").lastPicture?.key, key);
      return { guid: card ? null : due ? "c" : "a", status: due ? 200 : 304 };
    },
  });

for (const first of ["photo", "direction", "pool full", "failed Feedback"])
  wakeMatrix.push({
    name: `first paused Natural, ${first}`,
    async run(s) {
      const op = s.frames().openpaper;
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear();
      s.frames().clients.pause("paper", true);
      await s.patch({ look: "natural" });
      const card = first === "direction" || first === "pool full";
      if (card) await s.call("POST", paperPath + "/test-card");
      const guid = card ? "test-card" : "a";
      const key = op.request("paper", guid, card).key;
      if (first === "pool full") {
        const render = s.render.renderSpectraCard;
        s.render.renderSpectraCard = async () => { throw busy(); };
        assert.equal((await s.device.wake()).status, 200);
        assert.deepEqual([s.device.requests.at(-2)?.status, s.device.sleep], [200, 60]);
        s.render.renderSpectraCard = render;
      } else {
        if (first === "failed Feedback")
          op.jobs.failures.set(key, { guid, kind: "photo", count: 3, last: s.clock.now() });
        assert.equal((await s.device.wake()).status, 200);
        assert.equal(op.client("paper").lastPicture?.key, op.request("paper", guid, card, true).key);
        if (first === "failed Feedback") await s.frames().renders.retry(key);
      }
      await op.rendered("paper", guid, card);
      return { guid: card ? null : guid, status: 200, check() {
        assert.equal(op.client("paper").lastPicture?.key, key);
      } };
    },
  });

wakeMatrix.push({
  name: "partial Vivid settings, Natural override and return to the frame look",
  async run(s) {
    await s.frames().stop();
    const disk = await s.disk();
    delete disk.clients.paper.presetsRev;
    disk.clients.paper.settings = { look: "vivid", orientation: 0 };
    await writeFile(join(s.dir, "clients.json"), JSON.stringify(disk));
    await s.restart();
    const op = s.frames().openpaper;
    const c = op.client("paper");
    assert.deepEqual([c.settings.dither, c.settings.prepare], ["jarvis-judice-ninke", "calibrated"]);
    s.frames().clients.pause("paper", true);
    await s.device.wake();
    const look = paperPath + "/photos/a/look";
    await s.call("PATCH", look, { look: "natural" });
    await op.rendered("paper", "a");
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 200);
    await waitFor(() => !op.jobs.pending.size);
    await op.jobs.clear();
    await s.restart();
    await s.clock.advance(120_000);
    const live = s.frames().openpaper;
    await waitFor(() => live.cache.entries.has(live.key("paper", "a")));
    assert.equal((await s.device.wake()).status, 304);
    await s.call("PATCH", look, { look: null });
    await live.rendered("paper", "a");
    return { guid: "a", status: 200, check() {
      assert.equal(live.client("paper").photoLooks?.a, undefined);
      assert.equal(s.current()?.renderKey, live.key("paper", "a"));
    } };
  },
});

wakeMatrix.push({
  name: "Auto turn after a paused hold updates only the real variant",
  async run(s) {
    await s.patch({ orientation: "auto" });
    await s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } });
    s.frames().clients.pause("paper", true);
    const since = s.current()?.since;
    await s.clock.advance(60_000);
    const headers = { "X-OpenPaper-Orientation": "2" };
    assert.equal((await s.device.wake({ headers })).status, 200);
    assert.equal(s.current()?.since, since);
    return { guid: "a", status: 304, headers };
  },
});

wakeMatrix.push({
  name: "an Inkplate reaches its queued choice, then navigates the saved shuffle while OpenPaper holds",
  async run(s) {
    const { clients } = s.frames();
    const name = "inkplate6";
    const fixture = "offline-inkplate-fixture-123456";
    clients.requestPairing(name, fixture, { type: "inkplate", code: "123456" });
    clients.acceptPairing(name, "123456");
    const ink = clients.update(name, { settings: { order: "random" } });
    ink.playlist = { seed: "r1", order: "random", rounds: [["c", "d", "b", "a"]], handed: [] };
    const sync = async (/** @type {string} */ photo) =>
      (await s.call("GET", "/api/v2/clients/inkplate6/sync?photo=" + photo, undefined, { Authorization: "Bearer " + fixture })).body.images;
    const pick = async (/** @type {object} */ body) =>
      (await s.call("POST", "/api/v2/frames/clients/inkplate6/next", body)).body.next;
    clients.pause("paper", true);
    await s.device.wake();
    // The device is finishing the saved round. A fresh sync here would
    // already build a different round before the pending choice.
    clients.report(name, { showing: "a", shown_at: Math.floor(s.clock.now() / 1000) });
    assert.equal((await pick({ photo: "c" })).guid, "c");
    clients.pause(name, true);
    const single = await sync("c");
    assert.deepEqual(ink.playlist.handed.map(p => p.guid), ["c"]);
    assert.equal(ink.playlist.next, null);
    assert.equal((await pick({ step: 1 })).guid, "d");
    await pick({ photo: null });
    assert.equal((await pick({ step: -1 })).guid, "a");
    await pick({ photo: null });
    clients.hide(name, "D", "device");
    return { guid: "a", status: 304, async check() {
      assert.deepEqual(await sync("c"), single);
      assert.equal((await pick({ step: 1 })).guid, "b");
    } };
  },
});

wakeMatrix.push({
  name: "restored frame snapshot retains pause, explicit JJN and deliberate caption preferences",
  async run(s) {
    await s.patch({ caption_font: "small", caption_edge: "shadow" });
    s.frames().clients.pause("paper", true);
    await s.device.wake();
    await s.frames().stop();
    const snapshot = await s.disk();
    const old = structuredClone(snapshot);
    delete old.clients.paper.presetsRev;
    delete old.clients.paper.paused;
    delete old.clients.paper.settings.caption_font;
    delete old.clients.paper.settings.caption_edge;
    const path = join(s.dir, "clients.json");
    await writeFile(path, JSON.stringify(old));
    await s.restart();
    assert.equal(s.frames().clients.get("paper").settings.dither, "feedback", "the stripped file loses the explicit JJN choice");
    await s.frames().stop();
    await writeFile(path, JSON.stringify(snapshot));
    await s.restart();
    const c = s.frames().clients.get("paper");
    assert.deepEqual([c.paused, c.settings.dither, c.settings.caption_font, c.settings.caption_edge],
      [true, "jarvis-judice-ninke", "small", "shadow"]);
    return { guid: "a", status: 304 };
  },
});

wakeMatrix.push({
  name: "pinned previews and a reverted look stay on the selected photo",
  async run(s) {
    const { openPaperPreview, openPaperNextPreview } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
    /** The address of what is on the frame, and of what comes next (PIXD-219: a chosen photo is drawn beside the frame). */
    const preview = async () => {
      const { clients, render } = (await s.call("GET", "/api/v2/frames")).body;
      assert.ok(render.frames.paper);
      return [openPaperPreview(clients[0]).src, openPaperNextPreview(clients[0])?.src ?? "", clients[0].handed];
    };
    s.frames().clients.pause("paper", true);
    await s.device.wake();
    const [old, none, handed] = await preview();
    await s.call("POST", paperPath + "/next", { photo: "b" });
    const [still, current] = await preview();
    // What is on the frame is the render it was handed (PIXD-219 round 2: by its key, whatever is set since; round
    // 3: in the crop it was handed in, so a render made anew under that key is not taken for it).
    assert.equal(old, `/api/v2/frames/renders/${handed.key}.webp?turn=0&g=${handed.geometry}`);
    assert.equal(handed.geometry, s.frames().openpaper.cache.entries.get(handed.key)?.geometry);
    assert.equal(handed.guid, "a");
    assert.equal(none, "", "paused, and nothing chosen: no other picture is to come");
    assert.equal(still, old, "the frame still has a");
    assert.match(current, /photo=b&/);
    assert.deepEqual([(await s.call("GET", old)).status, (await s.call("GET", current)).status], [200, 200]);
    const look = paperPath + "/photos/b/look";
    for (const value of ["vivid", null]) {
      const reply = await s.call("PATCH", look, { look: value });
      assert.deepEqual(reply.body, { guid: "b", look: value });
    }
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.guid, "b");
    return { guid: "b", status: 304, check() {
      assert.deepEqual(s.frames().clients.get("paper").photoLooks, {});
    } };
  },
});

// Round 4. A server offer is independent of the BMP still on the device.
wakeMatrix.push({
  name: "a direction card recovers a lost BMP after the album went offline",
  async run(s) {
    const op = s.frames().openpaper;
    await s.patch({ look: "natural" });
    await op.rendered("paper", "a");
    await s.device.wake();
    s.frames().clients.pause("paper", true);
    await s.clock.advance(60_000);
    s.album.setSource(null);
    assert.equal((await s.device.wake()).status, 304);
    s.device.error(); // An independent device failure clears the retained BMP.
    assert.equal(s.device.bmp, null);
    assert.ok(op.client("paper").lastPicture);
    await s.clock.advance(300_000);
    op.prewarm = () => {};
    const render = s.render.renderSpectraCard;
    let quick = 0;
    s.render.renderSpectraCard = async options => {
      if (options?.dither === "feedback") throw busy();
      quick++;
      return render(options);
    };
    await s.call("POST", paperPath + "/test-card");
    const recovered = await s.device.wake();
    assert.deepEqual([recovered.status, quick, s.device.sleep], [200, 1, 60]);
    assert.deepEqual(recovered.body, cardTemplate);
    assert.equal(op.client("paper").lastPicture?.key, op.request("paper", "test-card", true, true).key);
    s.render.renderSpectraCard = render;
    await op.rendered("paper", "test-card", true);
    return { guid: "a", status: 200, check() {
      assert.equal(op.client("paper").lastPicture?.key, op.request("paper", "test-card", true).key);
    } };
  },
});

/** @param {WakeStack} s @param {string} guid */
async function globalHide(s, guid) {
  const { clients } = s.frames();
  const fixture = "offline-inkplate-fixture-123456";
  clients.requestPairing("inkplate6", fixture, { type: "inkplate", code: "123456" });
  clients.acceptPairing("inkplate6", "123456");
  const r = await s.call("POST", "/api/v2/clients/inkplate6/hide", { photo: guid, scope: "all" },
    { Authorization: "Bearer " + fixture });
  assert.equal(r.status, 200);
}

for (const change of ["hide", "remove", "hide and defer", "hide during save"])
  wakeMatrix.push({
    name: `comparison source lost during a real Auto render, ${change}`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      await s.patch({ orientation: "auto" });
      const landscape = { "X-OpenPaper-Orientation": "2" };
      await s.device.wake({ headers: landscape });
      clients.pause("paper", true);
      await s.call("POST", paperPath + "/comparison-card");
      await op.rendered("paper", "a", true);
      await s.clock.advance(60_000);
      await s.device.wake({ headers: landscape });
      const previous = s.device.etag;
      const headers = { "X-OpenPaper-Orientation": "1" };
      await s.clock.advance(60_000);
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear();
      const gate = Promise.withResolvers();
      const compare = s.render.renderSpectraComparison;
      const photo = s.render.renderSpectra;
      const save = clients.save.bind(clients);
      let held = false;
      s.render.renderSpectraComparison = async (file, options) => {
        if (change !== "hide during save") {
          held = file === "a" && options.orientation === 0;
          await gate.promise;
        }
        return compare(file, options);
      };
      if (change === "hide during save") clients.save = () => {
        if (!held && clients.get("paper").lastPicture?.etag !== previous) {
          held = true;
          return gate.promise.then(save);
        }
        return save();
      };
      const defer = change === "hide and defer";
      await s.device.probe({ headers });
      const real = s.device.real({ headers });
      try {
        await waitFor(() => held, "the real comparison render started");
        if (change === "remove") s.photos.shift();
        else await globalHide(s, "a");
        if (defer) s.render.renderSpectra = async () => { throw busy(); };
      } finally {
        gate.resolve(undefined);
        clients.save = save;
      }
      const answer = await real;
      s.render.renderSpectra = photo;
      assert.equal(answer.status, defer ? 304 : 200);
      assert.equal(s.device.etag === previous, defer);
      assert.equal(s.current()?.guid, defer ? "a" : "b");
      if (!defer) assert.equal(s.current()?.renderKey, op.key("paper", "b"));
      return { guid: "b", status: defer ? 200 : 304, headers, check() {
        assert.equal(op.client("paper").testCard, false);
        assert.equal(s.current()?.renderKey, op.key("paper", "b"));
      } };
    },
  });

for (const success of [false, true])
  wakeMatrix.push({
    name: `a page choice survives a concurrent button write, success ${success}`,
    async run(s) {
      const { clients } = s.frames();
      clients.pause("paper", true);
      await s.device.wake();
      await s.clock.advance(60_000);
      const save = clients.save.bind(clients);
      const gate = Promise.withResolvers();
      let held = false;
      let queued = false;
      clients.save = () => {
        if (!held && s.current()?.guid === "b") {
          held = true;
          clients.saving = clients.saving.then(async () => {
            await gate.promise;
            if (!success) throw new Error("synthetic delivery write failure");
          });
          return success ? save() : clients.saving;
        }
        if (held && clients.get("paper").playlist.next === "d") queued = true;
        return save();
      };
      const move = s.device.wake({ wake: "button" });
      let pick;
      try {
        await waitFor(() => held, "the final button write is held");
        pick = s.call("POST", paperPath + "/next", { photo: "d" });
        await waitFor(() => queued, "the choice has queued its own save");
      } finally {
        gate.resolve(undefined);
        clients.save = save;
      }
      assert.equal((await move).status, success ? 200 : 500);
      const answer = await pick;
      assert.deepEqual([answer.status, answer.body.next.guid], [200, "d"]);
      const saved = (await s.disk()).clients.paper;
      assert.deepEqual([saved.current.guid, saved.playlist.next, saved.pictureActions.at(-1).kind],
        [success ? "b" : "a", "d", "Choose photo"]);
      await s.restart();
      assert.equal(s.frames().clients.get("paper").playlist.next, "d");
      assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "pending");
      return { guid: "d", status: 200, check() {
        assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "sent");
      } };
    },
  });

for (const resume of [false, true])
  wakeMatrix.push({
    name: `unchanged confirmation in test mode survives a sensor turn, resume ${resume}`,
    async run(s) {
      const { clients } = s.frames();
      s.photos[0].width = 60;
      await s.patch({ orientation: "auto", match_orientation: true });
      await s.device.wake({ headers: { "X-OpenPaper-Orientation": "2" } });
      const before = structuredClone(s.current());
      assert.equal(before?.guid, "a");
      clients.pause("paper", true);
      clients.openPaperTestMode("paper", true);
      await s.call("PATCH", paperPath + "/photos/b/look", { look: "vivid" });
      await s.clock.advance(60_000);
      assert.equal((await s.device.wake({ headers: { "X-OpenPaper-Orientation": "2" } })).status, 304);
      const saved = (await s.disk()).clients.paper;
      assert.equal(saved.lastPicture.pictureRevision, saved.pictureRevision);
      assert.equal(clients.view("paper").pictureActions?.at(-1)?.status, "delivered");
      if (resume) await s.call("POST", paperPath + "/commands", { name: "resume" });
      await s.restart();
      return { guid: "a", status: 304, headers: { "X-OpenPaper-Orientation": "1" }, check() {
        assert.deepEqual(s.current(), before);
      } };
    },
  });

for (const cancel of ["global hide", "replace", "clear", "different card"])
  wakeMatrix.push({
    name: `retire a queued photo and comparison on ${cancel}`,
    async run(s) {
      s.frames().clients.pause("paper", true);
      await s.device.wake();
      await s.clock.advance(60_000);
      await s.call("POST", paperPath + "/next", { photo: "b" });
      await s.call("POST", paperPath + "/comparison-card");
      const actions = () => s.frames().clients.view("paper").pictureActions ?? [];
      const choice = actions().at(-2)?.id;
      const card = actions().at(-1)?.id;
      const states = () => actions().filter(a => a.id === choice || a.id === card)
        .map(a => [a.status, a.sentAt, a.deliveredAt]);
      await s.restart();
      if (cancel === "global hide") await globalHide(s, "b");
      else if (cancel === "different card") await s.call("POST", paperPath + "/test-card");
      else await s.call("POST", paperPath + "/next", { photo: cancel === "replace" ? "d" : null });
      const changed = cancel === "replace" || cancel === "different card";
      const answer = await s.device.wake();
      assert.equal(answer.status, changed ? 200 : 304);
      const expected = [[cancel === "different card" ? "pending" : "cancelled", null, null], ["cancelled", null, null]];
      assert.deepEqual(states(), expected);
      await s.restart();
      return { guid: cancel === "replace" ? "d" : "a", status: 304, check() {
        assert.deepEqual(states(), expected);
        if (changed) assert.equal(actions().at(-1)?.status, "delivered");
      } };
    },
  });

for (const step of [1, -1])
  wakeMatrix.push({
    name: `filtered choice stays queued but cannot anchor step ${step}`,
    async run(s) {
      s.photos[0].width = 30;
      s.photos[2].width = 60;
      await s.patch({ orientation: "auto", match_orientation: true });
      s.frames().clients.pause("paper", true);
      await s.device.wake({ headers: { "X-OpenPaper-Orientation": "2" } });
      await s.call("POST", paperPath + "/next", { photo: "c" });
      const headers = { "X-OpenPaper-Orientation": "1" };
      await s.clock.advance(60_000);
      await s.device.wake({ headers });
      const op = s.frames().openpaper;
      assert.deepEqual([op.previewPhoto("paper"), op.client("paper").playlist.next], ["a", "c"]);
      assert.deepEqual(op.photos("paper").map(p => p.guid), ["a", "b", "d"]);
      const next = await s.call("POST", paperPath + "/next", { step });
      const guid = step === 1 ? "b" : "d";
      assert.equal(next.body.next.guid, guid);
      return { guid, status: 200, headers, check() {
        assert.equal(s.frames().clients.view("paper").pictureActions?.at(-2)?.status, "cancelled");
      } };
    },
  });

for (const forced of [false, true])
  wakeMatrix.push({
    name: `test mode expires before a committed button retry, validator ${!forced}`,
    async run(s) {
      await s.patch({ interval_min: 5, night: null });
      await s.device.wake();
      const { clients } = s.frames();
      clients.openPaperTestMode("paper", true);
      await s.clock.advance(OPENPAPER_TEST_IDLE_MS - 10_000);
      const button = { wake: "button", forced };
      await s.device.probe(button);
      assert.equal((await s.device.real({ ...button, failDownload: true })).retryable, true);
      const committed = structuredClone(s.current());
      assert.equal(committed?.guid, "b");
      await s.restart();
      await s.clock.advance(8500);
      const retry = await s.device.real(button);
      assert.equal(retry.status, 200);
      assert.equal(s.device.etag, committed?.etag);
      assert.deepEqual(s.current(), committed);
      assert.equal(s.device.sleep, 300);
      assert.equal(s.frames().clients.view("paper").testMode, null);
      return { guid: "c", status: 200, check() {
        assert.equal(s.device.sleep, 300);
      } };
    },
  });

for (const additions of [false, true]) wakeMatrix.push({
  name: `paused Inkplate follows seeded order before sync and Resume, additions ${additions}`,
  async run(s) {
    const { clients } = s.frames();
    clients.pause("paper", true);
    await s.device.wake();
    const name = "inkplate6";
    const fixture = "offline-inkplate-fixture-123456";
    clients.requestPairing(name, fixture, { type: "inkplate", code: "123456" });
    clients.acceptPairing(name, "123456");
    const ink = clients.update(name, { settings: { order: "random" } });
    ink.playlist.seed = "r1";
    const sync = async () => (await s.call("GET", "/api/v2/clients/inkplate6/sync?photo=a",
      undefined, { Authorization: "Bearer " + fixture })).body.images;
    const pick = async (/** @type {object} */ body) =>
      (await s.call("POST", "/api/v2/frames/clients/inkplate6/next", body)).body.next;
    clients.report(name, { showing: "a", shown_at: Math.floor(s.clock.now() / 1000) });
    clients.pause(name, true);
    await sync();
    assert.deepEqual(ink.playlist.rounds, [["c", "d", "b", "a"]]);
    for (const [i, guid] of (additions ? ["e", "f", "g"] : []).entries())
      s.photos.push({ ...s.photos[0], guid, file: guid, taken: `2026-01-0${5 + i}` });
    const before = (await pick({ step: 1 })).guid;
    await pick({ photo: null });
    await sync();
    const after = (await pick({ step: 1 })).guid;
    await pick({ photo: null });
    clients.pause(name, false);
    const resumed = await sync();
    const expected = additions ? "g" : "d";
    assert.deepEqual([before, after, ink.playlist.handed[0].guid], [expected, expected, expected]);
    assert.equal(resumed.length, additions ? 7 : 4);
    return { guid: "a", status: 304, check() {
      assert.equal(ink.playlist.handed[0].guid, expected);
    } };
  },
});

for (const paused of [false, true])
  wakeMatrix.push({
    name: `cold comparison on Vivid gets research grace, paused ${paused}`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      await s.patch({ look: "vivid" });
      await s.device.wake();
      clients.pause("paper", paused);
      await s.clock.advance(60_000);
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await s.call("POST", paperPath + "/comparison-card");
      const gate = Promise.withResolvers();
      const compare = s.render.renderSpectraComparison;
      s.render.renderSpectraComparison = async (...args) => {
        await gate.promise;
        return compare(...args);
      };
      const sleep = s.clock.sleep;
      /** @type {number[]} */
      const grace = [];
      s.clock.sleep = (ms, signal) => {
        if (ms === 150 || ms === 5500) {
          grace.push(ms);
          setImmediate(() => void s.clock.advance(ms));
        }
        return sleep(ms, signal);
      };
      try {
        assert.equal((await s.device.wake()).status, 304);
        assert.deepEqual(grace, paused ? [150] : [150, 150]);
      } finally {
        gate.resolve(undefined);
        s.clock.sleep = sleep;
      }
      await awaitComparison(op, "a");
      return { guid: "a", status: 200, check() {
        assert.equal(s.frames().renders.comparison("paper")?.offered, true);
      } };
    },
  });

wakeMatrix.push({
  name: "the page masks a provisional comparison stamp until the timed-out save settles",
  async run(s) {
    const { clients } = s.frames();
    await s.device.wake();
    await s.clock.advance(60_000);
    await s.call("POST", paperPath + "/comparison-card");
    await s.frames().openpaper.rendered("paper", "a", true);
    const save = clients.save.bind(clients);
    const gate = Promise.withResolvers();
    let held = false;
    clients.save = () => {
      if (!held && clients.get("paper").pictureActions?.at(-1)?.sentAt) {
        held = true;
        return gate.promise.then(save);
      }
      return save();
    };
    const page = async () => (await s.call("GET", "/api/v2/frames")).body.clients[0];
    try {
      const wake = s.device.wake();
      await waitFor(() => held);
      await s.clock.advance(8001);
      assert.equal((await wake).status, 503);
      const frame = await page();
      const action = frame.pictureActions.at(-1);
      assert.deepEqual([frame.comparison.offered, action.status, action.sentAt], [false, "pending", null]);
    } finally {
      gate.resolve(undefined);
      clients.save = save;
      await waitFor(() => !s.frames().openpaper.locks.size);
    }
    await s.restart();
    assert.equal((await page()).pictureActions.at(-1).status, "pending");
    return { guid: "a", status: 200, async check() {
      assert.equal((await page()).pictureActions.at(-1).status, "sent");
    } };
  },
});

for (const kind of ["photo", "comparison", "direction"])
  wakeMatrix.push({
    name: `no validator and no worker for a cold ${kind} still gives the real leg a BMP`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      clients.pause("paper", true);
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear();
      if (kind !== "photo") await s.call("POST", paperPath + (kind === "comparison" ? "/comparison-card" : "/test-card"));
      const rendered = op.rendered.bind(op);
      op.rendered = async () => { throw busy(); };
      assert.equal((await s.device.wake()).status, 200);
      assert.equal(s.device.sleep, 60);
      assert.equal(op.client("paper").lastPicture ?? null, null);
      assert.equal(clients.view("paper").pictureActions?.at(-1)?.status, "pending");
      await s.clock.advance(60_000);
      const waiting = await s.device.wake();
      assert.equal(waiting.status, 304, "no second draw while the worker remains unavailable");
      assert.equal(waiting.headers.get("etag"), s.device.etag, "the validator still names the waiting BMP");
      assert.equal(s.device.sleep, 60);
      op.rendered = rendered;
      return { guid: kind === "photo" ? "a" : null, status: 200, check() {
        assert.equal(clients.view("paper").pictureActions?.at(-1)?.status, "sent");
      } };
    },
  });

// Round 5. A missing validator cannot establish that the panel has bytes.
for (const change of ["brightness", "mode expiry", "lost probe"])
  wakeMatrix.push({
    name: `paused recovery without a validator, ${change}`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      clients.pause("paper", true);
      await s.device.wake();
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear();
      s.device.error();
      if (change === "mode expiry") clients.openPaperTestMode("paper", true);
      await s.clock.advance(change === "mode expiry" ? OPENPAPER_TEST_IDLE_MS - 1000 : 60_000);
      const before = playback(s);
      if (change !== "lost probe") {
        await s.device.probe();
        assert.deepEqual(playback(s), before);
        if (change === "brightness") await s.patch({ brightness: 1.1 });
        else await s.clock.advance(1500);
      }
      const reply = await s.device.real();
      assert.equal(reply.status, 200);
      readOpenPaperBmp(reply.body);
      if (change === "lost probe") {
        // A lone unconditional GET must not move playback. Follow the
        // device's alarm, as the server cannot know this was the real leg.
        assert.deepEqual(playback(s), before);
        assert.equal(s.device.sleep, 60);
        await s.clock.advance(60_000);
        assert.equal((await s.device.wake()).status, 200);
      }
      assert.equal(s.device.etag, s.current()?.etag);
      assert.equal(s.current()?.renderKey, op.key("paper", "a"));
      assert.equal(s.device.sleep, 10800);
      return { guid: "a", status: 304 };
    },
  });

for (const press of ["pending timer", "physical button", "committed retry"]) wakeMatrix.push({
  name: `Test card supersedes a button during rendering, ${press}`,
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    clients.pause("paper", true);
    await s.patch({ orientation: "auto" });
    await s.device.wake();
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await op.jobs.clear();
    const render = s.render.renderSpectra;
    const timer = press === "pending timer";
    const retry = press === "committed retry";
    if (timer) {
      s.render.renderSpectra = async () => { throw busy(); };
      assert.equal((await s.device.wake({ wake: "button" })).status, 304);
      assert.equal(clients.get("paper").retryButton, true);
    }
    await s.clock.advance(10_800_000);
    const headers = { "X-OpenPaper-Orientation": "2" };
    const options = { wake: timer ? "timer" : "button", headers };
    await s.device.probe(options);
    if (retry) {
      assert.equal((await s.device.real({ ...options, failDownload: true })).retryable, true);
      assert.equal(s.current()?.guid, "b");
      await s.clock.advance(8500);
      await op.jobs.clear();
    }
    const gate = Promise.withResolvers();
    let started = false;
    s.render.renderSpectra = async (file, options) => {
      started = file === "b" && options.orientation === 90;
      await gate.promise;
      return render(file, options);
    };
    const real = s.device.real(options);
    try {
      await waitFor(() => started, "the real Auto render of B started");
      const card = await s.call("POST", paperPath + "/test-card");
      assert.deepEqual([card.status, card.body.ok], [200, true]);
      const accepted = (await s.disk()).clients.paper;
      assert.deepEqual([accepted.testCard, accepted.retryButton], [true, false]);
    } finally {
      gate.resolve(undefined);
    }
    const reply = await real;
    assert.equal(reply.status, 200);
    assert.equal(reply.body.equals(cardTemplate), true);
    await s.restart();
    const action = () => s.frames().clients.view("paper").pictureActions?.at(-1);
    assert.equal(s.frames().clients.get("paper").testCard, true);
    assert.equal(action()?.status, "sent");
    return { guid: retry ? "b" : "a", status: 304, headers, check() {
      assert.equal(action()?.status, "delivered");
      assert.equal(s.frames().clients.get("paper").testCard, true);
    } };
  },
});

wakeMatrix.push({
  name: "a lost probe with cached bytes budgets the draw across night",
  async run(s) {
    s.frames().clients.pause("paper", true);
    await s.device.wake();
    s.device.error();
    const at = Date.parse("2026-12-10T18:59:30Z");
    const morning = Date.parse("2026-12-11T06:00:00Z");
    await s.clock.advance(at - s.clock.now());
    const before = playback(s);
    const recovery = await s.device.real();
    assert.equal(recovery.status, 200);
    assert.equal(s.device.etag, s.current()?.etag);
    assert.deepEqual(playback(s), before);
    assert.equal(at + s.device.sleep * 1000, morning);
    await s.clock.advance(morning + TRANSFER_DRAW_MS - s.clock.now());
    assert.equal((await s.device.wake()).status, 304);
    return { guid: "a", status: 304 };
  },
});

wakeMatrix.push({
  name: "an acknowledged test-mode photo survives album loss without sending excluded bytes",
  async run(s) {
    await s.device.wake();
    s.frames().clients.openPaperTestMode("paper", true);
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 304);
    const before = playback(s);
    const bmp = s.device.bmp;
    s.album.setSource(null);
    await s.clock.advance(60_000);
    const reply = await s.device.wake();
    assert.deepEqual([reply.status, reply.body.length, s.device.sleep], [304, 0, 60]);
    assert.ok(s.device.bmp === bmp);
    assert.deepEqual(playback(s), before);
    const view = (await s.call("GET", "/api/v2/frames")).body.render.frames.paper;
    assert.deepEqual([view.showing?.guid, view.next?.guid], [undefined, undefined],
      "no pinned preview of an unavailable source");
    s.album.setSource("synthetic");
    await s.restart();
    return { guid: "a", status: 304 };
  },
});

wakeMatrix.push({
  name: "live action history retains both a queued choice and Back to the photos",
  async run(s) {
    s.frames().clients.pause("paper", true);
    await s.device.wake();
    await s.clock.advance(60_000);
    await s.call("POST", paperPath + "/next", { photo: "b" });
    await s.call("POST", paperPath + "/comparison-card");
    assert.equal((await s.call("DELETE", paperPath + "/comparison-card")).body.ended, true);
    await s.frames().stop();
    const disk = await s.disk();
    for (const action of disk.clients.paper.pictureActions) {
      delete action.target;
      delete action.cancelled;
    }
    await writeFile(join(s.dir, "clients.json"), JSON.stringify(disk));
    await s.restart();
    const states = () => s.frames().clients.view("paper").pictureActions?.slice(-3).map(a => a.status);
    assert.equal(s.frames().clients.get("paper").playlist.next, "b");
    assert.deepEqual(states(), ["pending", "cancelled", "pending"]);
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current()?.guid, "b");
    assert.deepEqual(states(), ["sent", "cancelled", "sent"]);
    await s.restart();
    return { guid: "b", status: 304, check() {
      assert.deepEqual(states(), ["delivered", "cancelled", "delivered"]);
    } };
  },
});

for (const edit of ["pending", "committed", "enter test mode", "brightness"])
  wakeMatrix.push({
    name: `a button survives a page edit and restart, ${edit}`,
    async run(s) {
      const committed = edit !== "pending";
      const { clients, openpaper: op } = s.frames();
      clients.pause("paper", true);
      await s.device.wake();
      await s.clock.advance(60_000);
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear("b");
      const button = { wake: "button" };
      const render = s.render.renderSpectra;
      if (!committed) s.render.renderSpectra = async () => { throw busy(); };
      await s.device.probe(button);
      const first = await s.device.real({ ...button, failDownload: committed });
      assert.deepEqual([first.status, first.retryable, s.current()?.guid, clients.get("paper").retryButton],
        [200, committed, committed ? "b" : "a", !committed]);
      const since = s.current()?.since;
      s.render.renderSpectra = render;
      if (edit === "enter test mode")
        assert.equal((await s.call("POST", paperPath + "/test-mode", { enabled: true })).status, 200);
      else if (edit === "brightness") assert.equal((await s.patch({ brightness: 1.1 })).status, 200);
      else assert.equal((await s.call("PATCH", paperPath + "/photos/d/look", { look: "vivid" })).status, 200);
      await s.restart();
      assert.equal(s.frames().clients.get("paper").retryButton, !committed);
      if (committed) {
        await s.clock.advance(8500);
        assert.equal((await s.device.real(button)).status, 200);
        assert.deepEqual([s.current()?.guid, s.current()?.since], ["b", since]);
        assert.equal(s.current()?.renderKey, s.frames().openpaper.key("paper", "b"));
        assert.equal(s.device.sleep, edit === "enter test mode" ? 60 : 10800);
      }
      return { guid: "b", status: committed ? 304 : 200, check() {
        assert.equal(s.device.draws, 2);
      } };
    },
  });

wakeMatrix.push({
  name: "a validator confirms the previous choice while the comparison is pending",
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    clients.pause("paper", true);
    await s.device.wake();
    await s.call("POST", paperPath + "/next", { photo: "b" });
    await s.clock.advance(60_000);
    const sentAt = s.clock.now();
    assert.equal((await s.device.wake()).status, 200);
    const previous = s.device.etag;
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    const compare = s.render.renderSpectraComparison;
    s.render.renderSpectraComparison = async () => { throw busy(); };
    await s.call("POST", paperPath + "/comparison-card");
    const before = playback(s);
    const states = () => s.frames().clients.view("paper").pictureActions?.slice(-2).map(a => a.status);
    await s.clock.advance(60_000);
    const deliveredAt = s.clock.now();
    const held = await s.device.wake({ between: async () => assert.deepEqual(states(), ["sent", "pending"]) });
    assert.deepEqual([held.status, held.headers.get("etag"), s.device.sleep], [304, previous, 60]);
    assert.deepEqual(playback(s), before);
    assert.deepEqual(states(), ["delivered", "pending"]);
    const [choice, card] = (await s.disk()).clients.paper.pictureActions.slice(-2);
    assert.deepEqual([choice.sentAt, choice.deliveredAt, card.sentAt, card.etag], [sentAt, deliveredAt, null, null]);
    s.render.renderSpectraComparison = compare;
    await s.restart();
    assert.deepEqual(states(), ["delivered", "pending"]);
    return { guid: "b", status: 200, check() {
      assert.deepEqual(states(), ["delivered", "sent"]);
    } };
  },
});

wakeMatrix.push({
  name: "schedule changes keep one panel identity on timer, motion and reset",
  async run(s) {
    await s.patch({ interval_min: 5, night: null });
    s.frames().clients.pause("paper", true);
    await s.device.wake();
    const tag = s.device.etag;
    const key = s.current()?.renderKey;
    await s.patch({ interval_min: 180 });
    for (const wake of ["timer", "motion", "reset"]) {
      await s.clock.advance(65_000);
      if (wake === "reset") {
        await s.patch({ night: { start: "23:00", end: "07:00" } });
        await s.restart();
      }
      const answer = await s.device.wake({ wake });
      assert.deepEqual([answer.status, s.device.sleep, s.current()?.renderKey, s.device.etag === tag, s.device.draws],
        [304, 10800, key, true, 1], wake);
    }
    return { guid: "a", status: 304 };
  },
});

for (const result of ["success", "failure", "deferred"])
  wakeMatrix.push({
    name: `overview holds the committed photo and alarm during a final write, ${result}`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      const success = result === "success";
      const deferred = result === "deferred";
      clients.pause("paper", true);
      await s.device.wake();
      await s.clock.advance(60_000);
      const render = op.rendered.bind(op);
      if (deferred) {
        op.prewarm = () => {};
        op.rendered = async () => { throw busy(); };
      }
      await s.call("POST", paperPath + "/next", { photo: "b" });
      const page = async () => {
        const view = (await s.call("GET", "/api/v2/frames")).body;
        const { showing, next } = view.render.frames.paper;
        return [showing.guid, showing.offered, next?.guid, view.clients[0].nextFetchAt];
      };
      const before = await page();
      assert.deepEqual(before, ["a", true, "b", clients.get("paper").nextFetchAt]);
      const save = clients.save.bind(clients);
      const gate = Promise.withResolvers();
      let held = false;
      clients.save = () => {
        if (!held && clients.get("paper").nextFetchAt !== before[3]) {
          held = true;
          return gate.promise.then(() => {
            if (result === "failure") throw new Error("synthetic delivery write failure");
            return save();
          });
        }
        return save();
      };
      const real = s.device.wake();
      let during;
      try {
        await waitFor(() => held);
        during = await page();
      } finally {
        gate.resolve(undefined);
        clients.save = save;
      }
      assert.equal((await real).status, deferred ? 304 : success ? 200 : 500);
      op.rendered = render;
      assert.deepEqual(during, before);
      assert.deepEqual(await page(), [success ? "b" : "a", true, success ? undefined : "b", clients.get("paper").nextFetchAt]);
      assert.equal(clients.get("paper").nextFetchAt === before[3], result === "failure");
      return { guid: "b", status: success ? 304 : 200 };
    },
  });

// Fable round. Sleep follows what is outstanding, never pause. A wake is
// its device facts. An unchanged picture has one definition.
for (const work of ["button", "setting", "upgrade"])
  wakeMatrix.push({
    name: `paused with a ${work} outstanding retries within a minute`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      clients.pause("paper", true);
      if (work === "upgrade") await s.patch({ look: "natural" });
      else await s.device.wake();
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear(work === "button" ? "b" : undefined);
      const render = s.render.renderSpectra;
      s.render.renderSpectra = async (file, options) => {
        if (work !== "upgrade" || options.dither === "feedback") throw busy();
        return render(file, options);
      };
      await s.clock.advance(600_000);
      if (work === "setting") await s.patch({ brightness: 1.1 });
      const tag = s.device.etag;
      const reply = await s.device.wake(work === "button" ? { wake: "button" } : {});
      // A repeated body and its validator, a held picture, or the calibrated first picture.
      assert.deepEqual([reply.status, s.device.draws], work === "setting" ? [304, 1] : [200, 1]);
      if (work !== "upgrade") assert.equal(s.device.etag, tag);
      assert.equal(s.device.sleep, 60, "outstanding work is retried, paused or not");
      assert.equal(clients.get("paper").retryButton, work === "button");
      assert.equal(!!clients.get("paper").lastPicture?.upgrade, work === "upgrade");
      s.render.renderSpectra = render;
      const guid = work === "button" ? "b" : "a";
      await op.rendered("paper", guid);
      return { guid, status: 200, check() {
        assert.equal(s.current()?.renderKey, op.key("paper", guid));
        assert.equal(s.device.sleep, 10800, "nothing outstanding: the paused frame sleeps its interval");
      } };
    },
  });

for (const between of ["motion", "reset"])
  wakeMatrix.push({
    name: `an owed button step keeps its short retry through a ${between} wake`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      await s.device.wake();
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear("b");
      const render = s.render.renderSpectra;
      s.render.renderSpectra = async () => { throw busy(); };
      await s.clock.advance(600_000);
      const tag = s.device.etag;
      assert.equal((await s.device.wake({ wake: "button" })).status, 200);
      assert.deepEqual([s.device.etag, s.device.sleep, clients.get("paper").retryButton], [tag, 60, true]);
      // Someone still stands at the frame: it wakes again before its minute is over.
      await s.clock.advance(20_000);
      const before = playback(s);
      assert.equal((await s.device.wake({ wake: between })).status, 304);
      assert.deepEqual(playback(s), before, "motion and reset never pay the step");
      assert.deepEqual([s.device.sleep, clients.get("paper").retryButton], [60, true],
        "the step is still owed, so the alarm stays short");
      s.render.renderSpectra = render;
      return { guid: "b", status: 200, check() {
        assert.equal(s.device.sleep, 10800);
      } };
    },
  });

for (const cause of ["album unset", "all left out", "album unset and the panel lost its picture"])
  wakeMatrix.push({
    name: `nothing eligible keeps the panel and sleeps an interval, ${cause}`,
    async run(s) {
      const { clients, openpaper: op } = s.frames();
      await s.device.wake();
      const before = playback(s);
      const keys = ["A", "B", "C", "D"];
      if (cause === "all left out") for (const key of keys) clients.hide("paper", key, "device");
      else s.album.setSource(null);
      const lost = cause.endsWith("picture");
      if (lost) s.device.error();
      await s.clock.advance(600_000);
      const tag = s.device.etag;
      const reply = await s.device.wake();
      // Nothing is being rendered, so there is nothing to ask again for in a minute.
      assert.deepEqual([reply.status, s.device.sleep], [lost ? 200 : 304, 10800]);
      if (lost) readOpenPaperBmp(reply.body);
      else assert.equal(s.device.etag, tag);
      assert.deepEqual(playback(s).current, before.current);
      assert.equal(op.client("paper").nextFetchAt, s.clock.now() + 10_800_000 + (lost ? TRANSFER_DRAW_MS - BODY_TRANSFER_MS : 0));
      if (cause === "all left out") for (const key of keys) clients.unhide("paper", key, "device");
      else s.album.setSource("synthetic");
      // The picture's time passed while nothing could be shown: an acknowledged timer steps, a lost one redraws.
      return { guid: lost ? "a" : "b", status: 200 };
    },
  });

for (const wake of ["motion", "reset", "early timer"])
  wakeMatrix.push({
    name: `a running frame's unchanged picture needs no render after eviction, ${wake}`,
    async run(s) {
      const { openpaper: op } = s.frames();
      await s.patch({ look: "natural" });
      await op.rendered("paper", "a");
      await s.device.wake();
      await waitFor(() => !op.jobs.pending.size);
      op.prewarm = () => {};
      await op.jobs.clear();
      const rendered = op.rendered.bind(op);
      let attempts = 0;
      op.rendered = async () => { attempts++; throw busy(); };
      await s.clock.advance(600_000);
      const tag = s.device.etag;
      const before = playback(s);
      const options = wake === "early timer" ? {} : { wake };
      const start = s.clock.now();
      await s.device.probe(options);
      assert.ok(s.clock.now() - start <= 150, "the discarded leg never waits for a renderer");
      const reply = await s.device.real(options);
      assert.deepEqual([reply.status, attempts, s.device.etag], [304, 0, tag]);
      assert.equal(s.device.sleep, 10800 - 600 - BODY_TRANSFER_MS / 1000, "the rest of its interval, no render retry");
      assert.deepEqual(playback(s).current, before.current);
      op.rendered = rendered;
      await op.rendered("paper", "b");
      return { guid: "b", status: 200 };
    },
  });

for (const order of ["after the failed body", "between probe and fetch", "again after the press left it"])
  wakeMatrix.push({
    name: `a Test card requested ${order} of a button wake is shown, the press steps at most once`,
    async run(s) {
      const { clients } = s.frames();
      clients.pause("paper", true);
      await s.device.wake();
      const again = order.startsWith("again");
      if (again) {
        // The card is on the panel when the button is pressed.
        await s.call("POST", paperPath + "/test-card");
        await s.clock.advance(60_000);
        assert.equal((await s.device.wake()).body.equals(cardTemplate), true);
      }
      await s.clock.advance(600_000);
      const button = { wake: "button" };
      const retried = order !== "between probe and fetch";
      await s.device.probe(button);
      if (retried) {
        const failed = await s.device.real({ ...button, failDownload: true });
        assert.deepEqual([failed.retryable, s.current()?.guid, clients.get("paper").testCard], [true, "b", false]);
      }
      const card = await s.call("POST", paperPath + "/test-card");
      assert.deepEqual([card.status, card.body.ok], [200, true]);
      await s.clock.advance(1000);
      const draws = s.device.draws;
      const reply = await s.device.real(button);
      // The page was told the card is coming. A panel that still shows it keeps it.
      assert.equal(reply.status, again ? 304 : 200);
      if (!again) assert.equal(reply.body.equals(cardTemplate), true);
      assert.equal(s.device.bmp?.equals(cardTemplate), true);
      assert.equal(s.device.draws, draws + Number(!again));
      const guid = retried ? "b" : "a";
      assert.deepEqual([s.current()?.guid, clients.get("paper").testCard, clients.get("paper").retryButton], [guid, true, false]);
      await s.restart();
      return { guid, status: 304, check() {
        const c = s.frames().clients;
        assert.equal(c.view("paper").pictureActions?.at(-1)?.status, "delivered");
        assert.equal(c.get("paper").testCard, true);
      } };
    },
  });

wakeMatrix.push({
  name: "the offered photo is left out before the retry: the press moves on once, from where it started",
  async run(s) {
    const { clients } = s.frames();
    clients.pause("paper", true);
    await s.device.wake();
    await s.clock.advance(600_000);
    const button = { wake: "button" };
    await s.device.probe(button);
    const failed = await s.device.real({ ...button, failDownload: true });
    assert.deepEqual([failed.retryable, s.current()?.guid], [true, "b"]);
    clients.hide("paper", "B", "device");
    await s.clock.advance(1000);
    assert.equal((await s.device.real(button)).status, 200);
    assert.deepEqual([s.current()?.guid, s.device.draws, clients.get("paper").retryButton], ["c", 2, false]);
    return { guid: "c", status: 304 };
  },
});

wakeMatrix.push({
  name: "a page choice between a failed button body and its retry is delivered instead, once",
  async run(s) {
    const { clients } = s.frames();
    clients.pause("paper", true);
    await s.device.wake();
    await s.clock.advance(600_000);
    const button = { wake: "button" };
    await s.device.probe(button);
    const failed = await s.device.real({ ...button, failDownload: true });
    assert.deepEqual([failed.retryable, s.current()?.guid], [true, "b"]);
    assert.equal((await s.call("POST", paperPath + "/next", { photo: "d" })).status, 200);
    await s.clock.advance(1000);
    assert.equal((await s.device.real(button)).status, 200);
    assert.deepEqual([s.current()?.guid, clients.get("paper").playlist.next, s.device.draws], ["d", null, 2]);
    await s.restart();
    return { guid: "d", status: 304, check() {
      assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "delivered");
      assert.equal(s.frames().openpaper.plan("paper").items[0].guid, "a", "D closed the date round");
    } };
  },
});

wakeMatrix.push({
  name: "a choice queued before the wake cannot replace its committed offer on the retry",
  async run(s) {
    const match = await fallbackFrame(s);
    const { clients, openpaper: op } = s.frames();
    assert.equal((await s.call("POST", paperPath + "/next", { photo: "b" })).status, 200);
    match(); // E is the first match: the queued B is filtered, the paused A stays.
    await op.rendered("paper", "e");
    const button = { wake: "button" };
    await s.device.probe(button);
    const failed = await s.device.real({ ...button, failDownload: true });
    assert.deepEqual([failed.retryable, s.current()?.guid, clients.get("paper").playlist.next], [true, "e", "b"]);
    // E stops matching: every photo is eligible again, the older choice too.
    Object.assign(s.photos[4], { width: 60, bytes: 2 });
    await op.refreshAspects("paper");
    assert.equal(op.playback("paper").choice, "b");
    await op.rendered("paper", "e");
    await s.clock.advance(1000);
    assert.equal((await s.device.real(button)).status, 200);
    assert.deepEqual([s.current()?.guid, clients.get("paper").playlist.next, s.device.draws], ["e", "b", 2]);
    await op.rendered("paper", "b");
    return { guid: "b", status: 200, check() {
      assert.equal(clients.get("paper").playlist.next, null);
      assert.equal(clients.view("paper").pictureActions?.find(a => a.kind === "Choose photo")?.status, "sent");
    } };
  },
});

// Gate r5. Each row also follows the alarm through another probe and GET.
wakeMatrix.push({
  name: "r5.1 a waiting-screen validator recovers ready JJN before night",
  start: "2026-12-10T21:57:30Z",
  async run(s) {
    const op = s.frames().openpaper;
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await s.patch({ look: "natural" });
    await op.jobs.clear();
    const render = s.render.renderSpectra;
    s.render.renderSpectra = async () => { throw busy(); };
    assert.equal((await s.device.wake()).status, 200);
    assert.equal(s.current() ?? null, null);
    const waiting = s.device.etag;
    await s.clock.advance(Number(op.client("paper").nextFetchAt) - s.clock.now());
    s.render.renderSpectra = async (file, options) => {
      if (options.dither === "feedback") throw busy();
      return render(file, options);
    };
    const probe = await s.device.probe();
    const fast = op.request("paper", "a", false, true).key;
    assert.ok(op.cache.entries.has(fast));
    const real = await s.device.real();
    assert.deepEqual([real.status, s.device.etag, s.current()?.renderKey], [200, probe.headers.get("etag"), fast]);
    assert.notEqual(s.device.etag, waiting);
    assert.equal(op.client("paper").lastPicture?.upgrade, true);
    assert.ok(Number(op.client("paper").nextFetchAt) >= Date.parse("2026-12-11T06:00:00Z"));
    s.render.renderSpectra = render;
    await op.rendered("paper", "a");
    return { guid: "a", status: 200 };
  },
});

for (const move of ["button", "due timer", "page choice"]) wakeMatrix.push({
  name: `r5.2 a ${move} that wraps to the only eligible Feedback photo commits without a downgrade`,
  async run(s) {
    const op = s.frames().openpaper;
    s.photos.splice(1);
    await s.patch({ look: "natural", night: null });
    await op.rendered("paper", "a");
    await s.device.wake();
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await op.jobs.clear();
    await s.clock.advance(move === "due timer" ? 10_800_000 : 60_000);
    if (move === "page choice") await s.call("POST", paperPath + "/next", { photo: "a" });
    const at = s.clock.now();
    const tag = s.device.etag;
    const real = await s.device.wake({ wake: move === "button" ? "button" : "timer" });
    assert.deepEqual([real.status, s.device.etag, s.device.draws, s.device.sleep], [304, tag, 1, 10800]);
    assert.equal(s.current()?.since, at);
    assert.equal(op.client("paper").playlist.next, null);
    if (move === "page choice") assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "delivered");
    await s.restart();
    return { guid: "a", status: 304 };
  },
});

for (const answer of ["confirmation", "changed body", "deferred"]) wakeMatrix.push({
  name: `r5.3 night enabled during the final save of a ${answer}`,
  start: "2026-12-10T19:00:00Z",
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    await s.patch({ night: null });
    clients.pause("paper", true);
    await s.device.wake();
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    const deferred = answer === "deferred";
    await s.clock.advance(Date.parse(deferred ? "2026-12-10T21:59:15Z" : "2026-12-10T19:30:00Z") - s.clock.now());
    const render = s.render.renderSpectra;
    if (answer !== "confirmation") await s.patch({ brightness: 1.1 });
    if (deferred) s.render.renderSpectra = async () => { throw busy(); };
    const save = clients.save.bind(clients);
    const before = op.client("paper").nextFetchAt;
    let edited = false;
    clients.save = async () => {
      await save();
      if (edited || op.client("paper").nextFetchAt === before) return;
      edited = true;
      await s.clock.advance(500);
      assert.equal((await s.patch({ night: { start: "23:00", end: "07:00" } })).status, 200);
    };
    const real = await s.device.wake();
    clients.save = save;
    s.render.renderSpectra = render;
    assert.equal(edited, true);
    assert.equal(real.status, answer === "changed body" ? 200 : 304);
    const morning = Date.parse("2026-12-11T06:00:00Z");
    const alarm = s.clock.now() + s.device.sleep * 1000 + (real.status === 200 ? 37_000 : 0);
    assert.ok(alarm >= morning, "answer honours the new night");
    assert.equal((await s.disk()).clients.paper.nextFetchAt, alarm);
    return { guid: "a", status: deferred ? 200 : 304 };
  },
});

for (const cached of [true, false]) wakeMatrix.push({
  name: `r5.4 lost paused probe after brightness edit, current variant cached ${cached}`,
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    clients.pause("paper", true);
    await s.device.wake();
    const previous = s.device.etag;
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await s.patch({ brightness: 1.1 });
    const fresh = cached ? await op.rendered("paper", "a") : null;
    await s.clock.advance(60_000);
    s.device.error();
    const recovered = await s.device.real();
    assert.equal(recovered.status, 200);
    if (fresh) assert.ok(recovered.body.equals(fresh), "recovery returned stale pixels");
    assert.equal(s.device.etag === previous, !cached);
    assert.equal(s.device.sleep, cached ? 10800 : 60);
    assert.equal(s.current()?.etag, previous, "a lone probe cannot commit");
    await s.clock.advance(s.device.sleep * 1000);
    assert.equal((await s.device.wake()).status, cached ? 304 : 200);
    assert.equal(s.current()?.renderKey, op.key("paper", "a"));
    return { guid: "a", status: 304 };
  },
});

wakeMatrix.push({
  name: "r5.5 choosing B again after losing its button body consumes both choices",
  async run(s) {
    await s.device.wake();
    await s.clock.advance(60_000);
    const choose = () => s.call("POST", paperPath + "/next", { photo: "b" });
    await choose();
    const button = { wake: "button" };
    await s.device.probe(button);
    assert.equal((await s.device.real({ ...button, failDownload: true })).retryable, true);
    await s.clock.advance(8500);
    await choose();
    await s.restart();
    assert.equal((await s.device.real(button)).status, 200);
    assert.equal(s.current()?.guid, "b");
    assert.equal((await s.disk()).clients.paper.playlist.next, null);
    return { guid: "c", status: 200, check() {
      const actions = s.frames().clients.view("paper").pictureActions?.filter(a => a.kind === "Choose photo");
      assert.deepEqual(actions?.map(a => a.status), ["delivered", "delivered"]);
    } };
  },
});

for (const card of ["test-card", "comparison-card"]) wakeMatrix.push({
  name: `r5.6 re-requesting the displayed ${card} between button legs`,
  async run(s) {
    await s.device.wake();
    const ask = () => s.call("POST", paperPath + "/" + card);
    await ask();
    await s.clock.advance(60_000);
    await s.device.wake();
    const tag = s.device.etag;
    await s.clock.advance(60_000);
    const button = { wake: "button" };
    await s.device.probe(button);
    assert.equal((await ask()).status, 200);
    await s.restart();
    assert.equal((await s.device.real(button)).status, 304);
    assert.deepEqual([s.current()?.guid, s.device.etag, s.frames().clients.get("paper").testCard], ["a", tag, true]);
    assert.equal(s.frames().clients.view("paper").pictureActions?.at(-1)?.status, "delivered");
    return { guid: "a", status: 304 };
  },
});

wakeMatrix.push({
  name: "r5.7 response preparation precedes the late real retry window",
  async run(s) {
    const op = s.frames().openpaper;
    await s.patch({ orientation: "auto", night: null });
    await s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } });
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await op.jobs.clear("b");
    await s.clock.advance(60_000);
    const button = { wake: "button", headers: { "X-OpenPaper-Orientation": "2" } };
    await s.device.probe(button);
    const render = s.render.renderSpectra;
    s.render.renderSpectra = async (file, options) => {
      await s.clock.advance(5350);
      return render(file, options);
    };
    const at = s.clock.now();
    const failed = await s.device.real({ ...button, failDownload: true, failAtMs: 8900, stallMs: 15000 });
    s.render.renderSpectra = render;
    assert.equal(failed.retryable, true);
    await s.clock.advance(1000);
    await s.restart();
    assert.equal(s.clock.now() - at, 30250);
    assert.equal((await s.device.real(button)).status, 200);
    assert.equal(s.current()?.guid, "b");
    return { guid: "c", status: 200, headers: button.headers };
  },
});

wakeMatrix.push({
  name: "r5.9 a refreshed Fill focus changes pixels even when the logical key stays",
  async run(s) {
    const frames = s.frames();
    const op = frames.openpaper;
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await s.patch({ fit: "fill" });
    frames.clients.pause("paper", true);
    frames.faces.a = { box: { x: 0, y: 0, w: 0.1, h: 0.2 }, faces: 1 };
    await s.device.wake();
    const previous = s.device.etag;
    const key = s.current()?.renderKey;
    // (PIXD-219 round 3, 5) What the frame was handed is that render in the crop it got: the page draws it by both.
    const got = op.handed("paper");
    assert.deepEqual([got?.guid, got?.key, got?.geometry], ["a", key, op.cache.entries.get(String(key))?.geometry]);
    const small = (/** @type {unknown} */ crop) => s.call("GET", `/api/v2/frames/renders/${key}.webp?turn=0${crop ? `&g=${crop}` : ""}`);
    const first = await small(got?.geometry);
    assert.equal(first.status, 200);
    frames.faces.a = { box: { x: 0.9, y: 0, w: 0.1, h: 0.2 }, faces: 1, source: op.fingerprint("a") };
    const fresh = await op.rendered("paper", "a");
    assert.equal(op.key("paper", "a"), key);
    assert.ok(!s.device.bmp?.equals(fresh));
    // The cache holds another render under that key now, which the frame does not have. pixdcon points to no picture
    // for what the frame holds (the new crop is not it, and not confirmed by the frame's word for the old one); the
    // old crop's small picture is not handed out as the new one's, and the new one's is made from the new render.
    const stale = op.handed("paper");
    assert.deepEqual([stale?.kind, stale?.guid, stale?.key, stale?.geometry], ["photo", "a", null, null]);
    // (Round 4, 6) What comes is that photo anew, under the key it had: its crop is what tells the two apart, for
    // the small picture beside "Up next" and for the samples of its looks, which are that render too.
    const anew = op.upcoming("paper");
    assert.deepEqual([anew.guid, anew.change, anew.why, anew.key, anew.geometry], ["a", true, "anew", key, op.cache.entries.get(String(key))?.geometry]);
    assert.notEqual(anew.geometry, got?.geometry);
    const samples = (await s.call("GET", "/api/v2/frames/clients/paper/samples")).body;
    assert.deepEqual([samples.looks.natural.id, samples.looks.natural.geometry], [key, anew.geometry]);
    assert.notEqual(op.cache.entries.get(String(key))?.geometry, got?.geometry);
    assert.equal((await small(got?.geometry)).status, 404, "the picture in the crop the frame has is no more");
    const remade = await small(null);
    assert.equal(remade.status, 200);
    assert.ok(!remade.body.equals(first.body), "not the small picture of the crop before");
    assert.ok((await small(op.cache.entries.get(String(key))?.geometry)).body.equals(remade.body));
    await s.clock.advance(60_000);
    const result = await s.device.wake();
    assert.equal(result.status, 200);
    assert.ok(result.body.equals(fresh));
    assert.notEqual(s.device.etag, previous);
    assert.equal(s.device.draws, 2);
    // It fetched: what it has is the new render, in the new crop, not yet confirmed.
    const now = op.handed("paper");
    assert.deepEqual([now?.key, now?.geometry, now?.confirmedAt], [key, op.cache.entries.get(String(key))?.geometry, null]);
    return { guid: "a", status: 304, check() {
      assert.equal(op.handed("paper")?.confirmedAt, s.clock.now(), "confirmed once the frame names the new one");
    } };
  },
});

wakeMatrix.push({
  name: "a failed replacement cannot downgrade a re-choice of the validated photo after eviction",
  async run(s) {
    const op = s.frames().openpaper;
    await s.patch({ look: "natural", night: null });
    await op.rendered("paper", "a");
    await s.device.wake();
    const shown = s.device.etag;
    await s.clock.advance(60_000);
    await op.rendered("paper", "b");
    const button = { wake: "button" };
    await s.device.probe(button);
    assert.equal((await s.device.real({ ...button, failDownload: true })).retryable, true);
    await s.call("POST", paperPath + "/next", { photo: "a" });
    await waitFor(() => !op.jobs.pending.size);
    await s.restart();
    const live = s.frames().openpaper;
    live.prewarm = () => {};
    await waitFor(() => !live.jobs.pending.size);
    await live.jobs.clear();
    await s.clock.advance(8500);
    assert.equal((await s.device.real(button)).status, 304);
    assert.deepEqual([s.current()?.guid, s.current()?.etag, s.device.draws], ["a", shown, 1]);
    assert.equal(s.frames().clients.get("paper").playlist.next, null);
    await s.frames().openpaper.rendered("paper", "b");
    return { guid: "b", status: 200 };
  },
});

// Round 6 self-review. Include the transition from offers written on live,
// which identify a render but carry no geometry or confirmed-offer fields.
wakeMatrix.push({
  name: "a live Feedback validator without geometry is checked at full quality after eviction",
  async run(s) {
    s.photos.splice(1);
    await s.patch({ look: "natural", night: null });
    await s.frames().openpaper.rendered("paper", "a");
    await s.device.wake();
    const tag = s.device.etag;
    await s.frames().stop();
    const stored = await s.disk();
    delete stored.clients.paper.lastPicture.geometry;
    delete stored.clients.paper.validatedPicture;
    await writeFile(join(s.dir, "clients.json"), JSON.stringify(stored));
    await s.restart();
    const op = s.frames().openpaper;
    op.prewarm = () => {};
    await waitFor(() => !op.jobs.pending.size);
    await op.jobs.clear();
    await s.clock.advance(60_000);
    const button = await s.device.wake({ wake: "button" });
    assert.deepEqual([button.status, s.device.etag, s.device.draws], [304, tag, 1]);
    assert.ok(op.client("paper").lastPicture?.geometry);
    return { guid: "a", status: 304 };
  },
});

wakeMatrix.push({
  name: "comparison acknowledgement belongs to the actual focus, including a refreshed render",
  async run(s) {
    const { clients, openpaper: op, renders, faces } = s.frames();
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await s.patch({ fit: "fill" });
    clients.pause("paper", true);
    await s.device.wake();
    await s.call("POST", paperPath + "/comparison-card");
    await s.clock.advance(60_000);
    await s.device.wake();
    await s.clock.advance(60_000);
    await s.device.wake();
    assert.ok(renders.comparison("paper")?.deliveredAt);
    const first = s.device.etag;
    // (PIXD-219 round 3, 5) The frame holds the comparison, confirmed, in the crop it was made in.
    const held = op.handed("paper");
    assert.deepEqual([held?.kind, typeof held?.key, held?.geometry, typeof held?.confirmedAt], ["comparison", "string", op.cache.entries.get(String(held?.key))?.geometry, "number"]);
    faces.a = { box: { x: 0.8, y: 0, w: 0.1, h: 0.2 }, faces: 1, source: op.fingerprint("a") };
    await op.rendered("paper", "a", true);
    assert.equal(renders.comparison("paper")?.offered, false);
    assert.equal(renders.comparison("paper")?.deliveredAt, null);
    // The comparison was made anew in another crop, under the same key: that one is not the confirmed picture.
    const since = op.handed("paper");
    assert.deepEqual([since?.kind, since?.key, since?.geometry, since?.confirmedAt], ["comparison", null, null, held?.confirmedAt]);
    assert.equal((await s.call("GET", `/api/v2/frames/renders/${held?.key}.webp?turn=0&g=${held?.geometry}`)).status, 404);
    await s.clock.advance(60_000);
    assert.equal((await s.device.wake()).status, 200);
    assert.notEqual(s.device.etag, first);
    assert.equal(renders.comparison("paper")?.offered, true);
    assert.equal(renders.comparison("paper")?.deliveredAt, null);
    return { guid: "a", status: 304, check() {
      assert.equal(renders.comparison("paper")?.deliveredAt, s.clock.now());
    } };
  },
});

wakeMatrix.push({
  name: "a focus refresh during the last confirmation save cannot certify stale pixels",
  async run(s) {
    const { clients, openpaper: op, faces } = s.frames();
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await s.patch({ fit: "fill" });
    clients.pause("paper", true);
    await s.device.wake();
    const before = op.client("paper").nextFetchAt;
    const save = clients.save.bind(clients);
    clients.save = async () => {
      await save();
      if (op.client("paper").nextFetchAt === before) return;
      clients.save = save;
      faces.a = { box: { x: 0.9, y: 0, w: 0.1, h: 0.2 }, faces: 1, source: op.fingerprint("a") };
      await op.rendered("paper", "a");
    };
    await s.clock.advance(60_000);
    const result = await s.device.wake();
    assert.equal(result.status, 200);
    assert.ok(result.body.equals(await op.rendered("paper", "a")));
    assert.equal(s.device.draws, 2);
    return { guid: "a", status: 304 };
  },
});

for (const waiting of [false, true]) wakeMatrix.push({
  name: `recovery sees the render that finishes during the pending save, waiting validator ${waiting}`,
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await op.jobs.clear();
    const render = s.render.renderSpectra;
    s.render.renderSpectra = async () => { throw busy(); };
    if (waiting) {
      await s.device.wake();
      assert.equal(s.current() ?? null, null);
      await s.clock.advance(60_000);
    }
    await s.device.probe();
    const save = clients.save.bind(clients);
    const before = op.client("paper").nextFetchAt;
    let ready;
    clients.save = async () => {
      await save();
      if (op.client("paper").nextFetchAt === before) return;
      clients.save = save;
      s.render.renderSpectra = render;
      ready = await op.rendered("paper", "a");
    };
    const real = await s.device.real();
    assert.ok(ready);
    assert.equal(real.status, 200);
    assert.ok(real.body.equals(ready));
    assert.equal(s.current()?.guid, "a");
    return { guid: "b", status: 200 };
  },
});

for (const wake of ["motion", "button"]) wakeMatrix.push({
  name: `a render finishing during the pending ${wake} save replaces the stale answer`,
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    op.prewarm = () => {};
    clients.pause("paper", true);
    await waitFor(() => !op.jobs.pending.size);
    await op.jobs.clear();
    await s.device.wake();
    const guid = wake === "button" ? "b" : "a";
    if (wake === "motion") await s.patch({ brightness: 1.1 });
    await s.clock.advance(60_000);
    const render = s.render.renderSpectra;
    s.render.renderSpectra = async () => { throw busy(); };
    const save = clients.save.bind(clients);
    const alarm = clients.get("paper").nextFetchAt;
    let ready;
    clients.save = async () => {
      await save();
      if (clients.get("paper").nextFetchAt === alarm) return;
      clients.save = save;
      s.render.renderSpectra = render;
      ready = await op.rendered("paper", guid);
    };
    const answer = await s.device.wake({ wake });
    assert.ok(ready);
    assert.equal(answer.status, 200);
    assert.ok(answer.body.equals(ready), "use the ready picture instead of repeating the old BMP");
    assert.equal(s.device.draws, 2);
    assert.equal(clients.get("paper").retryButton, false);
    return { guid, status: 304 };
  },
});

for (const ready of [true, false]) wakeMatrix.push({
  name: `a hide after 5350 ms reselects inside the remaining grace, successor cached ${ready}`,
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    await s.device.wake();
    clients.pause("paper", true);
    await waitFor(() => !op.jobs.pending.size);
    op.prewarm = () => {};
    await s.clock.advance(60_000);
    const button = { wake: "button" };
    await s.device.probe(button);
    await op.jobs.clear();
    if (ready) await op.rendered("paper", "c");
    const render = s.render.renderSpectra;
    s.render.renderSpectra = async (file, options) => {
      await s.clock.advance(5350);
      if (file === "b") clients.hide("paper", "B", "device");
      return render(file, options);
    };
    const answer = await s.device.real(button);
    s.render.renderSpectra = render;
    assert.deepEqual([answer.status, s.current()?.guid, clients.get("paper").retryButton],
      ready ? [200, "c", false] : [304, "a", true]);
    return { guid: "c", status: ready ? 304 : 200 };
  },
});

wakeMatrix.push({
  name: "Back to the photos during a failing button write survives rollback and restart",
  async run(s) {
    const { clients, openpaper: op } = s.frames();
    clients.pause("paper", true);
    await s.device.wake();
    await s.call("POST", paperPath + "/comparison-card");
    const key = op.request("paper", "a", true).key;
    await s.clock.advance(60_000);
    await s.device.wake();
    await s.clock.advance(60_000);
    const save = clients.save.bind(clients);
    const release = op.jobs.release.bind(op.jobs);
    let released, click;
    op.jobs.release = (frame, id) => {
      released = id;
      release(frame, id);
    };
    clients.save = async () => {
      if (s.current()?.guid !== "b") return save();
      clients.save = save;
      assert.equal(clients.view("paper").testCard, true);
      click = (await s.call("DELETE", paperPath + "/comparison-card")).body;
      throw new Error("synthetic delivery write failure");
    };
    assert.equal((await s.device.wake({ wake: "button" })).status, 500);
    assert.deepEqual(click, { ok: true, ended: true });
    assert.equal(released, key);
    assert.equal(clients.get("paper").testCard, false);
    await s.restart();
    const c = s.frames().clients.get("paper");
    assert.deepEqual([c.testCard, c.comparisonPhoto, c.pictureActions?.at(-1)?.kind], [false, null, "Photo again"]);
    return { guid: "a", status: 200 };
  },
});

wakeMatrix.push({
  name: "stop flushes a rolled-back offer after the second answer write fails",
  async run(s) {
    const { clients } = s.frames();
    clients.pause("paper", true);
    await s.device.wake();
    await s.clock.advance(60_000);
    const before = playback(s);
    const alarm = clients.get("paper").nextFetchAt;
    const save = clients.save.bind(clients);
    let pass = 0;
    const secondPass = async () => {
      if (s.current()?.guid !== "b") return save();
      if (++pass === 2) throw new Error("synthetic second pass failure");
      await save();
      // The coalesced pointer write runs during pass one. Drain it, so
      // only a new save scheduled by the rollback can correct the file.
      clients.save = save;
      await s.clock.advance(3100);
      await clients.saving;
      clients.save = secondPass;
    };
    clients.save = secondPass;
    assert.equal((await s.device.wake({ wake: "button" })).status, 500);
    clients.save = save;
    assert.equal(pass, 2);
    assert.equal((await s.disk()).clients.paper.current.guid, "b");
    assert.deepEqual(playback(s), before);
    await s.restart();
    assert.deepEqual(playback(s), before);
    const stored = (await s.disk()).clients.paper;
    assert.equal(stored.nextFetchAt, alarm);
    assert.equal(stored.lastPicture.etag, before.current?.etag);
    assert.equal(stored.wake.offered, undefined);
    return { guid: "a", status: 200 };
  },
});

test("OpenPaper: bound Last-Modified history while retaining every referenced tag", async t => {
  const s = await stack(t);
  await s.device.wake();
  await s.clock.advance(60_000);
  await s.device.wake({ wake: "button" });
  const client = () => s.frames().clients.get("paper");
  const c = client();
  const tag = (/** @type {number} */ n) => '"' + n.toString(16).padStart(64, "0") + '"';
  const real = s.device.etag;
  assert.ok(c.current && c.wake?.offered && c.wake.real && c.validatedPicture && c.lastPicture && real);
  // Distinguish the references even when some coincide on a normal wake.
  c.current = { ...c.current, etag: tag(1) };
  c.wake.offered = { ...c.wake.offered, etag: tag(2) };
  c.wake.real.validator = tag(3);
  c.wake.base.current = { ...c.current, etag: tag(4) };
  c.pictureActions = [{ id: 8, kind: "Choose photo", at: s.clock.now(), etag: tag(5), deliveredAt: null }];
  const keep = { ...c.modified };
  for (let i = 1; i <= 5; i++) keep[tag(i)] = 100 + i;
  c.modified = { ...keep };
  for (let i = 6; i <= 105; i++) c.modified[tag(i)] = 100 + i;
  await s.frames().clients.save();
  await s.restart();
  const check = (/** @type {Record<string,number>} */ dates) => {
    for (const [id, second] of Object.entries(keep)) assert.equal(dates[id], second, id);
    assert.equal(dates[tag(6)], undefined);
    assert.equal(dates[tag(105)], 205);
    assert.ok(Object.keys(dates).length <= Object.keys(keep).length + 32);
  };
  check(client().modified ?? {});
  const head = await s.call("HEAD", s.credentials.path, undefined, s.device.headers());
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("etag"), real);
  assert.equal(head.headers.get("last-modified"), new Date(keep[real] * 1000).toUTCString());
  // HEAD alone must also evict, including when a known tag becomes recent again.
  assert.equal(client().modified?.[tag(74)], undefined);
  await s.patch({ brightness: 1.2 });
  const fresh = await s.call("HEAD", s.credentials.path, undefined, s.device.headers());
  assert.notEqual(fresh.headers.get("etag"), real);
  assert.equal(client().modified?.[tag(75)], undefined);
  check((await s.disk()).clients.paper.modified);
});

// Fable round. The matrix names cases. These seeded sequences do not: wakes
// of every reason with lost bodies and retries, page actions before a wake and
// between its legs, restarts, evictions, a renderer without room, a hidden or
// removed photo, pause and test mode, in an order nobody chose. After every
// leg they check what must hold whatever came before:
//   1. every answer is 200 or 304, and a 304 never meets an empty panel (the firmware double asserts that);
//   2. a probe commits nothing, and a page action alone never moves the pointer;
//   3. one wake moves the pointer at most once, plus once per navigation, hide or removal made during it;
//   4. on a paused or test-mode frame a wake moves it only for a reason: a person's navigation, a photo that
//      left, or (a timer) a step a press is owed; motion and reset never pay that step;
//   5. a card asked for during a wake outlives it and leaves no step owed; no other wake drops a card, except
//      a timer paying the step of a press that found it, or a comparison whose source left;
//   6. a chosen photo comes with the next answered 200 unless a card covers it;
//   7. no alarm falls into the night outside test mode, with the draw counted;
//   8. the panel never redraws the bytes it shows;
//   9. sleep follows what is outstanding: 60 s while a step or an upgrade is owed, the interval on a paused
//      frame that confirmed its picture with nothing open;
//  10. with the renderer back the frame ends on the server's last offer, nothing owed, on an eligible photo.
// A second wake starts at least 31 s after the one before: two presses inside the wake windows share one
// decision by contract (tested by name above).
const SEQUENCE_SEEDS = 16;
const SEQUENCE_STEPS = 40;
const viennaClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const inDefaultNight = (/** @type {number} */ at) => { const time = viennaClock.format(at); return time >= "23:00" || time < "07:00"; };

for (let seed = 1; seed <= SEQUENCE_SEEDS; seed++)
  test(`OpenPaper sequences: seed ${seed} keeps the delivery invariants`, async (t) => {
    const s = await stack(t);
    let state = (seed * 7919 + 13) >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let v = Math.imul(state ^ (state >>> 15), 1 | state);
      v = (v + Math.imul(v ^ (v >>> 7), 61 | v)) ^ v;
      return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
    };
    /** @template T @param {T[]} list @returns {T} */
    const pick = (list) => list[Math.floor(random() * list.length)];
    /** @type {string[]} */
    const trail = [];
    const note = (/** @type {string} */ line) => trail.push(`${new Date(s.clock.now()).toISOString().slice(11, 19)} ${line}`);
    const fail = (/** @type {string} */ message) => assert.fail(`${message}\n  seed ${seed}, last steps:\n  ${trail.slice(-30).join("\n  ")}`);
    const client = () => s.frames().clients.get("paper");
    const pointer = () => client().current?.guid ?? null;
    const paused = () => client().paused === true;
    const testing = () => { const mode = client().testMode; return !!mode && mode.until > s.clock.now(); };
    const card = () => s.frames().openpaper.playback("paper").card !== null;
    const renderer = { photo: s.render.renderSpectra, card: s.render.renderSpectraCard };
    let noRoom = false;
    s.render.renderSpectra = async (file, options) => { if (noRoom) throw busy(); return renderer.photo(file, options); };
    s.render.renderSpectraCard = async (options) => { if (noRoom) throw busy(); return renderer.card(options); };
    await s.patch({ interval_min: 30 });
    // What the checks need to know of the past. `nav`: a person's request, a hide or a removal that may move
    // the pointer at a later wake. `owed`: a press answered without its step. `choice`: a photo asked for.
    /** @type {{nav: boolean, owed: boolean, choice: string|null, card: boolean, established: boolean, left: Set<string>, removed: WakeStack["photos"][number]|null}} */
    const model = { nav: false, owed: false, choice: null, card: false, established: false, left: new Set(), removed: null };
    const page = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body = undefined) => {
      const reply = await s.call(method, paperPath + path, body);
      note(`page ${method} ${path || "/"} ${body === undefined ? "" : JSON.stringify(body)} -> ${reply.status}`);
      return reply;
    };
    /** One thing a person or the surroundings do. @param {boolean} inWake @returns {Promise<number>} pointer moves it may explain */
    const act = async (inWake) => {
      const kind = pick(["setting", "setting", "look", "frame look", "choose", "step", "clear", "test card", "comparison", "back",
        "pause", "test mode", "hide", "show", "evict", "no room", "restart", "lost picture", "album"]);
      if (kind === "setting") await page("PATCH", "", { settings: { brightness: pick([0.9, 1, 1.1, 1.2]) } });
      else if (kind === "look") await page("PATCH", `/photos/${pick(["a", "b", "c", "d"])}/look`, { look: pick(["vivid", "natural", null]) });
      else if (kind === "frame look") await page("PATCH", "", { settings: { look: pick(["natural", "vivid"]) } });
      else if (kind === "choose" || kind === "step") {
        const reply = await page("POST", "/next", kind === "step" ? { step: pick([1, -1]) } : { photo: pick(["a", "b", "c", "d"]) });
        if (reply.status !== 200) return 0;
        Object.assign(model, { nav: true, owed: false, card: false, choice: reply.body?.next?.guid ?? null });
        return 1;
      } else if (kind === "clear") {
        await page("POST", "/next", { photo: null });
        Object.assign(model, { owed: false, card: false, choice: null });
      } else if (kind === "test card" || kind === "comparison") {
        // A card replaces a step a press is owed, as every request with a target does.
        if ((await page("POST", kind === "comparison" ? "/comparison-card" : "/test-card")).status === 200)
          Object.assign(model, { owed: false, card: true });
      } else if (kind === "back") {
        if ((await page("DELETE", "/comparison-card")).body?.ended) model.owed = false;
        model.card = card();
      } else if (kind === "pause") await page("POST", "/commands", { name: paused() ? "resume" : "pause" });
      else if (kind === "test mode") await page("POST", "/test-mode", { enabled: !testing() });
      else if (kind === "hide" && model.left.size < 2) {
        const guid = pick(["a", "b", "c", "d"]);
        if (!s.frames().clients.hide("paper", guid.toUpperCase(), "device")) return 0;
        note(`left out ${guid}`);
        model.left.add(guid);
        Object.assign(model, { nav: true, card: card(), choice: model.choice === guid ? null : model.choice });
        return 1;
      } else if (kind === "show") {
        const guid = [...model.left].find(key => key !== model.removed?.guid);
        if (guid && s.frames().clients.unhide("paper", guid.toUpperCase(), "device")) { note(`shown again ${guid}`); model.left.delete(guid); }
      } else if (kind === "evict") { await s.frames().openpaper.jobs.clear(); note("render cache cleared"); }
      else if (kind === "no room") { noRoom = !noRoom; note(`renderer ${noRoom ? "has no room" : "is back"}`); }
      else if (kind === "restart") { await s.restart(); note("restart"); }
      else if (kind === "lost picture" && !inWake) { s.device.error(); note("the panel lost its picture"); }
      else if (kind === "album") {
        const at = s.photos.findIndex(photo => photo.guid === "d");
        if (at >= 0 && model.left.size < 2) {
          model.removed = s.photos.splice(at, 1)[0];
          note("the album lost d");
          model.left.add("d");
          Object.assign(model, { nav: true, card: false, choice: model.choice === "d" ? null : model.choice });
          return 1;
        }
        if (at < 0 && model.removed) {
          s.photos.push(model.removed);
          model.removed = null;
          note("the album has d again");
          if (!s.frames().clients.hiddenFor("paper").has("D")) model.left.delete("d");
        }
      }
      return 0;
    };
    /** One wake as the firmware makes it: probe, real GET, up to two retries of a lost body.
     * @param {string} reason @param {number} lostBodies @param {boolean} interleave page actions between its legs */
    const wake = async (reason, lostBodies, interleave) => {
      const device = s.device;
      device.wakes++;
      const options = { wake: reason };
      const from = pointer();
      const owedAtStart = model.owed;
      const shown = device.bmp;
      const drawn = device.draws;
      let at = from, moves = 0, allowed = 1, movedWhileHeld = false, navAfterMove = false, cardAskedInside = false;
      let withoutRoom = noRoom;
      const before = playback(s);
      const probe = await device.probe(options).catch(() => null);
      if (probe && model.established && probe.status !== 200 && probe.status !== 304) fail(`the probe was answered ${probe.status}`);
      assert.deepEqual(playback(s), before, `seed ${seed}: a probe commits nothing`);
      const between = async () => {
        if (!interleave || random() >= 0.45) return;
        const hadCard = model.card;
        const explains = await act(true);
        allowed += explains;
        if (explains) navAfterMove = true;
        if (!hadCard && model.card) cardAskedInside = true;
        if (pointer() !== at) fail(`a page action alone moved the pointer from ${at} to ${pointer()}`);
      };
      await between();
      /** @type {Awaited<ReturnType<typeof device.real>>|null} */
      let last = null;
      for (let attempt = 0; ; attempt++) {
        const reply = last = await device.real({ ...options, failDownload: attempt < lostBodies,
          headers: { "X-OpenPaper-WiFi-RSSI": String(-68 - attempt) } });
        const c = client();
        note(`${reason} leg ${attempt}: ${reply.status}${reply.retryable ? ", body lost" : ""}, sleep ${device.sleep}, pointer ${pointer()}` +
          `${c.testCard ? ", card" : ""}${c.retryButton ? ", step owed" : ""}`);
        if (reply.status !== 200 && reply.status !== 304) fail(`a ${reason} fetch was answered HTTP ${reply.status}`);
        if (pointer() !== at) {
          moves++;
          at = pointer();
          navAfterMove = false;
          movedWhileHeld ||= paused() || testing();
        }
        withoutRoom ||= noRoom;
        const answered = !reply.retryable;
        if (answered && reply.status === 200 && device.draws > drawn && shown && device.bmp && shown.equals(device.bmp) &&
            !device.bmp.equals(cardTemplate)) // the synthetic card ignores its settings, the real one does not
          fail("the panel redrew the bytes it showed");
        if (!testing()) {
          const alarm = s.clock.now() + device.sleep * 1000;
          for (const draw of [0, answered && reply.status === 200 ? 37_000 : 0])
            if (inDefaultNight(alarm + draw)) fail(`the alarm falls into the night: ${viennaClock.format(alarm + draw)}`);
          const morning = viennaClock.format(alarm) === "07:00";
          const outstanding = c.retryButton || c.lastPicture?.upgrade;
          if (answered && outstanding && device.sleep !== 60 && !morning && !inDefaultNight(s.clock.now() + 114_000))
            fail(`a step or an upgrade is outstanding but the frame sleeps ${device.sleep} s`);
          const open = (c.pictureActions ?? []).some(action => !action.cancelled && action.deliveredAt === null);
          if (answered && paused() && !withoutRoom && reply.status === 304 && device.etag === c.lastPicture?.etag &&
              !outstanding && !open && device.sleep !== 1800 && !morning)
            fail(`nothing is outstanding on a paused frame but it sleeps ${device.sleep} s`);
        }
        if (answered || attempt === 2) {
          if (reply.failed) device.error();
          break;
        }
        await between();
        await s.clock.advance(attempt === 0 ? 1000 : 3000);
      }
      if (moves > allowed) fail(`${moves} pointer moves in one ${reason} wake, ${allowed} explained: ${from} -> ${at}`);
      if (reason !== "button" && moves && from !== null && !model.nav &&
          !(reason === "timer" && (owedAtStart || model.owed || !movedWhileHeld)))
        fail(`a ${reason} wake moved a held frame without a reason: ${from} -> ${at}`);
      if (cardAskedInside && model.card && !client().testCard) fail("a card the page asked for during the wake was dropped by it");
      if (cardAskedInside && model.card && client().retryButton) fail("a press superseded by a card left a step owed");
      if (reason !== "button" && model.card && !client().testCard && !(reason === "timer" && owedAtStart))
        fail(`a ${reason} wake dropped the card the page asked for`);
      if (!cardAskedInside) model.card = card();
      const answered = last && !last.retryable;
      if (answered && last?.status === 200 && model.choice && !withoutRoom && !client().testCard &&
          !model.left.has(model.choice) && pointer() !== model.choice)
        fail(`the chosen ${model.choice} did not come: pointer ${pointer()}`);
      if (pointer() === model.choice) model.choice = null;
      if (moves) {
        model.nav = navAfterMove;
        if (reason === "button" || reason === "timer") model.owed = false;
      }
      if (reason === "button" && !moves && !cardAskedInside) model.owed = true;
      if (answered && device.bmp) model.established = true;
    };

    for (let step = 0; step < SEQUENCE_STEPS; step++) {
      const what = pick(["wake", "wake", "wake", "act", "act", "time"]);
      if (what === "act") await act(false);
      else if (what === "time") {
        const alarm = Number(client().nextFetchAt);
        await s.clock.advance(pick([5000, 61_000, 600_000, 3 * 3_600_000, alarm > s.clock.now() ? alarm - s.clock.now() : 61_000]));
      } else {
        const reason = pick(["timer", "timer", "timer", "button", "button", "motion", "reset"]);
        await s.clock.advance(reason === "button" ? 31_000 : 61_000);
        await wake(reason, pick([0, 0, 0, 1, 2, 3]), random() < 0.6);
      }
    }
    noRoom = false;
    if (testing()) await page("POST", "/test-mode", { enabled: false });
    note("settling");
    let settled = false;
    for (let n = 0; n < 12 && !settled; n++) {
      const alarm = Number(client().nextFetchAt);
      await s.clock.advance(alarm > s.clock.now() ? alarm - s.clock.now() : 61_000);
      const held = pointer();
      await wake("timer", 0, false);
      const c = client();
      settled = s.device.etag === c.lastPicture?.etag && !c.retryButton && !c.lastPicture?.upgrade &&
        (!paused() || pointer() === held);
    }
    if (!settled) fail("the frame did not settle on the server's last offer");
    const end = client();
    if (!end.testCard && end.current && model.left.has(end.current.guid)) fail(`settled on ${end.current.guid}, which the frame leaves out`);
  });

propertySequences(stack, upgradeCaptions);

/**
 * What pixdcon says of a frame's next timer wake (`upcoming`, PIXD-219 round 3: what the page shows as "Up next"),
 * taken before that wake, to be held against what the wake then does. It is said for a frame that holds what it was
 * handed last and brings nothing new along. Outside it, and so not compared (null): a following wake with headers
 * of its own (`next.headers`: a sensor turn, a low battery), and a frame that lost its picture or never took the
 * last answer (its validator is not that answer's).
 *
 * @param {WakeStack} s @param {FollowingTimer} next
 */
function foretold(s, next) {
  const op = s.frames().openpaper;
  const c = s.frames().clients.get("paper");
  if (next.headers || s.device.etag !== (c.lastPicture?.etag ?? null)) return null;
  const record = structuredClone(c);
  const said = op.upcoming("paper");
  assert.deepStrictEqual(s.frames().clients.get("paper"), record, "saying it leaves the frame's record as it is");
  const snapshot = JSON.stringify(playback(s));
  return {
    said,
    /** @param {{status: number}} reply the following timer wake's answer */
    holds(reply) {
      const label = `said before the wake: ${JSON.stringify(said)}`;
      if (!said.change) {
        assert.equal(reply.status, 304, `no change was said, ${label}`);
        return;
      }
      // A change was said: the frame got a picture. A 304 is taken for no prediction (PIXD-219 round 4: a render
      // that is not there in time would be the one way to it, and no row of the matrix has that; one that gets it
      // has to say so itself).
      assert.equal(reply.status, 200, `a change was said, ${label}`);
      // The picture that was said, in the render that was said: or, where pixdcon named one, the stand-in that goes
      // out first while that render is not made (a frame that names no picture).
      const got = op.handed("paper");
      const last = s.frames().clients.get("paper").lastPicture;
      assert.deepEqual([got?.kind, got?.guid], [said.kind, said.guid], label);
      assert.equal(last?.key, last?.upgrade ? said.standIn : said.key, label);
    },
    /** Asking changed nothing. */
    untouched: () => assert.equal(JSON.stringify(playback(s)), snapshot, "what is said of the next wake commits nothing"),
  };
}

/** How many rows of the matrix ran, and in how many of them what was said of the next wake was held against it. */
const matrixRuns = { ran: 0, compared: 0 };

for (const row of wakeMatrix)
  test(`OpenPaper wake matrix: ${row.name}`, async (t) => {
    const s = await stack(t, row.start);
    const next = await row.run(s);
    const at = Number(s.frames().clients.get("paper").nextFetchAt);
    assert.ok(at > s.clock.now(), "real leg persisted its next alarm");
    await s.clock.advance(at - s.clock.now());
    const before = playback(s);
    const said = foretold(s, next);
    said?.untouched();
    const draws = s.device.draws;
    const validator = s.device.etag;
    const reply = await s.device.wake({ headers: next.headers, between: async () => {
      assert.deepEqual(playback(s), before, "the next probe commits nothing");
    } });
    assert.equal(reply.status, next.status, "following timer");
    assert.equal(s.current()?.guid ?? null, next.guid);
    assert.equal(s.device.draws, draws + Number(next.status === 200));
    assert.equal(s.device.etag === validator, next.status === 304);
    const saved = (await s.disk()).clients.paper;
    assert.equal(saved.lastPicture.etag, s.device.etag);
    assert.equal(saved.retryButton, false);
    await next.check?.();
    // What pixdcon said this wake would bring is what it brought (PIXD-219: the page says it as "Up next").
    said?.holds(reply);
    matrixRuns.ran += 1;
    matrixRuns.compared += Number(said !== null);
  });

test("OpenPaper wake matrix: what pixdcon says of the next timer wake was held against the real wake in nearly every row", (t) => {
  t.diagnostic(`${matrixRuns.compared} of ${matrixRuns.ran} rows that ran were compared`);
  // (Only when the whole matrix ran: a single row asked for by name proves nothing of the others.)
  if (matrixRuns.ran < wakeMatrix.length) return;
  // (The others: a following wake that brings a sensor turn or headers of its own, and a frame that lost its picture.)
  assert.ok(matrixRuns.compared >= wakeMatrix.length * 0.75, `${matrixRuns.compared} of ${wakeMatrix.length} rows compared`);
});
