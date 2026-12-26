/**
 * The photo frames of the Display Admin (web/frames/frames.js, PIXD-136; a
 * page of their own at first, /frames.html, which now sends on to Displays):
 * the module is served next to the device app and loaded by index.html, and
 * every API call it makes is a route the frames API declares, with the
 * method the route takes. Its own listeners (click, submit, input), the
 * settle time of an edit and its 5 s poll only call these routes and redraw
 * from the answer. Settings save on change: the page has no Save, Revert or
 * "Send to the frame"; the queue that sends them is web/frames/saver.js,
 * driven in test/frames/saver.test.js.
 *
 * Owner: frames worker.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { HttpServer } from "../../src/api/http-server.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import { TRANSFER_DRAW_MS } from "../../src/frames/openpaper.js";
import { CHANGE_TIMEOUT_MS, GET_TIMEOUT_MS, SYNC_TIMEOUT_MS, call, reason, syncNote, timedOut } from "../../web/frames/api.js";
import { tabletStyle } from "../../web/frames/crop-preview.js";
import { taken, tileDate } from "../../web/frames/dates.js";
import { clockShort, esc } from "../../web/js/format.js";

// Browser helpers use DOM types; load them without pulling those into Node's typecheck.
/** @type {any} */
const { icon, setAttr, setClass, setHtml } = await import(new URL("../../web/js/dom.js", import.meta.url).href);
/** @type {any} */
/** @type {any} */
const parts = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */
const looksPart = await import(new URL("../../web/frames/looks.js", import.meta.url).href);
/** @type {any} */
const rendersPart = await import(new URL("../../web/frames/renders.js", import.meta.url).href);

const webRoot = resolve(fileURLToPath(new URL("../../web", import.meta.url)));
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** Routes the frames API declares, without starting it. */
function declared() {
  const server = new HttpServer({ port: 0, webRoot, logger: quiet, position: () => "e-0" });
  registerFrameRoutes(server, /** @type {any} */ ({ clients: {} }));
  return server.routes().map(({ method, path }) => ({
    method,
    regex: new RegExp(`^${path.split("/").map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.]/g, "\\."))).join("/")}$`),
  }));
}

test("frames page: OpenPaper status line (test mode's time left, delivery state), its next fetch with a countdown where \"Up next\" is, the switch's sleeping hint; none of it for other types", async () => {
  const { openPaperStatusHtml, openPaperFetchHtml, openPaperFetchItem, openPaperWhenHtml, openPaperModeHintHtml, openPaperLiveText, openPaperTesting, openPaperCountdown, OPENPAPER_TRANSFER_DRAW_MS } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const now = Date.parse("2026-12-18T12:00:00Z");
  const frame = {
    name: "paper", type: "openpaper", lastSeenAt: now - 60_000,
    testMode: { startedAt: now, until: now + 15 * 60_000 },
    nextFetchAt: now + 3 * 60 * 60_000,
    state: { volts: 4.05, usb: true, charging: false },
    pictureActions: [{ kind: "Next photo", status: "pending" }, { kind: "Settings: dither", status: "delivered", deliveredAt: now - 5000 }],
  };
  // One line of items (PIXD-186), not paragraphs: test mode with its time left, and the changes.
  const html = openPaperStatusHtml(frame, now);
  assert.doesNotMatch(html, /<p[ >]/, "a line of items, no loose paragraphs");
  assert.match(html, /class="fp-s on"[^>]*>.*<b>Test mode<\/b><span>ends in <span class="num" data-op-countdown="\d+">15:00<\/span>/);
  // Each thing once (PIXD-219): when it was seen and its battery are in the page's head, its next fetch is where
  // "Up next" is. The line under the picture says none of them again.
  assert.doesNotMatch(html, /Seen|Next fetch|Battery|4\.05 V|data-ago=/);
  // The next fetch: the clock and a countdown the page's ticker counts; beyond the hour it reads as a length of
  // time, not as "180:00".
  assert.match(openPaperFetchHtml(frame, now), /^<span class="num">\d\d:\d\d<\/span> · in <span class="num" data-op-countdown="\d+">3 h<\/span>$/);
  assert.match(openPaperFetchItem(frame, now), /^<span class="fp-s"><span class="fp-k">Next fetch<\/span><span class="fp-v"><span class="num">\d\d:\d\d<\/span> · in <span class="num" data-op-countdown="\d+">3 h<\/span><\/span><\/span>$/);
  // Beside the picture it is the one thing said large: the clock, and under it how long that is from now.
  assert.match(openPaperWhenHtml(frame, now), /^<b class="num">\d\d:\d\d<\/b><span>in <span class="num" data-op-countdown="\d+">3 h<\/span><\/span>$/);
  // What waits for the frame leads; every recent change with how it stands unfolds from it, newest first.
  assert.match(html, /<details class="fp-s fp-change fp-more wait"><summary data-act="fp-changes" data-name="paper">.*<b>Next photo<\/b><span>waiting for the frame<\/span>/);
  assert.match(html, /<li>Settings changed \(Mixing method\) · delivered<\/li><li>Next photo · waiting for the frame<\/li>/);
  assert.match(openPaperStatusHtml(frame, now, { changesOpen: true }), /<details class="fp-s fp-change fp-more wait" open>/);
  const two = { ...frame, pictureActions: [{ kind: "Next photo", status: "pending" }, { kind: "Test card", status: "pending" }] };
  assert.match(openPaperStatusHtml(two, now), /<b>2 changes<\/b><span>waiting for the frame<\/span>/);
  const done = { ...frame, pictureActions: [{ kind: "Choose photo", status: "delivered", deliveredAt: now - 5000 }] };
  assert.match(openPaperStatusHtml(done, now), /<span class="fp-s fp-change ok"><span class="fp-l">.*<b>Chosen photo<\/b><span>delivered <span class="num" data-ago="\d+"><\/span><\/span><\/span><\/span>$/);
  assert.doesNotMatch(openPaperStatusHtml(done, now), /<details/, "one change needs no list");
  assert.doesNotMatch(openPaperStatusHtml({ ...frame, pictureActions: [] }, now), /fp-change/);
  // Normal operation and nothing changed: nothing to say, and the line is out of sight.
  assert.equal(openPaperStatusHtml({ ...frame, testMode: null, pictureActions: [] }, now), "");
  // A fetch whose time has passed is said as that, never counted down below nothing.
  assert.match(openPaperFetchHtml({ ...frame, nextFetchAt: now - 1000 }, now), /^due since <span class="num">\d\d:\d\d<\/span>$/);
  assert.match(openPaperFetchItem({ ...frame, nextFetchAt: now - 1000 }, now), /Next fetch<\/span><span class="fp-v">due since <span class="num">\d\d:\d\d<\/span>/);
  assert.match(openPaperWhenHtml({ ...frame, nextFetchAt: now - 1000 }, now), /^<span>due since<\/span><b class="num">\d\d:\d\d<\/b>$/);
  // … with its day when that was not today: a frame that was not heard of for days was not due "since 21:02".
  const day = 86_400_000;
  assert.match(openPaperFetchHtml({ ...frame, nextFetchAt: now - day }, now), /^due since yesterday <span class="num">\d\d:\d\d<\/span>$/);
  assert.match(openPaperWhenHtml({ ...frame, nextFetchAt: now - day }, now), /^<span>due since yesterday<\/span><b class="num">\d\d:\d\d<\/b>$/);
  assert.match(openPaperWhenHtml({ ...frame, nextFetchAt: now - 4 * day }, now), /^<span>due since \d\d? [A-Z][a-z]{2}<\/span><b class="num">\d\d:\d\d<\/b>$/);
  assert.match(openPaperFetchItem({ ...frame, nextFetchAt: now - 4 * day }, now), /Next fetch<\/span><span class="fp-v">due since \d\d? [A-Z][a-z]{2} <span class="num">\d\d:\d\d<\/span>/);
  assert.equal(openPaperCountdown(frame.testMode.until, now + 60_000), "14:00");
  assert.equal(openPaperCountdown(now, now + 1), "0:00");
  assert.equal(openPaperCountdown(now + 59 * 60_000 + 59_000, now), "59:59");
  assert.equal(openPaperCountdown(now + 3 * 3600_000 + 12 * 60_000, now), "3 h 12 min");
  // The hint under the switch: a sleeping frame takes test mode only when it wakes. What the mode costs is not
  // said while it is not measured (its own test below): the hint is that one line.
  const hint = openPaperModeHintHtml(frame, now);
  assert.match(hint, /^<p class="fp-hint warn">.*<span>The frame sleeps until \d\d:\d\d — press reset once to take test mode now\.<\/span><\/p>$/);
  assert.doesNotMatch(hint, /to be measured|battery per hour|wakes every/);
  for (const nextFetchAt of [null, undefined]) {
    // A frame that has not fetched yet: no time is made up. The item says so, the sentence leaves it out.
    assert.match(openPaperFetchItem({ ...frame, nextFetchAt }, now), /title="Known once the frame has fetched a picture"><span class="fp-k">Next fetch<\/span><span class="fp-v">unknown</);
    assert.equal(openPaperFetchHtml({ ...frame, nextFetchAt }, now), "");
    assert.equal(openPaperWhenHtml({ ...frame, nextFetchAt }, now), "<span>at its next fetch</span>");
    const unknown = openPaperModeHintHtml({ ...frame, nextFetchAt }, now);
    assert.match(unknown, /The frame sleeps — press reset once to take test mode now\./);
    assert.doesNotMatch(unknown, /sleeps until/);
  }
  assert.match(openPaperModeHintHtml({ ...frame, lastSeenAt: now }, now), /press reset/);
  assert.equal(OPENPAPER_TRANSFER_DRAW_MS, TRANSFER_DRAW_MS, "the page's transfer/draw allowance mirrors the server");
  for (const delay of [60_000, 60_001, 60_000 + TRANSFER_DRAW_MS]) {
    assert.doesNotMatch(openPaperModeHintHtml({ ...frame, nextFetchAt: now + delay }, now), /press reset/, `a fetch in ${delay} ms needs no reset`);
  }
  assert.match(openPaperModeHintHtml({ ...frame, nextFetchAt: now + 60_000 + TRANSFER_DRAW_MS + 1 }, now), /press reset/);
  assert.doesNotMatch(openPaperModeHintHtml({ ...frame, lastSeenAt: now + 1000 }, now), /press reset/);
  assert.doesNotMatch(openPaperModeHintHtml({ ...frame, lastSeenAt: now + 1000, nextFetchAt: null }, now), /press reset/);
  assert.doesNotMatch(openPaperModeHintHtml({ ...frame, lastSeenAt: now + 1000, nextFetchAt: now + 60_000 }, now), /press reset/);
  // Normal operation: the switch is off and the line has no test mode item; a mode that ran out is off too.
  for (const [normal, at] of /** @type {Array<[any, number]>} */ ([[{ ...frame, testMode: null }, now], [frame, frame.testMode.until]])) {
    assert.equal(openPaperTesting(normal, at), false);
    assert.doesNotMatch(openPaperStatusHtml(normal, at), /Test mode/);
    assert.doesNotMatch(openPaperModeHintHtml(normal, at), /press reset/);
    assert.match(openPaperLiveText(normal, at), /^Normal operation\. 1 change waiting for the frame\.$/);
  }
  assert.equal(openPaperTesting(frame, now), true);
  // What a screen reader hears changes with the mode and with what waits, never with a countdown.
  assert.equal(openPaperLiveText(frame, now), "Test mode is on. 1 change waiting for the frame.");
  assert.equal(openPaperLiveText(frame, now + 1000), openPaperLiveText(frame, now));
  assert.equal(openPaperLiveText(done, now), "Test mode is on.");
  for (const type of ["ipad", "inkplate"]) {
    assert.equal(openPaperStatusHtml({ ...frame, type }, now), "");
    assert.equal(openPaperModeHintHtml({ ...frame, type }, now), "");
    assert.equal(openPaperLiveText({ ...frame, type }, now), "");
    assert.equal(openPaperTesting({ ...frame, type }, now), false);
  }
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  // The switch is OpenPaper's alone, says "Test mode" and whether it is on, and sends the same request as before.
  const card = functionSource(source, "cardHtml");
  assert.match(card, /\$\{paper \? `<div class="fp-mode"><button class="fp-sw" type="button" role="switch" aria-checked="false" data-act="op-mode" data-name="\$\{name\}"><span class="sw-t" aria-hidden="true"><\/span><span>Test mode<\/span><\/button>/);
  // The form's own line says when a changed setting is taken: at the frame's next fetch, with its time (not again on
  // Content, where "Up next" says it right above).
  assert.match(functionSource(source, "paintStatus"), /const at = openPaperFetchHtml\(frame, Date\.now\(\)\);\s*html = `<span>\$\{saver\.fresh \? "Saved · " : ""\}Changes apply on the frame's next fetch\$\{at \? `<span class="fs-at">, \$\{at\}<\/span>` : ""\}\.<\/span>`;/);
  assert.match(await readFile(resolve(webRoot, "frames/frames.css"), "utf8"), /\.adm-fslot\[data-admin-tab="shows"\] \.p-frames \.fs-at\{display:none\}/);
  assert.match(functionSource(source, "paintPanel"), /setAttr\(cq\(card, '\[data-act="op-mode"\]'\), "aria-checked", String\(openPaperTesting\(frame, now\)\)\);/);
  assert.match(source, /call\("POST", `\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(name\)\}\/test-mode`/);
  assert.match(source, /enabled: !\(card\.frame\.testMode\?\.until > Date\.now\(\)\),/);
  assert.match(source, /querySelectorAll\("\[data-op-countdown\]"\)/);
});

test("settings line (PIXD-219 r2, 10): the line with the countdown to the frame's next fetch is no live region; what is news of a change is said once, without the clock, in a line of the card that stays", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const openpaper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const settings = await import(new URL("../../web/frames/settings.js", import.meta.url).href);
  // The line itself, as the form is written: plain. Its countdown changes every second (the page's ticker), and
  // inside a live region every one of those seconds was read out to someone who edits settings.
  const form = settings.formHtml({ name: "paper", type: "openpaper", capabilities: ["images", "battery"], schema: {}, settings: {} }, "fx1");
  assert.match(form, /<div class="fs-h"><h4>Settings<\/h4><p class="fs-status"><\/p><\/div>/);
  assert.doesNotMatch(form.slice(0, form.indexOf("</div>")), /aria-live|role="status"/);
  let clock = Date.parse("2026-12-19T13:28:50Z");
  const line = fakeEl();
  const live = fakeEl();
  /** @type {string[]} */
  const failed = [];
  const saver = { busy: false, note: "", fresh: false, failed: () => failed, pending: () => [] };
  const paintStatus = runInNewContext(`${functionSource(source, "setStatus")}\n${functionSource(source, "paintStatus")}\npaintStatus`, {
    icon, esc, setHtml, labelOf: settings.labelOf, agoHtml: parts.agoHtml, openPaperFetchHtml: openpaper.openPaperFetchHtml,
    markChanged() {}, paintMarks() {}, Date: { now: () => clock },
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => (selector === ".fs-live" ? live : fakeEl()),
  });
  const paper = { name: "paper", type: "openpaper", settingsBy: "server", settings: {}, nextFetchAt: clock + 190_000 };
  /** @type {any} */
  const card = { frame: paper, form: { querySelector: (/** @type {string} */ selector) => (selector === ".fs-status" ? line : null) }, saver, setSaid: null };
  /** One paint; what the screen reader is told by it ("": nothing). */
  const told = () => {
    live.textContent = "";
    paintStatus(card);
    return live.textContent;
  };
  // As the card appears: the sentence that stands there, with the clock that runs. Not news: nothing is said.
  assert.equal(told(), "");
  assert.match(line.innerHTML, /^<span>Changes apply on the frame's next fetch<span class="fs-at">, <span class="num">\d\d:\d\d<\/span> · in <span class="num" data-op-countdown="\d+">3:10<\/span><\/span>\.<\/span>$/);
  // The seconds pass and the line is painted again and again: nothing is said.
  for (let i = 0; i < 5; i++) {
    clock += 1000;
    assert.equal(told(), "", `second ${i + 1}`);
  }
  // A change is saved: each step is said once, and what is said has no clock in it.
  saver.busy = true;
  assert.equal(told(), "Saving…");
  assert.equal(told(), "", "not again");
  [saver.busy, saver.fresh] = [false, true];
  assert.equal(told(), "Saved. Changes apply on the frame's next fetch.");
  assert.match(line.innerHTML, /^<span>Saved · Changes apply on the frame's next fetch<span class="fs-at">, /);
  clock += 1000;
  assert.equal(told(), "", "the clock moved, the news did not");
  // Back to the sentence that stands there: clearing the line says nothing.
  saver.fresh = false;
  paintStatus(card);
  assert.equal(live.textContent, "");
  // What went wrong is said, in the page's words.
  failed.push("interval_min");
  assert.equal(told(), `Not saved: ${settings.labelOf("interval_min")}`);
  failed.length = 0;
  saver.note = "pixdcon does not answer";
  assert.equal(told(), "pixdcon does not answer");
  saver.note = "";
  paintStatus(card);
  // A frame that owns its settings (the iPad): how its last set went, without the time that runs beside it.
  /** @type {any} */
  const pad = { frame: { name: "pad", type: "ipad", settingsBy: "frame", lastSet: null }, form: card.form, saver, setSaid: null };
  const padTold = (/** @type {any} */ lastSet, /** @type {string[]} */ ignored = []) => {
    pad.frame = { ...pad.frame, lastSet, ignored };
    live.textContent = "";
    paintStatus(pad);
    return live.textContent;
  };
  assert.equal(padTold(null), "");
  assert.equal(padTold({ id: 1, status: "pending", args: { interval: 60 }, at: clock }), `Sent, waiting for the frame to take it (${settings.labelOf("interval")})`);
  assert.equal(padTold({ id: 1, status: "done", args: { interval: 60 }, at: clock }), `Sent, the frame took it (${settings.labelOf("interval")})`);
  assert.match(line.innerHTML, /the frame took it <span[^>]*data-ago="\d+"[^>]*>/, "the line shows since when; that time is not said");
  clock += 1000;
  assert.equal(padTold({ id: 1, status: "done", args: { interval: 60 }, at: clock - 1000 }), "", "a second later: nothing new");
  assert.equal(padTold({ id: 2, status: "done", args: { interval: 60 }, at: clock }, ["interval"]), `Sent, the frame did not take: ${settings.labelOf("interval")}`);
  assert.match(padTold({ id: 3, status: "failed", args: { interval: 60 }, at: clock }), /^Not taken \(.*\): the frame was not reachable within 30 s and keeps its values\.$/);
  // An Inkplate: saved, and when the frame takes it.
  /** @type {any} */
  const ink = { frame: { name: "ink", type: "inkplate", settingsBy: "server", settings: { sync_at: "03:30" } }, form: card.form, saver, setSaid: "" };
  saver.fresh = true;
  live.textContent = "";
  paintStatus(ink);
  assert.equal(live.textContent, "Saved. The frame takes it at its next sync (03:30).");
  saver.fresh = false;
  // The line that says it stays in the card while the form is built anew (a region written together with its
  // text can go unheard), right after the form.
  const cardHtml = runInNewContext(`${functionSource(source, "cardHtml")}\ncardHtml`, { esc, icon });
  assert.match(cardHtml({ name: "paper", type: "openpaper", capabilities: ["images"] }, "fx1"), /<div class="fc-settings" id="fx1-more"><\/div>\s*<p class="vh fs-live" aria-live="polite"><\/p>/);
  assert.doesNotMatch(await readFile(resolve(webRoot, "frames/settings.js"), "utf8"), /class="fs-status"[^>]*(?:aria-live|role=)/);
});

test("frames page: every call(method, path) of the page is a declared frames route with that method", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  // Send a photo (send.js) has its frame's address in `base`, and its upload is a POST of its own kind.
  const send = (await readFile(resolve(webRoot, "frames/send.js"), "utf8")).replaceAll("${base}", "/api/v2/frames/clients/x");
  const calls = [...source.matchAll(/call\("([A-Z]+)",\s*(?:`([^`]+)`|"([^"]+)")/g)].map(([, method, template, plain]) => ({
    method,
    // ${…} parts are names: any one segment; a query never selects a route
    path: (template ?? plain).replace(/\$\{[^}]+\}/g, "x").replace(/\?.*$/, ""),
  }));
  assert.ok(calls.length >= 8, `found ${calls.length} calls`);
  assert.match(send, /=> upload\(`\/api\/v2\/frames\/clients\/x\/photos`, file, closed\.signal\)/);
  assert.match(send, /const url = `\/api\/v2\/frames\/clients\/x\/crops\/\$\{encodeURIComponent\(id\)\}`;/);
  calls.push(
    ...[...send.matchAll(/call\("([A-Z]+)",\s*`([^`]+)`/g)].map(([, method, path]) => ({ method, path: path.replace(/\$\{[^}]+\}/g, "x") })),
    { method: "POST", path: "/api/v2/frames/clients/x/photos" },
    ...["GET", "PUT"].map((method) => ({ method, path: "/api/v2/frames/clients/x/crops/x" })),
  );
  // Remove is asked for by a button alone; a dialog that closes only lets go of its draft.
  const about = calls.filter(({ path }) => path.startsWith("/api/v2/frames/clients/x/photos/x")).map(({ method, path }) => `${method} ${path.slice("/api/v2/frames/clients/x/photos/x".length)}`);
  assert.deepEqual(about.sort(), ["DELETE ", "DELETE /draft", "PATCH /look", "POST /copy"]);
  // The gallery (gallery.js, PIXD-212) asks for the album's photos, for what a frame may show, and for its steps; what
  // it does to one frame goes through the page. Its model asks for nothing.
  const gallery = [...(await readFile(resolve(webRoot, "frames/gallery.js"), "utf8")).matchAll(/call\("([A-Z]+)",\s*(?:`([^`]+)`|"([^"]+)")/g)].map(([, method, template, plain]) => ({ method, path: (template ?? plain).replace(/\$\{[^}]+\}/g, "x") }));
  assert.deepEqual([...new Set(gallery.map(({ method, path }) => `${method} ${path}`))].sort(), ["GET /api/v2/frames/clients/x/photos", "GET /api/v2/frames/photos", "POST /api/v2/frames/hidden/set"]);
  calls.push(...gallery);
  assert.ok(calls.some(({ method, path }) => method === "POST" && path === "/api/v2/frames/clients/x/next"));
  assert.doesNotMatch(await readFile(resolve(webRoot, "frames/gallery-model.js"), "utf8"), /\bcall\(|\bfetch\(|addEventListener|document/);
  const routes = declared();
  // The battery's two calls (PIXD-219) are held to the frames API like every other call (it declares both routes
  // since PIXD-218; PIXD-219 r2, 17: an exception for them let the page call routes that were not there).
  assert.deepEqual(calls.filter(({ path }) => path.endsWith("/power")).map(({ method, path }) => [method, path]).sort(), [["GET", "/api/v2/frames/clients/x/power"], ["POST", "/api/v2/frames/clients/x/power"]]);
  for (const { method, path } of calls) assert.ok(routes.some((route) => route.method === method && route.regex.test(path)), `${method} ${path} is a frames route`);
  // … and the one query the page sends with the record's question is the route's own.
  assert.match(source, /call\("GET", `\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(name\)\}\/power\?intervals=\$\{intervals\}`\)/);
  // Without its routes a call is not let through: what this test proves of every call it proves of these two.
  const without = routes.filter((route) => !route.regex.test("/api/v2/frames/clients/x/power"));
  assert.deepEqual(calls.filter(({ method, path }) => !without.some((route) => route.method === method && route.regex.test(path))).map(({ method, path }) => `${method} ${path}`).sort(), ["GET /api/v2/frames/clients/x/power", "POST /api/v2/frames/clients/x/power"]);
  // Pictures the page shows.
  for (const path of ["/api/v2/frames/clients/x/preview.png", "/api/v2/frames/clients/x/wedge.png", "/api/v2/frames/photos/x.jpg"])
    assert.ok(routes.some((route) => route.method === "GET" && route.regex.test(path)), path);
});

test("frames page: the Devices page loads the frames module (Displays today) and leaves it a slot; frames.html sends on to Displays; the fonts are served", async (t) => {
  const server = new HttpServer({ port: 0, host: "127.0.0.1", webRoot, logger: quiet, position: () => "e-0" });
  const { port } = await server.start();
  t.after(() => server.stop());
  const index = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  assert.match(index, /<script type="module" src="\/frames\/frames\.js">/, "index.html loads the frames module beside main.js");
  assert.match(index, /<link rel="stylesheet" href="\/frames\/frames\.css"/);
  assert.doesNotMatch(index, /href="\/frames\.html"/, "the navigation has no entry of its own for the frames");
  assert.doesNotMatch(index, /#\/overlays/, "nor one for overlays: they show on the display they act on");
  const module = await fetch(`http://127.0.0.1:${port}/frames/frames.js`);
  assert.equal(module.status, 200);
  assert.match(module.headers.get("content-type") ?? "", /javascript/);
  // The slots the module looks for are the ones the Display Admin builds (PIXD-145; the Devices page retired, PIXD-151): pairing requests first, above the sidebar and the pane, the frames' slot in the pane; earlier: the Devices page's, pairing above the rows, the frames after them (gate PR #57: in the document's order, so the keyboard reaches a request first too).
  const admin = await readFile(resolve(webRoot, "js/pages/displays.js"), "utf8");
  const [pairingSlot, list, framesSlot] = [admin.indexOf('<div class="adm-pairing" data-wall-pairing></div>'), admin.indexOf('<nav class="adm-list"'), admin.indexOf("data-wall-frames data-admin-frames")];
  assert.ok(pairingSlot > 0 && pairingSlot < list && list < framesSlot, "pairing slot, the displays' list, the frames' slot");
  const source = await module.text();
  assert.match(source, /document\.querySelector\("\[data-wall-frames\]"\)/);
  assert.match(source, /document\.querySelector\("\[data-wall-pairing\]"\)/);
  // The pairing block is an element of its own, not a child of the frames' part's markup; pairing.js seats it and gives its clicks exactly one listener (gate PR #59: test/frames/pairing.test.js places it both ways) …
  assert.match(source, /pairing = document\.createElement\("section"\);\s*pairing\.className = "p-frames fx-pairing";/);
  assert.match(source, /seatPairing\(pairing, root, document\.querySelector\("\[data-wall-pairing\]"\), onClick\);/);
  assert.doesNotMatch(source, /pairing\.addEventListener/, "frames.js adds no listener of its own to the block");
  // … and Accept and Reject go through the one-at-a-time answers.
  assert.match(source, /act === "pair-accept"\) await answers\.answer\("accept", name, button\.dataset\.code \?\? ""\);/);
  assert.match(source, /act === "pair-reject"\) await answers\.answer\("reject", name, ""\);/);
  assert.doesNotMatch(source, /<section class="fx-pairing"/);
  // … and no stylesheet rule reorders the page.
  const css = await readFile(resolve(webRoot, "app.css"), "utf8");
  assert.doesNotMatch(css, /\border\s*:/, "app.css uses no flex order");
  assert.doesNotMatch(await readFile(resolve(webRoot, "frames/frames.css"), "utf8"), /\border\s*:/, "nor does frames.css");
  // The old address still answers, and only sends on.
  const old = await fetch(`http://127.0.0.1:${port}/frames.html`);
  assert.equal(old.status, 200);
  const html = await old.text();
  assert.match(html, /http-equiv="refresh" content="0; url=\/#\/displays"/);
  assert.match(html, /<a href="\/#\/displays">Displays<\/a>/, "and its link leads there too");
  assert.doesNotMatch(html, /<script/);
  // The page's typefaces come from pixdcon itself, never from another host; the two every page opens with are preloaded from there.
  assert.deepEqual([...index.matchAll(/<link rel="preload" href="([^"]+)" as="font" type="font\/woff2" crossorigin \/>/g)].map(([, href]) => href), ["/fonts/instrument-sans.woff2", "/fonts/bricolage-grotesque.woff2"]);
  assert.doesNotMatch(index, /(?:href|src)="https?:/, "index.html loads nothing from another host");
  for (const font of ["instrument-sans", "bricolage-grotesque", "jetbrains-mono"]) {
    const answer = await fetch(`http://127.0.0.1:${port}/fonts/${font}.woff2`);
    assert.equal(answer.status, 200, font);
    assert.equal(answer.headers.get("content-type"), "font/woff2");
    assert.ok((await answer.arrayBuffer()).byteLength > 10_000, font);
  }
  assert.doesNotMatch(css, /url\(\s*["']?https?:/, "app.css loads nothing from another host");
});

test("frames page: settings save on change through the save queue; no Save, Revert or Send button is left", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const form = await readFile(resolve(webRoot, "frames/settings.js"), "utf8");
  assert.doesNotMatch(form, /type="submit"|data-act="revert"|Send to the frame|Save settings/);
  assert.doesNotMatch(source, /act === "revert"/);
  // An edit is handed to the card's queue: a choice at once by the input listener, a slider after it rests; what is
  // typed only when the field is left or Enter is pressed (the change listener, and submit), never while typing
  // (PIXD-146: the field drawn anew moved the cursor).
  assert.match(source, /if \(typedField\(target\)\) \{\s*card\.saver\.draft\(row instanceof HTMLElement \? \(row\.dataset\.key \?\? ""\) : ""\);\s*return;\s*\}\s*\/\/ A choice goes at once; what is slid waits until it rests \(saver\.js\)\.\s*const slid = target instanceof HTMLInputElement && target\.type === "range";\s*card\.saver\.edited\(row instanceof HTMLElement \? \(row\.dataset\.key \?\? ""\) : "", slid\);/);
  // The page changing commits what was being typed (the field may be gone without a change event).
  assert.match(functionSource(source, "place"), /for \(const card of cards\.values\(\)\) void card\.saver\.commitDrafts\(\);/);
  assert.match(source, /const TYPED = new Set\(\["text", "number", "time", "search", "url", "email", "tel"\]\);/);
  // A typed field commits its draft at three moments only: left (focusout), Enter in it, the page changing; no change
  // or submit event decides (Chromium's per-segment change of a time field; no implicit submit; Codex rounds 3–4 on #83).
  assert.doesNotMatch(source, /addEventListener\("change"/);
  assert.match(functionSource(source, "onFocusOut"), /commitField\(target\);/);
  assert.match(functionSource(source, "onKeydown"), /const composing = keyboard\.isComposing \|\| keyboard\.keyCode === 229;/);
  assert.match(functionSource(source, "onKeydown"), /else if \(key === "Enter" && !composing && typedField\(event\.target\) && event\.target instanceof HTMLElement && event\.target\.closest\("form\.fs"\)\) \{\s*event\.preventDefault\(\);\s*commitField\(event\.target\);/);
  assert.match(functionSource(source, "commitField"), /card\.saver\.commit\(row instanceof HTMLElement \? \(row\.dataset\.key \?\? ""\) : ""\);/);
  assert.match(source, /root\.addEventListener\("focusout", onFocusOut\);/);
  // Enter: the focused typed field is handed over before the queue is flushed (a browser may submit before change).
  assert.match(functionSource(source, "onSubmit"), /if \(typedField\(active\) && active instanceof HTMLElement && form\.contains\(active\)\) \{[\s\S]*?card\.saver\.edited\([\s\S]*?false\);[\s\S]*?await card\.saver\.flushNow\(\);/);
  // The form is not drawn anew while a person types in it.
  assert.match(source, /const typing = typedField\(document\.activeElement\) && Boolean\(card\.form\?\.contains\(/);
  // The queue's PATCH is the frame's route. For OpenPaper a look goes with the two-tone colour as it is chosen
  // (PIXD-190: pixdcon resets a look's controls, the colour too), and nothing else is added to what the queue sends.
  assert.match(source, /patch: async \(body\) => \{\n\s+\/\/[^\n]*\n\s+const sent = card\.frame\.type === "openpaper" && card\.form && body\.settings \? \{ \.\.\.body, settings: lookPatch\(body\.settings, readForm\(card\.form\)\.accent\) \} : body;\n\s+const answer = await call\("PATCH", `\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(card\.frame\.name\)\}`, sent\);/);
  // Pairing answers and removals say how they went in the pairing block, which is visible whichever display is
  // selected; the block stays visible while it says so (PIXD-168).
  assert.match(source, /said: \(what, name, answer\) => wallDone\(/);
  assert.match(source, /wallDone\(`\$\{name\} was removed\.`/);
  assert.match(source, /sayWall\(`\$\{name\} was not removed: /);
  assert.match(source, /pairing\.hidden = \(data\?\.pairing \?\? \[\]\)\.length === 0 && !ui\.wall;/);
  // A note never repaints the requests: a request just answered keeps its disabled buttons until the next overview (gate r2).
  assert.match(source, /function sayWall\(text, tone = "ok"\) \{\n {2}ui\.wall = \{ text, tone, until: Date\.now\(\) \+ 8000 \};\n {2}paintWall\(\);\n\}/);
  assert.match(source, /setHtml\(list, requests\.map\(/);
  assert.match(source, /if \(ui\.wall && now >= ui\.wall\.until\) \{/);
  // The pane's line and the block's note are two places: the pane never writes into the note (gate r1).
  assert.match(source, /class="fx-msg fx-wall slot" role="status" aria-live="polite" hidden/);
  assert.match(source, /const slot = q\("\.fx-msg:not\(\.fx-wall\)"\);/);
  assert.equal((source.match(/q\("\.fx-msg"\)/g) ?? []).length, 0, "no other plain .fx-msg lookup");
  // A change that went through but is not on disk yet says so (PIXD-158).
  assert.match(source, /if \(typeof answer\?\.warning === "string"\) say\(answer\.warning, "bad"\);/);
  assert.equal([...source.matchAll(/call\("PATCH", `\/api\/v2\/frames\/clients\/\$\{[^}]+\}`,/g)].length, 1, "one place sends a frame's settings");
  // What changes them without an edit of the form (the comparison's winner, Fine-tune's reset; PIXD-190) goes through
  // the same queue; the page's only other PATCH is a photo's own look, which is no setting of the frame.
  assert.match(functionSource(source, "sendSettings"), /await card\.saver\.flushNow\(\);\s*if \(card\.saver\.busy\) return "[^"]+";\s*await card\.saver\.resend\(\{ settings \}\);\s*return card\.saver\.note \?\? "";/);
  assert.deepEqual([...source.matchAll(/call\("PATCH", `([^`]+)`/g)].map(([, path]) => path.replace(/\$\{[^}]+\}/g, "x")), ["/api/v2/frames/clients/x", "/api/v2/frames/clients/x/photos/x/look"]);
  // Enter, Retry and "Send again" go through the same queue (gate PR #56, 1: what is edited meanwhile is drained by it).
  assert.match(source, /await card\.saver\.flushNow\(\);/);
  assert.match(source, /act === "retry"\) await card\.saver\.retry\(button\.dataset\.key \?\? ""\);/);
  assert.match(source, /act === "resend" && card\.frame\.lastSet\?\.args\) await card\.saver\.resend\(\{ settings: card\.frame\.lastSet\.args \}\);/);
  // A form with a change that is not through, or a field being typed in, is never rebuilt.
  assert.match(source, /card\.saver\.pending\(\)\.length === 0 && !card\.saver\.settling && !card\.saver\.busy && !waits && !typing/);
});

/** The source of one top-level function of a module. @param {string} source @param {string} name */
function functionSource(source, name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `function ${name}`);
  const end = source.indexOf("\n}\n", start);
  assert.ok(end > start, `the end of ${name}`);
  return source.slice(start, end + 2);
}

test("frames page: OpenPaper Auto sensor 2 rotates the card and open-card preview like explicit 90", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  // Execute the actual card update and device painter with small DOM slots.
  const slot = () => {
    const attrs = new Map();
    return {
      getAttribute: (/** @type {string} */ name) => attrs.get(name) ?? null,
      hasAttribute: (/** @type {string} */ name) => attrs.has(name),
      setAttribute: (/** @type {string} */ name, /** @type {string} */ value) => attrs.set(name, value),
      removeAttribute: (/** @type {string} */ name) => attrs.delete(name),
      closest: () => null,
    };
  };
  const data = { album: { set: true, photos: 4 } };
  let latest;
  const noop = () => {};
  const blank = () => "";
  const update = runInNewContext(
    [functionSource(source, "paintDevice"), functionSource(source, "updateCard"), "updateCard"].join("\n"),
    {
      data, document: { activeElement: null }, setAttr, setHtml, tabletStyle,
      cq: (/** @type {any} */ card, /** @type {string} */ selector) => card.slots[selector] ??= slot(),
      pictureOf: () => ({ key: "sensor-2", src: "/api/v2/frames/clients/paper/preview.png?r=sensor-2" }),
      deviceEmptyHtml: blank, chipsHtml: blank, captionHtml: blank, factsHtml: blank,
      paintCommands: noop, paintPanel: noop, paintRemove: noop, paintStatus: noop,
      // OpenPaper's renders (PIXD-190): its caption, comparison and sections have a painter of their own.
      paintPaper: noop,
      updateSend: (/** @type {any} */ frame) => { latest = frame; },
      // What comes next, "Try out" and the battery (PIXD-219) have theirs.
      paintNext: noop, paintTry: noop, paintPower: noop,
      typedField: () => false, sigOf: blank,
    },
  );
  for (const [type, orientation, effective, expected, fit] of [
    ["openpaper", "auto", 90, "90"],
    ["openpaper", "auto", 90, "90", "fill"],
    ["openpaper", "auto", 90, "90", "fit"],
    ["openpaper", "auto", 90, "90", "smart"],
    ["openpaper", 90, 90, "90"],
    ["openpaper", 90, undefined, "90"],
    ["openpaper", "auto", 0, "0"],
    ["inkplate", 90, 0, "90"],
    ["ipad", undefined, 0, "90"],
  ]) {
    const frame = {
      name: "paper", type, capabilities: type === "ipad" ? [] : ["images"],
      settings: { orientation, fit }, state: { orientation: 2 },
      ...(effective === undefined ? {} : { effectiveOrientation: { buffer: effective } }),
    };
    /** @type {any} */
    const card = { el: slot(), slots: {}, form: {}, sig: "", imgKey: "", imgState: "empty", imgShown: false };
    for (const open of [false, true]) {
      card.open = open;
      update(card, frame, 0);
      if (type === "openpaper") assert.equal(latest, frame, "the open dialog gets the same overview");
      assert.equal(card.slots[".dv"].getAttribute("data-rot"), expected, `${type} ${orientation}, fit=${fit}, open=${open}`);
      assert.equal(card.slots[".dv-img"].src, "/api/v2/frames/clients/paper/preview.png?r=sensor-2");
      assert.equal(card.el.hasAttribute("data-open"), open);
    }
  }
});

test("frames page (PIXD-202): a turn hides the Inkplate preview even when the picture key did not change", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const img = fakeEl({ classList: { contains: (/** @type {string} */ name) => name === "dv-img" }, closest: () => ({ getAttribute: () => "ink" }), complete: true });
  img.setAttribute("src", "preview");
  const device = fakeEl();
  const frame = { name: "ink", type: "inkplate", capabilities: ["images"], settings: { orientation: 0 } };
  const card = { frame, imgKey: "", imgState: "empty", imgShown: false };
  const api = runInNewContext(["pictureOf", "paintDevice", "onPicture"].map(name => functionSource(source, name)).join("\n") + "\n({ paintDevice, onPicture })", {
    cards: new Map([["ink", card]]), setAttr, setHtml, root: { isConnected: true }, deviceEmptyHtml: () => "",
    data: { album: { set: true, photos: 1 }, render: { frames: { ink: { showing: { previewKey: "a" } } } } },
    cq: (/** @type {any} */ _card, /** @type {string} */ sel) => sel === ".dv" ? device : sel === ".dv-img" ? img : fakeEl(),
    HTMLImageElement: class { static [Symbol.hasInstance](/** @type {unknown} */ target) { return target === img; } },
  });
  api.paintDevice(card, 0);
  img.currentSrc = img.src;
  api.onPicture({ target: img, type: "load" });
  assert.equal(card.imgShown, true);
  frame.settings.orientation = 90;
  api.paintDevice(card, 1);
  assert.deepEqual([img.hidden, card.imgShown, card.imgState], [true, false, "loading"]);
  assert.match(img.currentSrc, /&h=0$/);
  assert.match(img.src, /&h=90$/);
  api.onPicture({ target: img, type: "load" });
  assert.equal(img.hidden, true, "late load for the old turn");
  img.currentSrc = img.src;
  api.onPicture({ target: img, type: "load" });
  assert.deepEqual([img.hidden, card.imgShown, card.imgState], [false, true, "ready"]);
});

test("frames page (PIXD-219): the drawing is the render the frame was handed, by its key: a look set since, a card asked for and a photo chosen do not change it; it changes when the frame fetched", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const openpaper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  /** @type {Record<string, any>} */
  const slots = {};
  /** @type {any} */
  const data = { album: { set: true, photos: 4 }, render: { frames: { paper: { showing: { guid: "a", previewKey: "key-a" }, next: null } } } };
  const paintDevice = runInNewContext(`${functionSource(source, "pictureOf")}\n${functionSource(source, "paintDevice")}\npaintDevice`, {
    data, setAttr, setHtml, tabletStyle, GUID: /^$/,
    openPaperPreview: openpaper.openPaperPreview, deviceEmptyHtml: parts.deviceEmptyHtml,
    // (What a page before this had beside them, so that this test runs against that one too and fails on what it draws.)
    cardWaits: parts.cardWaits, ...(parts.cardStays ? { cardStays: parts.cardStays } : {}),
    cq: (/** @type {any} */ _card, /** @type {string} */ selector) => (slots[selector] ??= fakeEl()),
  });
  /** A render as pixdcon keeps it: the panel from a distance, upright. @param {string} key */
  const kept = (key) => `/api/v2/frames/renders/${key}.webp?turn=0`;
  /** What pixdcon says the frame's next timer wake brings (PIXD-219 round 3). @param {string} why @param {Record<string, unknown>} [more] */
  const coming = (why, more = {}) => ({ kind: "photo", guid: "c", taken: "2026-08-16", key: "key-c", chosen: false, change: !["none", "same", "paused", "stays", "test"].includes(why), why, ...more });
  const photo = (/** @type {string} */ guid, /** @type {string} */ key) => ({ kind: "photo", guid, taken: "2026-08-14", key, look: "natural", mixing: "feedback", confirmedAt: null });
  const frame = (/** @type {Record<string, unknown>} */ more) => ({ name: "paper", type: "openpaper", capabilities: ["images"], settings: { look: "natural" }, effectiveOrientation: { buffer: 0 }, render: { id: "key-a", guid: "a", state: "ready" }, testCard: false, cardKey: null, pictureActions: [], handed: photo("a", "key-a"), ...more });
  const fresh = (/** @type {any} */ of) => ({ frame: of, imgKey: "", imgShown: false, imgState: "empty", imgFails: 0, retryAt: 0, imgRender: "" });
  /** @type {any} */
  const card = fresh(frame({}));
  const img = () => slots[".dv-img"];
  const said = () => slots[".dv-empty"].innerHTML.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  /** Paint, with the picture's address made visible when it was not asked for again. */
  const paint = () => {
    img().src = "untouched";
    paintDevice(card, 0);
    return [card.imgKey, img().src, img().hidden, card.imgState];
  };
  // A photo: the render it was handed. (It loads: the page's picture handler shows it.)
  paintDevice(card, 0);
  assert.deepEqual([card.imgKey, img().src, card.imgState], ["key-a", kept("key-a"), "loading"]);
  [card.imgShown, card.imgState, img().hidden] = [true, "ready", false];
  // PIXD-219 r2 (2): its look is changed while the frame sleeps. pixdcon's photo pointer has today's render and the
  // frame gets that next; the panel has what it was handed. The drawing stays: nothing is asked for.
  card.frame = frame({ settings: { look: "vivid" }, render: { id: "key-a-vivid", guid: "a", state: "ready", look: "vivid" } });
  data.render.frames.paper.showing = { guid: "a", previewKey: "key-a-vivid" };
  assert.deepEqual(paint(), ["key-a", "untouched", false, "ready"]);
  // A photo is chosen, a test card is asked for: neither is on the frame before it fetches.
  data.render.frames.paper.next = { guid: "b", previewKey: "key-b" };
  card.frame = frame({ render: { id: "key-b", guid: "b", state: "ready" }, pictureActions: [{ kind: "Choose photo", status: "pending" }] });
  assert.deepEqual(paint(), ["key-a", "untouched", false, "ready"]);
  data.render.frames.paper.next = null;
  card.frame = frame({ testCard: true, cardKey: "test-1", render: { id: "key-card", guid: "test-card", state: "ready" } });
  assert.deepEqual(paint(), ["key-a", "untouched", false, "ready"]);
  // The frame fetched the test card: that render is drawn.
  const cardOn = { kind: "card", guid: null, key: "key-card", look: "natural", mixing: "feedback", confirmedAt: null };
  card.frame = frame({ testCard: true, cardKey: "test-1", render: { id: "key-card", guid: "test-card", state: "ready" }, handed: cardOn });
  paintDevice(card, 0);
  assert.deepEqual([card.imgKey, img().src, img().hidden, card.imgState], ["key-card", kept("key-card"), true, "loading"]);
  [card.imgShown, card.imgState, img().hidden] = [true, "ready", false];
  // PIXD-219 r2 (3): a comparison is asked for before the frame wakes again. The test card is still on the panel:
  // it stays in the drawing (the photo from before the card does not come back into it).
  card.frame = frame({ testCard: true, cardKey: "comparison-1", comparison: { guid: "a", state: "ready", offered: false, deliveredAt: null }, render: { id: "key-cmp", guid: "a", state: "ready" }, handed: cardOn });
  assert.deepEqual(paint(), ["key-card", "untouched", false, "ready"]);
  // … also when something else was chosen instead, and for a page that is opened only now: the picture is
  // pixdcon's, by the key of what it handed out. The page remembers nothing of it.
  card.frame = frame({ render: { id: "key-b", guid: "b", state: "ready" }, pictureActions: [{ kind: "Test card", status: "delivered" }, { kind: "Next photo", status: "pending" }], handed: cardOn });
  assert.deepEqual(paint(), ["key-card", "untouched", false, "ready"]);
  /** @type {any} */
  const late = fresh(card.frame);
  delete slots[".dv-img"];
  paintDevice(late, 0);
  assert.deepEqual([late.imgKey, img().src, late.imgState], ["key-card", kept("key-card"), "loading"]);
  assert.equal(said(), "Loading the picture…");
  // The frame fetched: what it was handed then is drawn.
  card.frame = frame({ render: { id: "key-c", guid: "c", state: "ready" }, handed: photo("b", "key-b") });
  paintDevice(card, 0);
  assert.deepEqual([card.imgKey, img().src], ["key-b", kept("key-b")]);
  // PIXD-219 r2 (4): the photo it has was removed. Nothing is drawn (it is not shown again), and the drawing says
  // what is on the frame, not that nothing is.
  const removed = { ...photo("b", "key-b"), guid: null, key: null };
  card.frame = frame({ render: { id: "key-c", guid: "c", state: "ready" }, handed: removed, upcoming: coming("step") });
  data.render.frames.paper = { showing: null, next: { guid: "c", previewKey: "key-c" } };
  paintDevice(card, 0);
  assert.deepEqual([card.imgKey, img().hidden, card.imgState, img().hasAttribute("src")], ["", true, "empty", false]);
  assert.equal(said(), "Photo removed It is on the frame until its next fetch.");
  // PIXD-219 r3 (3): it was the frame's only picture. pixdcon has nothing else to hand it, so no fetch takes it off
  // the panel (each is answered "nothing new"): the page does not say the next one will. Nor where it does not know.
  for (const upcoming of [coming("none", { kind: null, guid: null, key: null }), coming("same"), undefined]) {
    card.frame = frame({ render: null, handed: removed, upcoming });
    data.render.frames.paper = { showing: null, next: null };
    paintDevice(card, 0);
    assert.equal(said(), "Photo removed It stays until another picture comes.");
  }
  // Before its first fetch nothing was handed to it.
  card.frame = frame({ handed: null });
  paintDevice(card, 0);
  assert.equal(said(), "Nothing on it yet The frame gets its first picture at its first fetch.");
  // PIXD-219 r3 (5): the address names the crop the frame got it in. A render made anew under the same key (a
  // refreshed focus) is another picture: pixdcon points to none then, and the page asks for none.
  card.frame = frame({ handed: { ...photo("a", "key-a"), geometry: "crop-1" } });
  paintDevice(card, 0);
  assert.deepEqual([card.imgKey, img().src], ["key-a&g=crop-1", `${kept("key-a")}&g=crop-1`]);
  // The page keeps no picture of a card and reckons none from the list of changes.
  assert.doesNotMatch(source, /cardPic|cardStays/);
  assert.doesNotMatch(await readFile(resolve(webRoot, "frames/parts.js"), "utf8"), /export function cardStays/);
});

test("frames page (PIXD-219): \"Up next\" says what comes and when, and draws it small: asked for once, shown when it loaded, tried again after a pause that doubles", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const openpaper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const now = new Date("2026-12-19T14:28:50+01:00").getTime();
  /** @type {Record<string, any>} */
  const slots = {};
  const small = fakeEl({ classList: { contains: (/** @type {string} */ name) => name === "fn-img" }, complete: true });
  const thumb = fakeEl();
  small.parentElement = thumb;
  small.closest = (/** @type {string} */ selector) => (selector === "[data-frame]" ? fakeEl({ getAttribute: () => "paper" }) : null);
  slots[".fn-img"] = small;
  slots[".fn-th"] = thumb;
  slots[".dv"] = fakeEl();
  slots[".dv"].setAttribute("data-rot", "90");
  /** @type {any} */
  const data = { album: { set: true, photos: 24 }, render: { frames: { paper: { showing: { guid: "a", taken: "2026-08-14", index: 9, previewKey: "key-a", nextChangeAt: now + 3_600_000 }, next: null } } }, types: {} };
  /** @type {string[]} */
  const looked = [];
  const cards = new Map();
  let clock = now;
  const api = runInNewContext(`${functionSource(source, "paintNext")}\n${functionSource(source, "onPicture")}\n({ paintNext, onPicture })`, {
    data, cards, esc, setAttr, setHtml, root: { isConnected: true }, Date: { now: () => clock },
    paperNext: rendersPart.paperNext, frameNext: parts.frameNext, whenHtml: parts.whenHtml, openPaperWhenHtml: openpaper.openPaperWhenHtml,
    comingRender: parts.comingRender, looksOf: () => undefined,
    cq: (/** @type {any} */ _card, /** @type {string} */ selector) => (slots[selector] ??= fakeEl()),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    HTMLImageElement: class { static [Symbol.hasInstance](/** @type {unknown} */ target) { return target === small; } },
    paintDevice() {}, paintLook: (/** @type {any} */ c) => void looked.push(c.nx.guid), samplePicture() {},
  });
  /** What pixdcon says the frame's next timer wake brings (PIXD-219 round 3: `upcoming`; the page reckons none of it). @param {string} guid @param {string} key @param {string} why @param {string} [taken] */
  const coming = (guid, key, why, taken = "2026-08-15") => ({ kind: "photo", guid, taken, key, job: key, standIn: null, geometry: null, chosen: why === "choice", change: !["none", "same", "paused", "stays", "test"].includes(why), why });
  // The frame has photo a (`handed`); pixdcon hands it photo b at its next fetch (`upcoming`).
  const frame = (/** @type {Record<string, unknown>} */ more) => ({ name: "paper", displayName: "Hallway", type: "openpaper", capabilities: ["images", "battery"], settings: { order: "date", look: "natural", dither: "feedback" }, nextFetchAt: now + 190_000, testCard: false, pictureActions: [], render: { id: "key-b", guid: "b", look: "natural", mixing: "feedback", state: "ready" }, handed: { kind: "photo", guid: "a", taken: "2026-08-14", key: "key-a", look: "natural", mixing: "feedback", confirmedAt: now - 60_000 }, upcoming: coming("b", "key-b", "step"), ...more });
  // The clock of a time as the page writes it: the test says nothing of the zone of the machine it runs on.
  const fetchAt = clockShort(now + 190_000);
  /** @type {any} */
  const card = { frame: frame({}), nx: { key: "", state: "empty", fails: 0, retryAt: 0, want: "", guid: null } };
  cards.set("paper", card);
  const words = (/** @type {string} */ selector) => slots[selector].innerHTML.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  // The next photo of its order, which pixdcon renders ahead: it comes with the frame's next fetch, counted down.
  api.paintNext(card, now);
  assert.deepEqual([slots[".fn"].hidden, words(".fn-when"), words(".fn-t")], [false, `${fetchAt} in 3:10`, "The next photo by date"]);
  assert.match(slots[".fn-when"].innerHTML, /data-op-countdown="\d+"/, "the page's ticker counts it down");
  assert.deepEqual([small.src, small.hidden, thumb.hidden, thumb.getAttribute("data-state"), thumb.getAttribute("data-rot")], ["/api/v2/frames/clients/paper/preview.png?photo=b&r=key-b", true, false, "loading", "90"]);
  assert.deepEqual({ ...card.nx }, { key: "key-b", state: "loading", fails: 0, retryAt: 0, want: "b", guid: null });
  assert.equal(small.getAttribute("alt"), "What Hallway shows next");
  // The same answer again asks for nothing.
  small.src = "untouched";
  api.paintNext(card, now + 5000);
  assert.equal(small.src, "untouched");
  // It loaded: shown, and "Look for this photo" beside it may be for that photo now. A picture that is not the one
  // asked for (an older one still arriving), or not complete, changes nothing.
  small.setAttribute("src", "x");
  [small.currentSrc, small.complete] = ["older", true];
  api.onPicture({ target: small, type: "load" });
  small.complete = false;
  api.onPicture({ target: small, type: "load" });
  assert.equal(card.nx.state, "loading");
  [small.currentSrc, small.complete] = ["untouched", true];
  api.onPicture({ target: small, type: "load" });
  assert.deepEqual([card.nx.state, card.nx.guid, small.hidden, thumb.getAttribute("data-state"), looked], ["ready", "b", false, "ready", ["b"]]);
  api.onPicture({ target: small, type: "error" });
  assert.equal(card.nx.state, "ready", "nothing is on its way: a stray event is not this picture's");

  // PIXD-219 r4 (6): the same photo under the same key in another crop (its focus was found anew) is another
  // picture: pixdcon says the crop of what comes, the one on screen is not it, and it is asked for.
  card.frame = frame({ upcoming: { ...coming("b", "key-b", "step"), geometry: "crop-2" } });
  api.paintNext(card, now);
  assert.deepEqual([small.src, small.hidden, card.nx.state, card.nx.key, card.nx.guid], ["/api/v2/frames/clients/paper/preview.png?photo=b&r=key-b-crop-2", true, "loading", "key-b-crop-2", null]);
  small.src = "untouched";
  api.paintNext(card, now);
  assert.equal(small.src, "untouched", "the same crop again asks for nothing");
  card.frame = frame({ upcoming: { ...coming("b", "key-b", "step"), geometry: "crop-3" } });
  api.paintNext(card, now);
  assert.equal(small.src, "/api/v2/frames/clients/paper/preview.png?photo=b&r=key-b-crop-3");

  // Another picture comes (a photo chosen in the page): the one on screen is not it, and it is asked for.
  data.render.frames.paper.next = { guid: "c", taken: "2026-08-03", index: 5, previewKey: "key-c" };
  const chosen = coming("c", "key-c", "choice", "2026-08-03");
  card.frame = frame({ render: { id: "key-c", guid: "c", look: "natural", mixing: "feedback", state: "ready" }, pictureActions: [{ kind: "Choose photo", status: "pending" }], upcoming: chosen });
  api.paintNext(card, now);
  assert.deepEqual([small.src, small.hidden, card.nx.state, card.nx.want, card.nx.guid], ["/api/v2/frames/clients/paper/preview.png?photo=c&r=key-c", true, "loading", "c", null]);
  assert.equal(words(".fn-t"), "Chosen photo · taken 3 Aug 2026 · 5/24 as the frame · Natural · Feedback Keep its own order");
  // It could not be had (its render is not ready): tried again after 4 s, then 8 s, by the page's own timer.
  api.onPicture({ target: small, type: "error" });
  assert.deepEqual([card.nx.state, card.nx.fails, card.nx.retryAt - clock, small.hidden, thumb.getAttribute("data-state")], ["failed", 1, 4000, true, "failed"]);
  api.paintNext(card, clock + 3999);
  assert.equal(card.nx.state, "failed", "not before its time");
  clock += 4000;
  api.paintNext(card, clock);
  assert.deepEqual([small.src, card.nx.state, card.nx.fails], ["/api/v2/frames/clients/paper/preview.png?photo=c&r=key-c&t=1", "loading", 1]);
  api.onPicture({ target: small, type: "error" });
  assert.deepEqual([card.nx.fails, card.nx.retryAt - clock], [2, 8000]);
  assert.match(functionSource(source, "tick"), /if \(card\.nx\.state === "failed" && now >= card\.nx\.retryAt\) stale = true;/);

  // A small picture that failed is asked for again at once when its render becomes ready, not only after the pause.
  card.frame = frame({ render: { id: "key-c", guid: "c", look: "natural", mixing: "feedback", state: "rendering" }, pictureActions: [{ kind: "Choose photo", status: "pending" }], upcoming: chosen });
  api.paintNext(card, clock);
  assert.equal(card.nx.state, "failed");
  // (The render job pixdcon reports is another picture's: that one becoming ready is no word about this one.)
  card.frame = frame({ render: { id: "key-other", guid: "d", look: "natural", mixing: "feedback", state: "ready" }, pictureActions: [{ kind: "Choose photo", status: "pending" }], upcoming: chosen });
  api.paintNext(card, clock);
  assert.equal(card.nx.state, "failed");
  card.frame = frame({ render: { id: "key-c", guid: "c", look: "natural", mixing: "feedback", state: "ready" }, pictureActions: [{ kind: "Choose photo", status: "pending" }], upcoming: chosen });
  api.paintNext(card, clock);
  assert.deepEqual([card.nx.state, small.src], ["loading", "/api/v2/frames/clients/paper/preview.png?photo=c&r=key-c&t=2"]);

  // No change is due (paused; pixdcon hands the frame the picture it has): the word in the place of the time, when
  // the frame fetches all the same, and no small picture.
  data.render.frames.paper.next = null;
  const held = { id: "key-a", guid: "a", look: "natural", mixing: "feedback", state: "ready" };
  card.frame = frame({ paused: true, pauseTaken: true, render: held, upcoming: coming("a", "key-a", "paused", "2026-08-14") });
  api.paintNext(card, clock);
  assert.deepEqual([slots[".fn-when"].innerHTML, thumb.hidden, small.hidden, small.hasAttribute("src")], ["<b>Paused</b>", true, true, false]);
  assert.deepEqual({ ...card.nx }, { key: "", state: "empty", fails: 0, retryAt: 0, want: "", guid: null });
  assert.equal(small.getAttribute("alt"), "");
  // PIXD-219 r2 (5): the next fetch brings nothing new. Said as that, with when the frame fetches; no time of a
  // change stands where the time of what comes would, and no photo is promised.
  card.frame = frame({ render: held, upcoming: coming("a", "key-a", "same", "2026-08-14") });
  api.paintNext(card, clock);
  assert.deepEqual([slots[".fn-when"].innerHTML, thumb.hidden], ["<b>Stays</b>", true]);
  assert.match(words(".fn-t"), new RegExp(`^Nothing new at its next fetch Next fetch ${fetchAt} · in \\d:\\d\\d$`));
  // PIXD-219 r3 (1, 2): the render job pixdcon reports is not what the next fetch brings. By the clock another
  // photo is due and its render is the job (`render`): the frame's next wake brings none (test mode holds what it
  // has; after a comparison it gets its photo again). The page says what pixdcon says of that wake, not the job.
  card.frame = frame({ render: { id: "key-b", guid: "b", look: "natural", mixing: "feedback", state: "ready" }, upcoming: coming("a", "key-a", "test", "2026-08-14") });
  api.paintNext(card, clock);
  assert.deepEqual([slots[".fn-when"].innerHTML, thumb.hidden, small.hasAttribute("src")], ["<b>Stays</b>", true, false]);
  assert.match(words(".fn-t"), /^No change while test mode is on Next fetch /);
  card.frame = frame({ handed: { kind: "comparison", guid: "a", taken: "2026-08-14", key: "key-cmp", look: null, mixing: null, confirmedAt: null }, render: { id: "key-b", guid: "b", look: "natural", mixing: "feedback", state: "ready" }, upcoming: coming("a", "key-a", "anew", "2026-08-14") });
  data.render.frames.paper.showing = { guid: "a", taken: "2026-08-14", index: 9, previewKey: "key-a" };
  api.paintNext(card, clock);
  assert.deepEqual([words(".fn-t"), small.src, thumb.hidden], ["The photo again · taken 14 Aug 2026 · 9/24 as the frame · Natural · Feedback", "/api/v2/frames/clients/paper/preview.png?photo=a&r=key-a", false]);
  // A page that pixdcon tells nothing of the next wake (an answer from before it did) says only when the frame fetches.
  card.frame = frame({ upcoming: undefined });
  api.paintNext(card, clock);
  assert.deepEqual([slots[".fn-when"].innerHTML, thumb.hidden], ["", true]);
  assert.match(words(".fn-t"), /^Next fetch /);
  assert.doesNotMatch(functionSource(source, "paintNext"), /nextChangeAt|"change"/, "the page reckons no change of its own");
  // The frame's settings were changed while it sleeps: the same photo comes anew, small beside the one it has.
  card.frame = frame({ settings: { order: "date", look: "vivid", dither: "feedback" }, render: { id: "key-a-vivid", guid: "a", look: "vivid", mixing: "feedback", state: "ready" }, upcoming: coming("a", "key-a-vivid", "anew", "2026-08-14") });
  api.paintNext(card, clock);
  assert.deepEqual([words(".fn-t"), small.src, thumb.hidden], ["The same photo, rendered anew as the frame · Vivid · Feedback", "/api/v2/frames/clients/paper/preview.png?photo=a&r=key-a-vivid", false]);
  // Nothing to come at all: the block is out of sight.
  data.album = { set: false, photos: 0 };
  data.render.frames.paper = { showing: null, next: null };
  card.frame = frame({ render: null, handed: null, upcoming: { kind: null, guid: null, key: null, job: null, chosen: false, change: false, why: "none" } });
  api.paintNext(card, clock);
  assert.equal(slots[".fn"].hidden, true);
  // An Inkplate: its photo chosen to come has its picture too, by the same address.
  data.album = { set: true, photos: 24 };
  data.render.frames.ink = { showing: { guid: "a", nextChangeAt: clock + 60_000 }, next: { guid: "d", taken: "2026-08-03", index: 5, previewKey: "key-d" } };
  /** @type {any} */
  const ink = { frame: { name: "ink", type: "inkplate", capabilities: ["images"], settings: { sync_at: "03:30" }, state: {} }, nx: { key: "", state: "empty", fails: 0, retryAt: 0, want: "", guid: null } };
  api.paintNext(ink, clock);
  assert.deepEqual([small.src, ink.nx.want, slots[".fn"].hidden], ["/api/v2/frames/clients/ink/preview.png?photo=d&r=key-d&h=90", "d", false]);
  small.hidden = false;
  slots[".dv"].setAttribute("data-rot", "0");
  api.paintNext(ink, clock);
  assert.deepEqual([small.src, small.hidden], ["/api/v2/frames/clients/ink/preview.png?photo=d&r=key-d&h=0", true]);
});

test("frames page (gate PR #56, 3): detached from the page the part does nothing: no tick work, no render, no preview retry", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  // The connection is the first thing the timer and the painter ask, before notes, retries and the poll.
  for (const name of ["tick", "render"]) {
    const body = functionSource(source, name).split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("//"));
    assert.equal(body[1], "if (!root || !root.isConnected) return;", `${name}() checks the connection first`);
  }
  // A picture's late load or error paints (and so retries) only on the page.
  assert.match(functionSource(source, "onPicture"), /if \(data && root\?\.isConnected\) paintDevice\(card, Date\.now\(\)\);/);
  // The only writers of a preview's address are in paintDevice, which render and onPicture call.
  assert.deepEqual([...source.matchAll(/^(?:async )?function (\w+)\([^]*?\n\}\n/gm)].filter(([text]) => /\bimg\.src = /.test(text)).map(([, name]) => name), ["paintDevice"]);
  // Back on the page, what was answered meanwhile is painted at once.
  assert.match(functionSource(source, "place"), /slot\.append\(root\);\s*(?:\/\/[^\n]*\n\s*)*render\(\);/);
});

/**
 * Run `body` with globalThis.fetch answering through `answer`.
 * @param {(url: string, init: RequestInit) => Promise<Response>} answer @param {() => Promise<void>} body
 */
async function withFetch(answer, body) {
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (/** @type {unknown} */ (answer));
  try {
    await body();
  } finally {
    globalThis.fetch = real;
  }
}

test("frames page api: a cut, empty or unreadable good answer is an error, never an empty overview", async () => {
  const cut = () => new Response(new ReadableStream({ start: (controller) => controller.error(new Error("connection cut")) }), { status: 200 });
  await withFetch(async () => cut(), async () => {
    await assert.rejects(call("GET", "/api/v2/frames"), /connection cut/);
  });
  await withFetch(async () => new Response("", { status: 200 }), async () => {
    await assert.rejects(call("GET", "/api/v2/frames"), /empty/);
  });
  await withFetch(async () => new Response("<html>", { status: 200 }), async () => {
    await assert.rejects(call("GET", "/api/v2/frames"), /not readable/);
  });
  await withFetch(async () => new Response("null", { status: 200 }), async () => {
    await assert.rejects(call("GET", "/api/v2/frames"), /not readable/);
  });
  // A refusal says why in words, whichever envelope carries them; never "[object Object]".
  await withFetch(async () => Response.json({ error: { code: "not_found", message: "No route for this address" } }, { status: 404 }), async () => {
    await assert.rejects(call("POST", "/api/v2/frames/pairing/x/accept", {}), /^Error: No route for this address$/);
  });
  await withFetch(async () => Response.json({ error: { code: 7 } }, { status: 503 }), async () => {
    await assert.rejects(call("POST", "/api/v2/frames/pairing/x/accept", {}), /^Error: pixdcon answered 503$/);
  });
  await withFetch(async () => Response.json({ error: "No such frame", code: "unknown_client" }, { status: 404 }), async () => {
    await assert.rejects(call("PATCH", "/api/v2/frames/clients/x", {}), /No such frame/);
  });
  await withFetch(async () => new Response("", { status: 502 }), async () => {
    await assert.rejects(call("POST", "/api/v2/frames/album/sync"), /answered 502/);
  });
  await withFetch(async () => Response.json({ album: {}, clients: [] }), async () => {
    assert.deepEqual(await call("GET", "/api/v2/frames"), { album: {}, clients: [] });
  });
});

test("frames page api: every call has a deadline, changes too; a timeout reads as such", async () => {
  /** @type {Array<{method: string, signal: AbortSignal|null|undefined}>} */
  const seen = [];
  // Never answers; gives up only when its signal fires.
  const hang = /** @param {string} _url @param {RequestInit} init */ (_url, init) =>
    new Promise((_, reject) => {
      seen.push({ method: String(init.method), signal: init.signal });
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  await withFetch(/** @type {any} */ (hang), async () => {
    for (const method of ["GET", "PATCH", "POST", "PUT", "DELETE"]) {
      const error = await call(method, "/api/v2/frames", {}, 30).catch((e) => e);
      assert.ok(timedOut(error), `${method}: ${error}`);
      assert.equal(reason(error), "pixdcon did not answer in time");
    }
  });
  assert.deepEqual(seen.map((s) => s.method), ["GET", "PATCH", "POST", "PUT", "DELETE"]);
  assert.ok(seen.every((s) => s.signal instanceof AbortSignal), "every request carries a signal");
  assert.ok(GET_TIMEOUT_MS <= CHANGE_TIMEOUT_MS && CHANGE_TIMEOUT_MS <= 30_000, "changes are bounded too");
});

test("frames page: a sync past the page's wait is still running, not a failure; other errors are", async () => {
  // The page's syncAlbum says syncNote(error) when the POST does not come back.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.match(source, /call\("POST", "\/api\/v2\/frames\/album\/sync", undefined, SYNC_TIMEOUT_MS\)/);
  assert.match(source, /const note = syncNote\(error\);\s*albumSay\(note\.text, note\.tone\);/);
  assert.ok(SYNC_TIMEOUT_MS >= 10 * 60_000, "a first sync of a large album takes minutes");
  const hang = /** @param {string} _url @param {RequestInit} init */ (_url, init) =>
    new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
  /** @type {unknown} */
  let error;
  await withFetch(/** @type {any} */ (hang), async () => {
    error = await call("POST", "/api/v2/frames/album/sync", undefined, 30).catch((e) => e);
  });
  assert.deepEqual(syncNote(error), { text: "The sync is still running in pixdcon; its progress shows above.", tone: "ok" });
  assert.deepEqual(syncNote(new Error("pixdcon answered 502")), { text: "The sync could not be started: pixdcon answered 502", tone: "bad" });
});

test("frames page: a mosaic tile's date leaves out the current year", () => {
  assert.equal(tileDate("2026-11-26", 2026), "26 Nov");
  assert.equal(tileDate("2025-11-26", 2026), "26 Nov 2025");
  assert.equal(tileDate("2026-11", 2026), "Nov");
  assert.equal(tileDate("", 2026), "");
});

test("page (PIXD-146): the scrollbar's room is always kept, so tabs of different heights do not move the page sideways", async () => {
  const css = await readFile(resolve(webRoot, "app.css"), "utf8");
  assert.match(css, /html\{-webkit-text-size-adjust:100%;scrollbar-gutter:stable\}/);
});

test("album link form selects the matching source on input and sends the chosen value", async () => {
  const script = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const select = { value: "" };
  class Input { id = "fx-album-url"; value = ""; }
  const input = new Input();
  const ui = { linkedAt: 0 };
  /** @type {string[][]} */
  const requests = [];
  /** What the gallery is told of the link while it changes: held from the click until an overview asked for after it is in. @type {boolean[]} */
  const held = [];
  /** @type {any} */
  const context = { asked: 4, told: 4 };
  const {onInput, setAlbum, linking} = runInNewContext(
    ["albumSourceForLink", "onInput", "linking", "setAlbum"].map(name => functionSource(script, name)).join("\n") + "\n({onInput,setAlbum,linking})",
    Object.assign(context, {
      URL, ui, HTMLElement: Input, HTMLInputElement: Input,
      q: (/** @type {string} */ name) => name === "#fx-album-source" ? select : input,
      call: (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body) => requests.push([method,path,JSON.stringify(body)]),
      albumSay() {}, render() { held.push(linking()); }, refresh() { held.push(linking()); context.told = context.asked += 1; },
    }),
  );
  assert.equal(linking(), false);
  for (const [url, source] of [
    ["https://photos.icloud.com/shared/album/0Synthetic_Shared-Link123", "photos-shared-album"],
    ["https://www.icloud.com/sharedalbum/#B1aOldSynthetic", "sharedstreams"],
  ]) {
    input.value = url;
    onInput({target:input});
    assert.equal(select.value,source);
    await setAlbum(input.value);
    assert.deepEqual(requests.at(-1),["PUT","/api/v2/frames/album",JSON.stringify({url,source})]);
    assert.deepEqual([held.splice(0), linking()], [[true, true], false]);
  }
});

// --- PIXD-186: the panel under a frame's picture ----------------

/** The least of an element the page's painters use. @param {Record<string, any>} [extra] @returns {any} */
function fakeEl(extra = {}) {
  const attrs = new Map();
  return {
    attrs,
    hidden: false,
    innerHTML: "",
    textContent: "",
    className: "",
    dataset: {},
    focused: 0,
    getAttribute: (/** @type {string} */ name) => attrs.get(name) ?? null,
    hasAttribute: (/** @type {string} */ name) => attrs.has(name),
    setAttribute: (/** @type {string} */ name, /** @type {unknown} */ value) => void attrs.set(name, String(value)),
    removeAttribute: (/** @type {string} */ name) => void attrs.delete(name),
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    /** What the last focus was asked with, and every scroll into view (as objects of this realm, not the VM's). */
    focusOptions: /** @type {unknown} */ (undefined),
    scrolled: /** @type {unknown[]} */ ([]),
    focus(/** @type {unknown} */ options) {
      this.focused += 1;
      this.focusOptions = options === undefined ? undefined : JSON.parse(JSON.stringify(options));
    },
    scrollIntoView(/** @type {unknown} */ options) {
      this.scrolled.push(options === undefined ? undefined : JSON.parse(JSON.stringify(options)));
    },
    ...extra,
  };
}

/**
 * Stands in for Element and HTMLElement in the VM, where the page's handlers ask `instanceof`: whatever has
 * attributes is one (the fakes are plain objects).
 */
class Duck {
  /** @param {any} value */
  static [Symbol.hasInstance](value) {
    return typeof value?.getAttribute === "function";
  }
}

/**
 * A button as the page wrote it: its attributes from the markup of a slot (data-act, data-name, aria-disabled…), so a
 * click goes through the page's click handler with what the button carries, marks included. Null when the markup has
 * no button with that action.
 *
 * @param {string} html @param {string} act @returns {any}
 */
function rendered(html, act) {
  const tag = [...html.matchAll(/<button ([^>]*)>/g)].map(([, attrs]) => attrs).find((attrs) => attrs.includes(`data-act="${act}"`));
  if (!tag) return null;
  /** @type {any} */
  const button = fakeEl({ dataset: {} });
  for (const [, key, value = ""] of tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
    button.setAttribute(key, value);
    if (key.startsWith("data-")) button.dataset[key.slice(5).replace(/-(\w)/g, (/** @type {string} */ _, /** @type {string} */ c) => c.toUpperCase())] = value;
  }
  button.closest = (/** @type {string} */ selector) => (selector === "[data-act]" ? button : null);
  return button;
}

/**
 * What a card's buttons do (frames.js), run in a VM over a fake card: the real state and requests; only the DOM and
 * the network are stand-ins. The page's click and key handlers (onClick, onKeydown) run with the real Previous and
 * Next, the choice the gallery makes, the panel's actions, the card's questions (New password, Remove
 * frame), the removal and the album's question: a test clicks what the page wrote and presses keys where the page
 * hears them.
 *
 * @param {{frame?: any, data?: any, answer?: (method: string, path: string, body: unknown) => any, renew?: Function}} [options]
 */
async function chooserRig(options = {}) {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  /** @type {Array<[string, string, unknown]>} */
  const requests = [];
  const frame = options.frame ?? { name: "paper", type: "openpaper", displayName: "Paper", capabilities: ["images"], settings: {} };
  /** A card as newCard makes it; its slots by selector (cq), its element knows what is in it (closeOpen). @param {any} of @returns {any} */
  const makeCard = (of) => {
    return {
      uid: "fx1",
      frame: of,
      slots: {},
      el: fakeEl({
        appended: /** @type {any[]} */ ([]),
        append(/** @type {any} */ node) { this.appended.push(node); },
        contains: (/** @type {any} */ node) => node?.within === of.name,
      }),
      cmdNote: null,
      picking: false,
      ask: "",
      removing: false,
      tryNote: null,
      adminNote: null,
    };
  };
  const card = makeCard(frame);
  const cards = new Map([[frame.name, card]]);
  const data = options.data ?? { album: { set: true, photos: 0 }, hidden: [], render: { frames: { [card.frame.name]: { showing: null, next: null } } } };
  const ui = { albumMenu: false, albumConfirm: false, linkOpen: false, albumBusy: "", albumNote: null };
  /** Where the keyboard is: `{within: name}` is in that frame's card. @type {{activeElement: any}} */
  const doc = { activeElement: null };
  /** The page's own slots (q), by selector. @type {Record<string, any>} */
  const page = {};
  const hooks = { refresh: async () => {} };
  const seen = { updated: 0, refreshed: 0, rendered: 0, wall: /** @type {string[]} */ ([]) };
  const call = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body) => {
    // The body as it goes over the wire (and an object of this realm, not the VM's).
    requests.push([method, path, body === undefined ? undefined : JSON.parse(JSON.stringify(body))]);
    const answer = options.answer?.(method, path, body);
    if (answer instanceof Error) throw answer;
    return answer ?? {};
  };
  const names = [
    "chooseFor",
    "onClick", "onKeydown", "pickNext", "openPaperAction", "paintNote", "paintAdmin", "paintRemove", "askOn", "removeFrame", "closeOpen", "closeCacheAsk", "closeAlbumMenu", "closeAlbumAsk", "closeLink", "setAlbum", "albumSay",
  ];
  /** @type {any} */
  const api = runInNewContext(`${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
    data, ui, cards,
    // How the OpenPaper renders stand (PIXD-190): nothing asked, nothing answered.
    renders: { stats: null, list: null, ask: "", askOn: "", busy: "", note: null },
    asked: 0, told: 0,
    paintAllRenders() {},
    document: doc,
    Element: Duck,
    HTMLElement: Duck,
    HTMLSelectElement: class {},
    esc, icon, setAttr, setClass, setHtml, taken,
    plural: parts.plural,
    reason,
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    cq: (/** @type {any} */ of, /** @type {string} */ selector) => (of.slots[selector] ??= fakeEl()),
    q: (/** @type {string} */ selector) => (page[selector] ??= fakeEl()),
    call,
    updateCard: () => void (seen.updated += 1),
    paintPanel() {},
    paintTry() {},
    paintPointer() {},
    // The battery's questions (PIXD-219) are the card's too (askOn): their slot is painted with the others.
    paintBatteries() {},
    ASKS: runInNewContext(`${source.match(/const ASKS = [^\n]+\n/)?.[0]}\nASKS`),
    refresh: async () => {
      seen.refreshed += 1;
      await hooks.refresh();
    },
    render: () => void (seen.rendered += 1),
    wallDone: (/** @type {string} */ text) => void seen.wall.push(text),
    sayWall: (/** @type {string} */ text, /** @type {string} */ tone) => void seen.wall.push(`${tone}: ${text}`),
    say() {},
    window: { location: { origin: "http://127.0.0.1" } },
    // New password's helper (openpaper.js): asks the page's question, then the one request.
    renewOpenPaperPassword:
      options.renew ??
      (async (/** @type {unknown} */ _host, /** @type {string} */ name, /** @type {string} */ _origin, /** @type {(text: string) => boolean} */ confirm) => {
        if (confirm("Create a new password?")) await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/password`, undefined);
      }),
  });
  /** A click on a control, as the page's listener gets it. @param {any} target @param {number} [detail] */
  const click = (target, detail = 1) => api.onClick({ target, detail });
  /** A key, as the page's listener gets it. @param {string} key @param {any} target @param {Record<string, unknown>} [more] */
  const press = (key, target, more = {}) => {
    const event = { key, target, isComposing: false, keyCode: 0, ctrlKey: false, metaKey: false, prevented: 0, preventDefault() { this.prevented += 1; }, ...more };
    api.onKeydown(event);
    return event;
  };
  /** Another frame's card on the page. @param {any} of */
  const addCard = (of) => {
    const more = makeCard(of);
    cards.set(of.name, more);
    return more;
  };
  return { api, card, cards, data, ui, doc, page, hooks, requests, seen, click, press, addCard };
}

/** A card for the picture row's painter: its slots by selector, the halves of its picture, a toggle to write on. @param {any} frame @returns {any} */
function panelCard(frame) {
  const halves = ["prev", "next"].map((side) => {
    const half = fakeEl();
    half.setAttribute("data-side", side);
    return half;
  });
  const word = fakeEl();
  const toggle = fakeEl({ querySelector: () => word, word });
  /** @type {any} */
  const card = { frame, cmdSig: "", cmdNote: null, slots: {}, halves, toggle };
  card.el = fakeEl({ querySelectorAll: (/** @type {string} */ selector) => (selector === ".dv-half" ? halves : []) });
  card.slot = (/** @type {string} */ selector) =>
    (card.slots[selector] ??= fakeEl(
      selector === ".dv-cmds"
        ? { parentElement: fakeEl(), querySelector: (/** @type {string} */ q) => (q === "[data-toggle]" && card.slots[".dv-cmds"].innerHTML.includes("data-toggle") ? toggle : null) }
        : {},
    ));
  return card;
}

/** The button of "Send a photo" on the card of the frame "paper" (PIXD-174). */
const SEND = '<button class="btn fb" type="button" data-act="send" data-name="paper" aria-haspopup="dialog"><span>Send a photo</span></button>';
/** The button of "Hide photos" on a frame's card (PIXD-200): on every card while there is an album. @param {string} name */
const HIDE = (name) => `<a class="btn fb" href="#/photos/${name}"><span>Hide photos</span></a>`;
/** The way to an e-paper frame's photos: the gallery with it chosen (PIXD-212), the picture row's primary action. @param {string} name */
const PHOTOS = (name) => `<a class="btn primary fb fb-main" href="#/photos/${name}"><svg class="i " aria-hidden="true"><use href="#i-photo"/></svg><span>Choose or hide photos</span></a>`;

test("a frame's page (PIXD-219): the frame with what is on it, Try out folded away under it; beside it Up next, Picture, the settings, Battery; Device last; every former action is on the card of each type, with one primary action", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const cardHtml = runInNewContext(`${functionSource(source, "cardHtml")}\ncardHtml`, { esc, icon });
  const data = { album: { set: true, photos: 40 } };
  const commandsSource = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0];
  assert.ok(commandsSource);
  const paintCommands = runInNewContext(`${commandsSource}\n${functionSource(source, "paintNote")}\n${functionSource(source, "photosHref")}\n${functionSource(source, "paintCommands")}\npaintCommands`, {
    data, esc, icon, setAttr, setClass, setHtml,
    cq: (/** @type {any} */ card, /** @type {string} */ selector) => card.slot(selector),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
  });
  const frames = {
    openpaper: { name: "paper", type: "openpaper", capabilities: ["images"], state: {} },
    inkplate: { name: "inkplate6", type: "inkplate", capabilities: ["images"], state: {} },
    ipad: { name: "ipad-wz", type: "ipad", capabilities: ["commands"], commands: ["prev", "next", "pause", "resume", "set", "night_now", "sync"], state: { playing: true } },
  };
  /** @param {string} html @returns {string[]} the actions its buttons carry, in order */
  const acts = (html) => [...html.matchAll(/<button [^>]*data-act="([^"]+)"/g)].map(([, act]) => act);
  for (const [type, frame] of Object.entries(frames)) {
    const html = cardHtml(frame, "fx1");
    const name = frame.name;
    // In the document's order (the keyboard's, and a narrow window's): the frame as it hangs and what is on it, what
    // waits for it, and folded away what is for trying out (its own column); then what comes next and when, what
    // is done every day, the settings, the battery, the facts, and last and apart the device's own matters.
    const order = ['class="dv"', 'class="dv-cap"', 'class="fp-status"', 'class="fp-try"', 'class="fc-main"', 'class="fp-g fn"', 'class="fp-g fp-pic"', 'class="fc-settings"', 'class="pw"', 'class="fc-facts"', 'class="fp-g fp-admin"'].map((mark) => html.indexOf(mark));
    assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `${type}: ${order}`);
    assert.deepEqual([...html.matchAll(/<h4 class="fp-h" id="fx1-g-\w+"[^>]*>([^<]+)<\/h4>/g)].map(([, title]) => title), ["Try out", "Up next", "Picture", "Battery", "Device"]);
    // Trying things out is folded away (what is in it is not for every day), in one place: the smart crops review on
    // every card; on OpenPaper's alone the comparison's block first (PIXD-190: one block that sends it, says where
    // it is and takes the winner; its buttons are painted into it), then the test card beside the smart crops, and
    // the test mode switch. Its name is what unfolds it, and the card keeps how it stands.
    const tryOut = html.slice(html.indexOf('class="fp-try"'), html.indexOf('class="fc-main"'));
    assert.match(tryOut, new RegExp(`^class="fp-try">\\s*<summary data-act="fp-try" data-name="${name}"><h4 class="fp-h" id="fx1-g-try">Try out</h4>`));
    assert.match(html, /<details class="fp-try">/, "folded until it is asked for");
    assert.doesNotMatch(html.slice(html.indexOf('class="fc-main"')), /data-act="(?:op-card|crops|op-mode|op-comparison)"|class="cp"/, "nothing for trying out among what is done every day");
    assert.deepEqual(acts(tryOut), type === "openpaper" ? ["op-card", "crops", "op-mode"] : ["crops"], type);
    assert.match(tryOut, new RegExp(`<button class="btn sc-open" type="button" data-act="crops" data-name="${name}">Review smart crops</button>`));
    assert.equal(tryOut.includes('<div class="cp" role="group" aria-label="Compare on the frame"></div><p class="vh cp-live" aria-live="polite"></p>'), type === "openpaper", type);
    assert.equal(html.includes('<p class="fc-alert fc-ralert" role="alert" hidden></p>'), type === "openpaper", `${type}: the alert for a picture that was not rendered`);
    if (type === "openpaper") {
      assert.ok(tryOut.indexOf('class="cp"') < tryOut.indexOf('class="fp-row"'), "the comparison comes first");
      assert.match(tryOut, /<div class="fp-row"><button class="btn" type="button" data-act="op-card" data-name="paper">Test card<\/button><button class="btn sc-open" type="button" data-act="crops" data-name="paper">Review smart crops<\/button><\/div>/);
      assert.match(tryOut, /role="switch" aria-checked="false" data-act="op-mode" data-name="paper"/);
      assert.doesNotMatch(html, /Compare dithers|fp-render/, "the old button and the old render line are gone");
    }
    // The device's matters: Remove frame on every card, a new password (and the sheet that shows it) on OpenPaper's.
    const device = html.slice(html.indexOf('class="fp-g fp-admin"'));
    assert.equal(device.includes('<div class="fp-pass"></div>'), type === "openpaper", type);
    assert.equal(device.includes('<div class="op-credentials"></div>'), type === "openpaper", type);
    assert.match(device, /<div class="fc-remove"><\/div>/);
    assert.doesNotMatch(html.slice(0, html.indexOf('class="fp-g fp-admin"')), /fp-pass|fc-remove|op-credentials/, "nothing of it among the everyday actions");
    // No loose status paragraphs, no stack of buttons, no dropdown.
    assert.doesNotMatch(html, /op-mode-status|op-actions|op-picker|<select/);
    // "Up next": its name, the place for when, and the small picture of what comes beside its lines.
    const upNext = html.slice(html.indexOf('class="fp-g fn"'), html.indexOf('class="fp-g fp-pic"'));
    assert.match(upNext, /<div class="fn-h"><h4 class="fp-h" id="fx1-g-next">Up next<\/h4><span class="fn-when"><\/span><\/div>\s*<div class="fn-b">\s*<span class="fn-th" data-kind="\w+" data-rot="0" data-state="empty" hidden><img class="fn-img" alt="" decoding="async" hidden><\/span>/);
    // PIXD-219 r2 (16): the halves of the frame's own picture step like Previous and Next, for the pointer, on
    // every type of frame as before the redesign (an iPad's show steps at once, an e-paper frame's steps the photo
    // that comes). They had moved to the small picture of what comes, which is not there in ordinary states (a
    // paused show, nothing new to come).
    assert.equal(upNext.includes('class="dv-half"'), false, `${type}: none on the small picture`);
    assert.equal((html.slice(html.indexOf('class="dv"'), html.indexOf('class="dv-cap"')).match(/class="dv-half"/g) ?? []).length, 2, `${type}: the halves of its own picture`);
    assert.equal((html.match(/class="dv-half"/g) ?? []).length, 2, "one pair");
    assert.equal(upNext.includes('<div class="fn-look" hidden></div>'), type === "openpaper", `${type}: the look of a photo chosen to come`);
    // PIXD-219 r2 (9): how a change of a photo's look went is said under the field it was made in: the one under
    // the picture is in the frame's own column, which every tab shows.
    assert.equal(html.slice(html.indexOf('class="dv-cap"'), html.indexOf('class="fp-try"')).includes('<div class="fp-look" hidden></div><p class="fp-note fp-look-note slot" role="status" aria-live="polite"></p>'), type === "openpaper", type);
    assert.equal(upNext.includes('<div class="fn-look" hidden></div><p class="fp-note fn-look-note slot" role="status" aria-live="polite"></p>'), type === "openpaper", type);
    // PIXD-219 r2 (10): what the settings' line has to tell a screen reader is said in a line of the card that
    // stays while the form is built anew, right after the form.
    assert.match(html, /<div class="fc-settings" id="fx1-more"><\/div>\s*<p class="vh fs-live" aria-live="polite"><\/p>/);
    // The battery: a section of its own after the settings, out of sight until pixdcon says something of it.
    assert.match(html, /<section class="pw" aria-labelledby="fx1-g-pw" hidden>\s*<h4 class="fp-h" id="fx1-g-pw" tabindex="-1">Battery<\/h4>/);

    // The picture's row.
    const card = panelCard(frame);
    paintCommands(card);
    const row = card.slot(".dv-cmds").innerHTML;
    const more = card.slot(".fp-cmds2").innerHTML;
    assert.equal(card.slot(".fp-pic").hidden, false);
    assert.equal((`${row}${more}`.match(/class="btn primary /g) ?? []).length, 1, `${type}: one primary action`);
    // Every button is the app's button; one without a word is a square with its glyph in the glyph box.
    for (const [button] of `${row}${more}`.matchAll(/<button [^>]*>.*?<\/button>/g)) {
      assert.match(button, /^<button class="btn (?:primary )?fb(?: fb-sq| fb-main)?" type="button" /);
      if (button.includes("fb-sq")) assert.match(button, /aria-label="[^"]+" title="[^"]+"><span class="fb-i"><svg class="i " aria-hidden="true"><use href="#i-(?:left|right)"\/><\/svg><span class="fb-busy">.*<span class="fb-ok">.*<\/span><\/span><\/button>$/);
      else assert.match(button, /<span[^>]*>[^<]*<\/span><\/button>$/, "a word on it");
    }
    if (type === "ipad") {
      // Its show: Previous, Pause or Resume, Next; under it what else it takes. Never a button for `set`.
      assert.deepEqual([...row.matchAll(/data-act="cmd"(?: data-toggle)? data-name="ipad-wz"(?: data-command="(\w+)")?/g)].map(([, command]) => command ?? "toggle"), ["prev", "toggle", "next"]);
      assert.deepEqual([...more.matchAll(/data-command="(\w+)"[^>]*>.*?<span>([^<]+)<\/span><\/button>/g)].map(([, command, word]) => [command, word]), [["night_now", "Night now"], ["sync", "Fetch album"]]);
      assert.doesNotMatch(`${row}${more}`, /data-command="set"/);
      // … and last Hide photos (PIXD-200), as on every frame's card.
      assert.ok(more.endsWith(HIDE(name)), "Hide photos is the row's last");
      assert.equal(card.slot(".fp-cmds2").hidden, false);
      assert.match(row, /<button class="btn primary fb fb-main" type="button" data-act="cmd" data-toggle data-name="ipad-wz">/);
      // The toggle is written in place: what it sends, what it is called, the word on it.
      assert.equal(card.toggle.getAttribute("data-command"), "pause");
      assert.equal(card.toggle.getAttribute("aria-label"), "Pause the slideshow");
      assert.equal(card.toggle.word.textContent, "Pause");
      card.frame = { ...frame, state: { playing: false, screen: "off" } };
      paintCommands(card);
      assert.equal(card.slot(".dv-cmds").innerHTML, row, "the row is not built anew for it");
      assert.equal(card.toggle.getAttribute("data-command"), "resume");
      assert.equal(card.toggle.getAttribute("aria-label"), "Resume the slideshow · wakes the frame");
      assert.equal(card.toggle.word.textContent, "Resume");
      assert.deepEqual(card.halves.map((/** @type {any} */ half) => [half.getAttribute("data-act"), half.getAttribute("data-command")]), [["cmd", "prev"], ["cmd", "next"]]);
    } else {
      // An e-paper frame: Previous, the way to its photos (the primary action), Next. On the Inkplate's card too: it
      // takes the same request (frames-api contract: POST …/next with a photo).
      assert.deepEqual(acts(row), ["pick", "pick"]);
      assert.match(row, new RegExp(`^<button class="btn fb fb-sq" type="button" data-act="pick" data-name="${name}" data-step="-1" aria-label="Previous photo to come" title="Previous photo to come">`));
      assert.ok(row.includes(PHOTOS(name)));
      assert.match(row, new RegExp(`data-act="pick" data-name="${name}" data-step="1" aria-label="Next photo to come" title="Next photo to come">`));
      // Under it OpenPaper's Send a photo (PIXD-174).
      assert.equal(more, type === "openpaper" ? SEND : "", "one way to its photos, not two");
      assert.equal(card.slot(".fp-cmds2").hidden, type !== "openpaper");
      assert.deepEqual(card.halves.map((/** @type {any} */ half) => [half.getAttribute("data-act"), half.getAttribute("data-step")]), [["pick", "-1"], ["pick", "1"]]);
    }
    // How the last one went. With nothing to say the note is empty (and so takes no room: its own test below).
    const note = card.slot(".dv-note");
    assert.equal(note.innerHTML, "", `${type}: nothing to say`);
    assert.equal(note.className.endsWith(" bad"), false);
    assert.equal(note.hasAttribute("title"), false);
    // What went through is said beside the group's name, in one line; the pointer gets all of it.
    card.cmdNote = { text: "Next sent to the frame", tone: "ok", until: 0 };
    paintCommands(card);
    assert.match(note.innerHTML, /^<svg class="i sm" aria-hidden="true"><use href="#i-check"\/><\/svg><span>Next sent to the frame<\/span>$/);
    assert.equal(note.className.endsWith(" bad"), false);
    assert.equal(note.getAttribute("title"), "Next sent to the frame");
    // What went wrong is marked as such (a line of its own under the buttons), in full, without a title.
    card.cmdNote = { text: "Not chosen: <why>", tone: "bad", until: 0 };
    paintCommands(card);
    assert.match(note.innerHTML, /<span>Not chosen: &lt;why&gt;<\/span>$/);
    assert.equal(note.className.endsWith(" bad"), true);
    assert.equal(note.hasAttribute("title"), false);
    // The note had its time: empty again, and nothing of it is left on the slot.
    card.cmdNote = null;
    paintCommands(card);
    assert.equal(note.innerHTML, "");
    assert.equal(note.className.endsWith(" bad"), false);
    assert.equal(note.hasAttribute("title"), false);
  }
  // Nothing to choose from (no album, or an empty one): no picture row. An OpenPaper frame can still be sent a photo.
  for (const album of [{ set: false, photos: 0 }, { set: true, photos: 0 }, { set: true }])
    for (const frame of [frames.openpaper, frames.inkplate]) {
      data.album = /** @type {any} */ (album);
      const card = panelCard(frame);
      paintCommands(card);
      const sends = frame.type === "openpaper";
      assert.equal(card.slot(".fp-pic").hidden, !sends, JSON.stringify(album));
      assert.deepEqual([card.slot(".dv-cmds").innerHTML, card.slot(".dv-cmds").hidden, card.slot(".fp-cmds2").innerHTML], ["", true, sends ? SEND : ""]);
      assert.ok(card.halves.every((/** @type {any} */ half) => half.hidden));
    }
  // One photo (gate r1 on PIXD-186, 1): Choose a photo stays, alone, the primary action; it is the way back from a
  // test card or a dither comparison (OpenPaper had it before for any album). Nothing to step through: no Previous or
  // Next, and the picture's halves are hidden and carry nothing a click could send. A second photo brings them, and
  // they go again with it.
  for (const frame of [frames.openpaper, frames.inkplate]) {
    data.album = { set: true, photos: 1 };
    const card = panelCard(frame);
    paintCommands(card);
    const name = frame.name;
    const alone = card.slot(".dv-cmds").innerHTML;
    assert.equal(card.slot(".fp-pic").hidden, false, frame.type);
    assert.equal(alone, PHOTOS(name), frame.type);
    const bare = () => card.halves.map((/** @type {any} */ half) => [half.hidden, ...["data-act", "data-step", "data-command", "title"].map((attr) => half.getAttribute(attr))]);
    assert.deepEqual(bare(), [[true, null, null, null, null], [true, null, null, null, null]]);
    data.album = { set: true, photos: 2 };
    paintCommands(card);
    assert.deepEqual(acts(card.slot(".dv-cmds").innerHTML), ["pick", "pick"]);
    assert.deepEqual(bare(), [[false, "pick", "-1", null, "Previous photo to come"], [false, "pick", "1", null, "Next photo to come"]]);
    data.album = { set: true, photos: 1 };
    paintCommands(card);
    assert.equal(card.slot(".dv-cmds").innerHTML, alone);
    assert.deepEqual(bare(), [[true, null, null, null, null], [true, null, null, null, null]]);
  }
  data.album = { set: true, photos: 40 };

  // Every one of these actions is wired to what it was wired to before.
  const onClick = functionSource(source, "onClick");
  for (const wiring of [
    /else if \(act === "cmd"\) await sendCommand\(button, name\);/,
    /else if \(act === "pick"\) await pickNext\(button, name\);/,
    /else if \(act === "crops" && card\) await inspectCrops\(card\.el, card\.frame, refresh\);/,
    /else if \(act\?\.startsWith\("op-"\)\) await openPaperAction\(act, card, button\);/,
    /else if \(act === "send"\) openSendFor\(card\);/,
    /else if \(act === "sent-remove"\) await removeDrawn\(card, button\.dataset\.guid \?\? "", button\);/,
    /\} else if \(act === "remove-yes"\) await removeFrame\(name\);/,
  ])
    assert.match(onClick, wiring);
  for (const request of [
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/commands`, { name: command })',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/next`, step === "clear" ? { photo: null } : { step: Number(step) })',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/next`, { photo: guid })',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-card`)',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/comparison-card`)',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-mode`, {',
    'call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(name)}`)',
  ])
    assert.ok(source.includes(request), request);
  assert.match(await readFile(resolve(webRoot, "frames/openpaper.js"), "utf8"), /"POST",\s*`\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(name\)\}\/password`,/);
  // The dropdown and its form are gone from the page.
  assert.doesNotMatch(source, /op-picker|photoPickerHtml|new FormData|picker\.js|openPicker/);
});

test("frames page: OpenPaper picture changes say what waits for the frame, what was sent with its last fetch and when, both on a line each, or what was delivered (PIXD-191)", async () => {
  const { openPaperStatusHtml, openPaperLiveText, pictureChanges } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const { labelOf } = await import(new URL("../../web/frames/settings.js", import.meta.url).href);
  const now = Date.parse("2026-12-19T14:23:00Z");
  const sentAt = Date.parse("2026-12-19T14:21:39Z");
  // The page says a time as this browser's clock does: what the test expects is said the same way, not copied from it.
  const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  const hhmm = (/** @type {number} */ at) => `${two(new Date(at).getHours())}:${two(new Date(at).getMinutes())}`;
  const frame = { name: "paper", type: "openpaper", lastSeenAt: sentAt, nextFetchAt: now + 28 * 60_000, testMode: null, state: {} };
  const waits = (/** @type {string} */ kind) => ({ kind, status: "pending", sentAt: null, deliveredAt: null });
  const went = (/** @type {string} */ kind, /** @type {number|null} */ at = sentAt) => ({ kind, status: "sent", sentAt: at, deliveredAt: null });
  const arrived = (/** @type {string} */ kind, /** @type {number|null} */ at = sentAt) => ({ kind, status: "delivered", sentAt: at, deliveredAt: now - 5000 });
  /** @param {any[]} pictureActions @param {boolean} [changesOpen] */
  const line = (pictureActions, changesOpen = false) => openPaperStatusHtml({ ...frame, pictureActions }, now, { changesOpen });
  /** What is read: the text as it stands, a name, a line and a list entry apart from what follows. @param {string} html */
  const words = (html) => html.replace(/<svg[^>]*>.*?<\/svg>/g, "").replace(/<\/(?:b|li|summary)>|<\/span>(?=<span)/g, " ").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  /** What the line says before its list unfolds. @param {string} html */
  const head = (html) => words(html.includes("<ul") ? html.slice(0, html.indexOf("<ul")) : html);
  /** The item of the changes alone. @param {string} html */
  const item = (html) => html.slice(html.search(/<(?:span|details) class="fp-s fp-change(?! fp-next)/));
  const spinner = '<svg class="i sm spin" aria-hidden="true"><use href="#i-spinner"/></svg>';
  const arrow = '<svg class="i sm" aria-hidden="true"><use href="#i-arrowr"/></svg>';
  const check = '<svg class="i sm" aria-hidden="true"><use href="#i-check"/></svg>';
  const sentWords = `sent <span class="num">${hhmm(sentAt)}</span>, confirmed at the next fetch`;
  /** How many lines the item says before its list. @param {string} html */
  const lines = (html) => (html.includes("<ul") ? html.slice(0, html.indexOf("<ul")) : html).split('<span class="fp-l">').length - 1;

  // The owner's seven (2026-12-19): four went out with the button's fetch at 15:21 local, three were changed after it.
  const four = ["Settings: interval_min", "Settings: dither, prepare", "Photo again", "Choose photo"].map((kind) => went(kind));
  const three = ["Next photo", "Previous photo", "Choose photo"].map(waits);
  const both = item(line([...four, ...three]));
  assert.equal(
    both.slice(0, both.indexOf("<ul")),
    `<details class="fp-s fp-change fp-more wait"><summary data-act="fp-changes" data-name="paper"><span class="fp-ls"><span class="fp-l">${spinner}<b>3 changes</b><span>waiting for the frame</span></span><span class="fp-l">${arrow}<b>4 changes</b><span>${sentWords}</span></span></span><svg class="i sm" aria-hidden="true"><use href="#i-down"/></svg></summary>`,
    "a line each, what was changed last first; the list's chevron beside the two",
  );
  assert.doesNotMatch(both, /7 changes/, "never one number for two different states");
  assert.equal(lines(both), 2);
  // The list, newest first: each change with how it stands.
  assert.deepEqual(
    [...both.matchAll(/<li>(.*?)<\/li>/g)].map(([, text]) => words(text)),
    [
      "Chosen photo · waiting for the frame", "Previous photo · waiting for the frame", "Next photo · waiting for the frame",
      `Chosen photo · sent ${hhmm(sentAt)} · confirmed at next fetch`, `Photo again · sent ${hhmm(sentAt)} · confirmed at next fetch`,
      `Settings changed (${labelOf("dither")}, ${labelOf("prepare")}) · sent ${hhmm(sentAt)} · confirmed at next fetch`, `Settings changed (${labelOf("interval_min")}) · sent ${hhmm(sentAt)} · confirmed at next fetch`,
    ],
  );
  assert.match(item(line([...four, ...three], true)), /^<details class="fp-s fp-change fp-more wait" open>/);
  assert.equal(openPaperLiveText({ ...frame, pictureActions: [...four, ...three] }, now), `Normal operation. 3 changes waiting for the frame. 4 changes sent ${hhmm(sentAt)}, confirmed at the next fetch.`);

  // Sent only: one line. One change by its name, several by their number; the time once, of the newest answer.
  assert.equal(item(line([went("Next photo")])), `<span class="fp-s fp-change wait"><span class="fp-l">${arrow}<b>Next photo</b><span>${sentWords}</span></span></span>`);
  const sentOnly = item(line(four));
  assert.ok(sentOnly.startsWith(`<details class="fp-s fp-change fp-more wait"><summary data-act="fp-changes" data-name="paper"><span class="fp-ls"><span class="fp-l">${arrow}<b>4 changes</b><span>${sentWords}</span></span></span><svg class="i sm" aria-hidden="true"><use href="#i-down"/></svg></summary><ul`), sentOnly);
  assert.equal(lines(sentOnly), 1);
  assert.doesNotMatch(sentOnly, /waiting for the frame|spinner/, "nothing waits: no second line, nothing that turns");
  assert.equal(head(item(line([arrived("Test card"), went("Next photo", sentAt - 3_600_000), went("Choose photo")]))), `2 changes sent ${hhmm(sentAt)}, confirmed at the next fetch`);
  assert.equal(openPaperLiveText({ ...frame, pictureActions: [went("Next photo")] }, now), `Normal operation. 1 change sent ${hhmm(sentAt)}, confirmed at the next fetch.`);
  // A change stamped before pixdcon kept the time: sent, and no time is made up for it.
  assert.equal(item(line([went("Next photo", null)])), `<span class="fp-s fp-change wait"><span class="fp-l">${arrow}<b>Next photo</b><span>sent, confirmed at the next fetch</span></span></span>`);
  assert.match(item(line([went("Next photo", null), went("Test card", null)])), /<li>Test card · sent · confirmed at next fetch<\/li><li>Next photo · sent · confirmed at next fetch<\/li>/);
  assert.equal(openPaperLiveText({ ...frame, pictureActions: [went("Next photo", null)] }, now), "Normal operation. 1 change sent, confirmed at the next fetch.");

  // Waiting only: as it was. Nothing went out, so nothing says "sent".
  assert.equal(item(line([waits("Next photo")])), `<span class="fp-s fp-change wait"><span class="fp-l">${spinner}<b>Next photo</b><span>waiting for the frame</span></span></span>`);
  const waitingOnly = item(line(three));
  assert.ok(waitingOnly.startsWith(`<details class="fp-s fp-change fp-more wait"><summary data-act="fp-changes" data-name="paper"><span class="fp-ls"><span class="fp-l">${spinner}<b>3 changes</b><span>waiting for the frame</span></span></span><svg`), waitingOnly);
  assert.equal(lines(waitingOnly), 1);
  assert.doesNotMatch(waitingOnly, /sent|arrowr/);
  assert.equal(openPaperLiveText({ ...frame, pictureActions: three }, now), "Normal operation. 3 changes waiting for the frame.");
  // One of each: both by their names. A status the page does not know waits: it is never called sent or delivered.
  assert.equal(head(item(line([went("Choose photo"), waits("Next photo")]))), `Next photo waiting for the frame Chosen photo sent ${hhmm(sentAt)}, confirmed at the next fetch`);
  assert.equal(item(line([{ kind: "Next photo", status: "offered", sentAt }])), `<span class="fp-s fp-change wait"><span class="fp-l">${spinner}<b>Next photo</b><span>waiting for the frame</span></span></span>`);
  assert.deepEqual(pictureChanges({ pictureActions: [went("a", 5), waits("b"), arrived("c"), went("d", 9), went("e", null), { kind: "f" }] }), { waiting: [waits("b"), { kind: "f" }], sent: [went("a", 5), went("d", 9), went("e", null)], sentAt: 9 });
  assert.deepEqual(pictureChanges({}), { waiting: [], sent: [], sentAt: null });
  const cancelled = { ...waits("Comparison card"), status: "cancelled" };
  assert.deepEqual(pictureChanges({ pictureActions: [cancelled] }), { waiting: [], sent: [], sentAt: null });
  assert.match(item(line([cancelled])), /<b>Comparison<\/b><span>cancelled<\/span>/);
  assert.doesNotMatch(item(line([cancelled])), /delivered|waiting for the frame/);
  assert.match(item(line([cancelled, waits("Choose photo")])), /<li>Comparison · cancelled<\/li>/);

  // Delivered: the last change, green, and when; in the list each one "delivered". Nothing waits and nothing is "sent".
  const delivered = `<span class="fp-l">${check}<b>Chosen photo</b><span>delivered <span class="num" data-ago="${now - 5000}"></span></span></span>`;
  assert.equal(item(line([arrived("Choose photo")])), `<span class="fp-s fp-change ok">${delivered}</span>`);
  const done = item(line([arrived("Next photo"), arrived("Choose photo")]));
  assert.ok(done.startsWith(`<details class="fp-s fp-change fp-more ok"><summary data-act="fp-changes" data-name="paper"><span class="fp-ls">${delivered}</span><svg`), done);
  assert.match(done, /<li>Chosen photo · delivered<\/li><li>Next photo · delivered<\/li>/);
  assert.equal(lines(done), 1);
  assert.doesNotMatch(done, /waiting|sent/);
  assert.equal(openPaperLiveText({ ...frame, pictureActions: [arrived("Next photo"), arrived("Choose photo")] }, now), "Normal operation.");
  // Delivered ones beside the rest never count as waiting or sent.
  assert.match(item(line([arrived("Test card"), ...four, ...three])), /<b>3 changes<\/b><span>waiting for the frame<\/span>.*<b>4 changes<\/b><span>sent /);
  // The sentence a screen reader hears stands still while the page ticks.
  assert.equal(openPaperLiveText({ ...frame, pictureActions: [...four, ...three] }, now + 30_000), openPaperLiveText({ ...frame, pictureActions: [...four, ...three] }, now));

  // A line keeps its name whole: the sentence beside it or, in a panel of 320 px, under it and in line with the name
  // (the 14 px glyph and the 5 px gap hang in the line's margin). Without these the name is squeezed and breaks in two.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  for (const rule of [
    ".fp-ls{display:grid;grid-template-columns:minmax(0,1fr);gap:2px;min-width:0}",
    ".fp-l{display:flex;flex-wrap:wrap;align-items:center;gap:0 5px;min-width:0;padding-left:19px}",
    ".fp-l > .i{margin-left:-19px}",
    ".fp-l > b{flex:none;max-width:100%}",
    ".fp-l > span{min-width:0}",
  ])
    assert.ok(css.includes(`\n  ${rule}\n`), rule);
  assert.match(await readFile(resolve(webRoot, "app.css"), "utf8"), /\n\.i\.sm\{width:14px;height:14px\}/, "the glyph the margin is measured for");
  // The glyph of what was sent is in the sprite, and the list still unfolds from its summary.
  assert.match(css, /\.fp-more summary \.i:last-child\{margin-left:auto;/, "the chevron is the summary's last glyph; a line's own glyph is its first child");
  assert.match(await readFile(resolve(webRoot, "index.html"), "utf8"), /<symbol id="i-arrowr" /);
});

test("frame panel: the panel's painter writes the status line (its own per type), the switch's state and the hint; the screen reader hears changes, not the state a card appears with", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const openpaper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const now = Date.parse("2026-12-18T12:00:00Z");
  const data = { render: { frames: { inkplate6: { next: { handed: false } } } } };
  /** @type {string[]} */
  const painted = [];
  const paintPanel = runInNewContext(`${functionSource(source, "paintNote")}\n${functionSource(source, "paintPanel")}\npaintPanel`, {
    ...openpaper,
    statusHtml: parts.statusHtml, picturesItem: parts.picturesItem,
    data, esc, icon, setAttr, setClass, setHtml,
    cq: (/** @type {any} */ card, /** @type {string} */ selector) => (card.slots[selector] ??= fakeEl()),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    paintAdmin: () => void painted.push("admin"),
  });
  /** @type {any} */
  const paper = { frame: { name: "paper", type: "openpaper", capabilities: ["images"], lastSeenAt: now - 1000, nextFetchAt: now + 60_000, testMode: null, state: {}, pictureActions: [] }, slots: {}, tryNote: null, changesOpen: false, said: null };
  paintPanel(paper, now);
  // Normal operation and nothing changed: the line has nothing to say, and is out of sight (PIXD-219: when the
  // frame was seen, its battery and its next fetch are said elsewhere, each once).
  assert.equal(paper.slots[".fp-status"].innerHTML, "");
  assert.equal(paper.slots[".fp-status"].hidden, true);
  assert.equal(paper.slots['[data-act="op-mode"]'].getAttribute("aria-checked"), "false");
  assert.equal(paper.slots[".fp-mode-hint"].innerHTML, "", "normal operation, nothing measured: nothing under the switch");
  assert.ok(!(".fp-live" in paper.slots), "nothing is announced for the state the card appears with");
  assert.deepEqual(painted, ["admin"]);
  // Test mode switched on: the switch says so, the line leads with it, and now the screen reader hears it.
  paper.frame = { ...paper.frame, testMode: { startedAt: now, until: now + 900_000 }, pictureActions: [{ kind: "Test card", status: "pending" }] };
  paintPanel(paper, now);
  assert.equal(paper.slots['[data-act="op-mode"]'].getAttribute("aria-checked"), "true");
  assert.match(paper.slots[".fp-status"].innerHTML, /^<span class="fp-s on"/);
  assert.equal(paper.slots[".fp-status"].hidden, false);
  assert.equal(paper.slots[".fp-live"].textContent, "Test mode is on. 1 change waiting for the frame.");
  // A second later nothing is said again, though the countdowns moved on.
  paper.slots[".fp-live"].textContent = "";
  paintPanel(paper, now + 1000);
  assert.equal(paper.slots[".fp-live"].textContent, "");
  // The unfolded list of changes is kept across paints.
  paper.frame = { ...paper.frame, pictureActions: [{ kind: "Test card", status: "pending" }, { kind: "Next photo", status: "pending" }] };
  paper.changesOpen = true;
  paintPanel(paper, now);
  assert.match(paper.slots[".fp-status"].innerHTML, /<details class="fp-s fp-change fp-more wait" open>/);
  // What went out with the frame's fetch is said so (PIXD-191), in the line and to the screen reader; the list stays unfolded.
  paper.frame = { ...paper.frame, pictureActions: [{ kind: "Test card", status: "sent", sentAt: now - 60_000 }, { kind: "Next photo", status: "pending", sentAt: null }] };
  paintPanel(paper, now);
  assert.match(paper.slots[".fp-status"].innerHTML, /<details class="fp-s fp-change fp-more wait" open><summary [^>]*><span class="fp-ls"><span class="fp-l">.*<b>Next photo<\/b><span>waiting for the frame<\/span><\/span><span class="fp-l">.*<b>Test card<\/b><span>sent <span class="num">\d\d:\d\d<\/span>, confirmed at the next fetch<\/span><\/span><\/span>/);
  assert.match(paper.slots[".fp-live"].textContent, /^Test mode is on\. 1 change waiting for the frame\. 1 change sent \d\d:\d\d, confirmed at the next fetch\.$/);
  // How a try went wrong is said in its group.
  paper.tryNote = { text: "No such frame", tone: "bad", until: 0 };
  paintPanel(paper, now);
  assert.match(paper.slots[".fp-try-note"].innerHTML, /<span>No such frame<\/span>$/);
  // Another type: its own line, no switch, nothing of OpenPaper's. A photo chosen to come is "Up next"'s; the line
  // has what has yet to reach the frame, here a pause that waits for its sync.
  /** @type {any} */
  const ink = { frame: { name: "inkplate6", type: "inkplate", capabilities: ["images"], lastSeenAt: now, settings: { sync_at: "03:30" }, state: {} }, slots: {}, tryNote: null, said: null };
  paintPanel(ink, now);
  assert.deepEqual([ink.slots[".fp-status"].innerHTML, ink.slots[".fp-status"].hidden], ["", true]);
  ink.frame = { ...ink.frame, paused: true, pauseTaken: false };
  paintPanel(ink, now);
  assert.match(ink.slots[".fp-status"].innerHTML, /^<span class="fp-s fp-change wait">.*<b>Pause<\/b><span>waiting for the sync<\/span><\/span>$/);
  assert.equal(ink.slots[".fp-status"].hidden, false);
  assert.deepEqual(Object.keys(ink.slots).sort(), [".fp-status", ".fp-try-note"]);
  // "Try out" is folded away, and unfolds by itself when something of it begins (a comparison, a test card, test
  // mode, a try that went wrong), so what is up is in sight; after that it stays as the person leaves it.
  const paintTry = runInNewContext(`${functionSource(source, "paintTry")}\npaintTry`, { openPaperTesting: openpaper.openPaperTesting, setAttr, cq: (/** @type {any} */ card, /** @type {string} */ selector) => (card.slots[selector] ??= fakeEl()) });
  /** @type {any} */
  const tries = { frame: { name: "paper", type: "openpaper", testMode: null }, slots: {}, tryNote: null, tryOpen: false, tried: false };
  const open = () => tries.slots[".fp-try"].hasAttribute("open");
  paintTry(tries, now);
  assert.equal(open(), false, "folded: nothing of it is up");
  tries.frame = { ...tries.frame, comparison: { state: "queued" }, testCard: true };
  paintTry(tries, now);
  assert.equal(open(), true, "a comparison began: it unfolds");
  tries.tryOpen = false; // the person folds it
  paintTry(tries, now);
  assert.equal(open(), false, "and it stays as the person left it while the same thing is up");
  tries.frame = { ...tries.frame, comparison: null, testCard: false };
  paintTry(tries, now);
  tries.frame = { ...tries.frame, testMode: { startedAt: now, until: now + 60_000 } };
  paintTry(tries, now);
  assert.equal(open(), true, "test mode began: it unfolds again");
  // Its name unfolds and folds it (a <details>); the card keeps how it stands for the next paint.
  assert.match(functionSource(source, "onClick"), /else if \(act === "fp-try"\) card\.tryOpen = !\(\/\*\* @type \{HTMLDetailsElement\|null\} \*\/ \(button\.closest\("details"\)\)\?\.open\);/);
});

test("frame panel: the status line of a frame that syncs or takes commands says what has yet to reach it, and nothing else", async () => {
  const { statusHtml, statusItem } = parts;
  const ink = { type: "inkplate", capabilities: ["images"], lastSeenAt: 1_700_000_000_000, settings: { sync_at: "03:30" }, state: { battery: { pct: 78.4 } } };
  // Nothing waits: nothing to say. When it was seen and its battery are in the page's head, when it syncs next and
  // a photo chosen to come are where "Up next" is (PIXD-219: each thing once).
  assert.equal(statusHtml(ink), "");
  assert.doesNotMatch(statusHtml({ ...ink, paused: true, pauseTaken: true }), /Seen|Next sync|Battery|78 %|Chosen photo|Paused/);
  // A pause or a resume the frame takes at its next sync: said until it has it.
  assert.match(statusHtml({ ...ink, paused: true, pauseTaken: false }), /^<span class="fp-s fp-change wait">.*<b>Pause<\/b><span>waiting for the sync<\/span><\/span>$/);
  assert.match(statusHtml({ ...ink, paused: false, pauseTaken: false }), /^<span class="fp-s fp-change wait">.*<b>Resume<\/b><span>waiting for the sync<\/span><\/span>$/);
  // The iPad: commands on their way are counted.
  const pad = { type: "ipad", capabilities: ["commands"], lastSeenAt: null, pendingCommands: 2, settings: {}, state: { battery: { pct: 8, charging: false } } };
  assert.match(statusHtml(pad), /^<span class="fp-s fp-change wait">.*<b>2 commands<\/b><span>waiting for the frame<\/span><\/span>$/);
  assert.equal(statusHtml({ ...pad, pendingCommands: 0 }), "");
  // Its pictures while they are rendered anew for other settings: how far that is, with a meter. It was a chip in the
  // head; it is said here now, where what is on its way to the frame is said. All ready is the normal state: nothing.
  const rendering = statusHtml(ink, { total: 1205, ready: 1012 });
  assert.equal(rendering.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), "Pictures 1 012 of 1 205 ready");
  assert.match(rendering, /^<span class="fp-s fp-change wait" title="Pictures rendered for this frame's settings">.*<span class="chip-m" aria-hidden="true"><i style="width:84%"><\/i><\/span><\/span>$/);
  assert.deepEqual([statusHtml(ink, { total: 205, ready: 205 }), statusHtml(ink, { total: 205, ready: 300 }), statusHtml(ink, { total: 0, ready: 0 }), statusHtml(ink, {}), parts.picturesItem(undefined)], ["", "", "", "", ""]);
  assert.match(statusHtml({ ...ink, paused: true, pauseTaken: false }, { total: 205, ready: 12 }), /<b>Pause<\/b>.*<b>Pictures<\/b>/, "after what waits for the frame");
  // An OpenPaper frame's line ends with the same item (pixdcon counts none for it today).
  assert.match(functionSource(await readFile(resolve(webRoot, "frames/frames.js"), "utf8"), "paintPanel"), /const html = paper \? `\$\{openPaperStatusHtml\(frame, now, \{ changesOpen: card\.changesOpen \}\)\}\$\{picturesItem\(rendering\)\}` : statusHtml\(frame, rendering\);/);
  assert.equal(statusItem("A<b>", "v", "warn", 'say "why"'), '<span class="fp-s warn" title="say &quot;why&quot;"><span class="fp-k">A&lt;b&gt;</span><span class="fp-v">v</span></span>');
});

// --- PIXD-193: pause and resume of an e-paper frame's slideshow; the frame's look and a photo's own ------------

test("slideshow (PIXD-193): an OpenPaper and an Inkplate card get the iPad's Pause/Resume toggle under Choose a photo, which stays the one primary action; a frame that says nothing of a pause gets none", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const data = { album: { set: true, photos: 40 } };
  const commandsSource = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0];
  assert.ok(commandsSource);
  const paintCommands = runInNewContext(`${commandsSource}\n${functionSource(source, "paintNote")}\n${functionSource(source, "photosHref")}\n${functionSource(source, "paintCommands")}\npaintCommands`, {
    data, esc, icon, setAttr, setClass, setHtml,
    cq: (/** @type {any} */ card, /** @type {string} */ selector) => card.slot(selector),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
  });
  /** A card whose toggle is found where the page wrote it: in the row under the picture's (`.fp-cmds2`). @param {any} frame */
  const cardOf = (frame) => {
    const card = panelCard(frame);
    const more = card.slot(".fp-cmds2");
    more.querySelector = (/** @type {string} */ q) => (q === "[data-toggle]" && more.innerHTML.includes("data-toggle") ? card.toggle : null);
    return card;
  };
  const acts = (/** @type {string} */ html) => [...html.matchAll(/<button [^>]*data-act="([^"]+)"/g)].map(([, act]) => act);
  for (const frame of [
    { name: "paper", type: "openpaper", capabilities: ["images", "battery"], commands: ["pause", "resume"], paused: false, pauseTaken: true, state: {} },
    { name: "inkplate6", type: "inkplate", capabilities: ["images", "battery"], commands: ["pause", "resume"], paused: false, pauseTaken: true, state: {} },
  ]) {
    const card = cardOf(frame);
    paintCommands(card);
    const row = card.slot(".dv-cmds").innerHTML;
    const more = card.slot(".fp-cmds2").innerHTML;
    // The picture's row is as it was; the toggle is under it, in the row the iPad's other commands have.
    assert.deepEqual(acts(row), ["pick", "pick"], frame.type);
    assert.equal(more, `<button class="btn fb" type="button" data-act="cmd" data-toggle data-name="${frame.name}"><span class="fb-i"><span class="i-pause">${icon("pause", "")}</span><span class="i-play">${icon("play", "")}</span><span class="fb-busy">${icon("spinner", "")}</span><span class="fb-ok">${icon("check", "")}</span></span><span class="fb-t"></span></button>` + (frame.type === "openpaper" ? SEND : ""));
    assert.equal(card.slot(".fp-cmds2").hidden, false);
    assert.equal((`${row}${more}`.match(/class="btn primary /g) ?? []).length, 1, `${frame.type}: the way to its photos is still the one primary action`);
    assert.ok(row.includes(PHOTOS(frame.name)));
    // It is the iPad's toggle: what it sends, its name and its word are set in place, by what the page set.
    assert.deepEqual([card.toggle.getAttribute("data-command"), card.toggle.getAttribute("aria-label"), card.toggle.getAttribute("title"), card.toggle.word.textContent], ["pause", "Pause the slideshow", "Pause the slideshow", "Pause"]);
    card.frame = { ...frame, paused: true };
    paintCommands(card);
    assert.equal(card.slot(".fp-cmds2").innerHTML, more, "not built anew for it");
    assert.deepEqual([card.toggle.getAttribute("data-command"), card.toggle.getAttribute("aria-label"), card.toggle.word.textContent], ["resume", "Resume the slideshow", "Resume"]);
    // An Inkplate that has yet to take it: the button already says what it does next.
    card.frame = { ...frame, paused: true, pauseTaken: false };
    paintCommands(card);
    assert.equal(card.toggle.getAttribute("data-command"), "resume");
    // The picture's halves still step the photo to come; they never pause.
    assert.deepEqual(card.halves.map((/** @type {any} */ half) => [half.getAttribute("data-act"), half.getAttribute("data-step"), half.getAttribute("data-command")]), [["pick", "-1", null], ["pick", "1", null]]);
    // One photo in the album: Choose a photo alone in its row, the toggle under it as ever.
    data.album = { set: true, photos: 1 };
    paintCommands(card);
    const send = frame.type === "openpaper" ? ["send"] : [];
    assert.deepEqual([acts(card.slot(".dv-cmds").innerHTML), acts(card.slot(".fp-cmds2").innerHTML)], [[], ["cmd", ...send]]);
    data.album = { set: true, photos: 40 };
    // No album: nothing to choose from, and the toggle is the group's one action (a frame can be paused before its
    // first photo).
    data.album = /** @type {any} */ ({ set: false, photos: 0 });
    const bare = cardOf(frame);
    bare.slot(".dv-cmds").querySelector = (/** @type {string} */ q) => (q === "[data-toggle]" && bare.slot(".dv-cmds").innerHTML.includes("data-toggle") ? bare.toggle : null);
    paintCommands(bare);
    assert.equal(bare.slot(".fp-pic").hidden, false);
    assert.match(bare.slot(".dv-cmds").innerHTML, /^<button class="btn primary fb fb-main" type="button" data-act="cmd" data-toggle data-name="[\w-]+">/);
    // The whole of it: an Inkplate has nothing there at all (without an album there is no photo to hide either).
    assert.equal(bare.slot(".fp-cmds2").innerHTML, frame.type === "openpaper" ? SEND : "");
    data.album = { set: true, photos: 40 };
  }
  // A frame whose answer has no `paused` (an older pixdcon): its row is as it was, with no toggle.
  const old = cardOf({ name: "paper", type: "openpaper", capabilities: ["images"], commands: [], state: {} });
  paintCommands(old);
  assert.deepEqual([acts(old.slot(".dv-cmds").innerHTML), old.slot(".fp-cmds2").innerHTML, old.slot(".fp-cmds2").hidden], [["pick", "pick"], SEND, false]);
  // … and so is one that lists the commands but says nothing of a pause, or the other way round.
  for (const half of [{ commands: ["pause", "resume"] }, { commands: [], paused: false }]) {
    const card = cardOf({ name: "paper", type: "openpaper", capabilities: ["images"], state: {}, ...half });
    paintCommands(card);
    assert.equal(card.slot(".fp-cmds2").innerHTML, SEND, JSON.stringify(half));
  }
  // The stylesheet shows the one glyph that says what the button does, wherever the toggle sits.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.fb\[data-toggle\]\[data-command="pause"\] \.i-play,\.fb\[data-toggle\]\[data-command="resume"\] \.i-pause\{display:none\}/);
});

test("slideshow (PIXD-193): Pause and Resume of an e-paper frame go to the commands route the iPad's go to; the note says what pixdcon did, never that something was sent to the frame", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const commandsSource = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0];
  /** @type {Array<[string, string, unknown]>} */
  const requests = [];
  /** @type {string[]} */
  const said = [];
  /** @type {Record<string, any>} */
  const answers = {};
  const cards = new Map();
  let refreshed = 0;
  const sendCommand = runInNewContext(`${commandsSource}\n${functionSource(source, "atPictureOf")}\n${functionSource(source, "sendCommand")}\nsendCommand`, {
    cards, reason,
    slideshow: parts.slideshow, slideshowNote: parts.slideshowNote,
    call: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body) => {
      requests.push([method, path, JSON.parse(JSON.stringify(body))]);
      const answer = answers[path.split("/").at(-2) ?? ""];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    say: (/** @type {string} */ text, /** @type {string} */ tone) => void said.push(`${tone}: ${text}`),
    refresh: async () => void (refreshed += 1),
  });
  /** @param {string} name @param {string} command @param {boolean} [onPicture] pressed on a half of the frame's own picture, not in the Picture group */
  const press = async (name, command, onPicture = false) => {
    const button = fakeEl({ dataset: { command }, closest: (/** @type {string} */ selector) => (onPicture && selector === ".fc-device" ? {} : null) });
    // As an element does: removing a data attribute takes it off the dataset.
    button.removeAttribute = (/** @type {string} */ attr) => void (attr.startsWith("data-") && delete button.dataset[attr.slice(5)]);
    await sendCommand(button, name);
    return button;
  };
  cards.set("paper", { frame: { name: "paper", type: "openpaper", commands: ["pause", "resume"], paused: false, pauseTaken: true }, cmdNote: null });
  cards.set("inkplate6", { frame: { name: "inkplate6", type: "inkplate", commands: ["pause", "resume"], paused: false, pauseTaken: true }, cmdNote: null });
  cards.set("ipad-wz", { frame: { name: "ipad-wz", type: "ipad", commands: ["pause", "resume"], state: { playing: true } }, cmdNote: null });
  // OpenPaper: carried out at once.
  answers.paper = { name: "pause", paused: true, pauseTaken: true };
  const button = await press("paper", "pause");
  assert.deepEqual(requests.at(-1), ["POST", "/api/v2/frames/clients/paper/commands", { name: "pause" }]);
  assert.deepEqual([cards.get("paper").cmdNote.text, cards.get("paper").cmdNote.tone, button.dataset.state], ["Paused", "ok", "sent"]);
  answers.paper = { name: "resume", paused: false, pauseTaken: true };
  await press("paper", "resume");
  assert.equal(cards.get("paper").cmdNote.text, "Resumed");
  // An Inkplate takes it at its next sync, and the note says so.
  answers.inkplate6 = { name: "pause", paused: true, pauseTaken: false };
  await press("inkplate6", "pause");
  assert.equal(cards.get("inkplate6").cmdNote.text, "Paused from the frame's next sync");
  answers.inkplate6 = { name: "resume", paused: false, pauseTaken: false };
  await press("inkplate6", "resume");
  assert.equal(cards.get("inkplate6").cmdNote.text, "Resumes at the frame's next sync");
  // In effect but not on disk yet: the page's line says pixdcon's warning.
  answers.paper = { name: "pause", paused: true, pauseTaken: true, warning: "Done, but pixdcon could not write it to disk yet; it tries again shortly." };
  await press("paper", "pause");
  assert.deepEqual(said, ["bad: Done, but pixdcon could not write it to disk yet; it tries again shortly."]);
  // Why it did not go through, as for every command.
  answers.paper = new Error("pixdcon did not answer in time");
  const failed = await press("paper", "resume");
  assert.deepEqual([cards.get("paper").cmdNote.text, cards.get("paper").cmdNote.tone, failed.dataset.state], ["Not sent: pixdcon did not answer in time", "bad", undefined]);
  assert.equal(Object.hasOwn(cards.get("paper").cmdNote, "at"), false, "asked for in the Picture group: said there");
  // PIXD-219 r3 (4): asked for on the frame's own picture (a half of it, on any tab), how it went is said there.
  await press("paper", "resume", true);
  assert.deepEqual([cards.get("paper").cmdNote.text, cards.get("paper").cmdNote.at], ["Not sent: pixdcon did not answer in time", "picture"]);
  answers.paper = { name: "pause", paused: true, pauseTaken: true };
  await press("paper", "pause", true);
  assert.deepEqual([cards.get("paper").cmdNote.text, cards.get("paper").cmdNote.at], ["Paused", "picture"]);
  requests.splice(-2);
  refreshed -= 2;
  // The iPad is as it was: its command is sent to the frame, which takes it.
  answers["ipad-wz"] = { id: "c1", name: "pause", at: 1 };
  await press("ipad-wz", "pause");
  assert.deepEqual(requests.at(-1), ["POST", "/api/v2/frames/clients/ipad-wz/commands", { name: "pause" }]);
  assert.equal(cards.get("ipad-wz").cmdNote.text, "Pause sent to the frame");
  assert.equal(refreshed, requests.length, "every outcome is followed by a fresh overview");
  for (const text of ["Paused", "Resumed", "Paused from the frame's next sync", "Resumes at the frame's next sync"]) assert.doesNotMatch(text, /sent to the frame/);
});

test("slideshow (PIXD-193): a paused e-paper frame says Paused where the time of its next picture would stand; an Inkplate's pause and resume wait for its sync and say so; a frame that runs has neither, and the iPad is as it was", async () => {
  const { chipsHtml, statusHtml, slideshow, slideshowItem } = parts;
  const { openPaperStatusHtml, openPaperLiveText } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const now = Date.parse("2026-12-19T12:00:00Z");
  const paper = { name: "paper", type: "openpaper", capabilities: ["images", "battery"], commands: ["pause", "resume"], paused: false, pauseTaken: true, lastSeenAt: now - 60_000, nextFetchAt: now + 600_000, state: {}, settings: {} };
  const ink = { name: "inkplate6", type: "inkplate", capabilities: ["images", "battery"], commands: ["pause", "resume"], paused: false, pauseTaken: true, lastSeenAt: now - 60_000, state: {}, settings: { sync_at: "03:30" } };
  const pad = { name: "ipad-wz", type: "ipad", capabilities: ["commands"], lastSeenAt: now - 1000, state: { playing: false }, settings: {} };
  const chip = `<span class="chip">${icon("pause")}Paused</span>`;
  // What the page goes by: an e-paper frame's `paused` and `pauseTaken`, the iPad's own word, nothing else.
  assert.deepEqual(
    [slideshow(paper), slideshow({ ...paper, paused: true }), slideshow({ ...ink, paused: true, pauseTaken: false }), slideshow(pad), slideshow({ ...pad, state: {} }), slideshow(undefined)],
    [{ playing: true, own: true, waits: false }, { playing: false, own: true, waits: false }, { playing: false, own: true, waits: true }, { playing: false, own: false, waits: false }, { playing: undefined, own: false, waits: false }, { playing: undefined, own: false, waits: false }],
  );
  for (const frame of [paper, ink]) {
    // Running: no chip (the normal state has none), no line.
    assert.doesNotMatch(chipsHtml(frame, {}, now), /Paused|Playing|i-pause|i-play/, frame.type);
    assert.equal(slideshowItem(frame), "", frame.type);
    // Paused: the chip of its own card, as the iPad's reads. Nothing waits for the frame, so the status line has no
    // item for it: that it is paused is said once, where "Up next" is (below).
    const paused = { ...frame, paused: true };
    assert.ok(chipsHtml(paused, {}, now).endsWith(chip), frame.type);
    assert.equal(slideshowItem(paused), "", frame.type);
  }
  assert.ok(chipsHtml(pad, {}, now).endsWith(chip), "the same chip as the iPad's");
  assert.match(chipsHtml({ ...pad, state: { playing: true } }, {}, now), /Playing/);
  assert.doesNotMatch(chipsHtml({ ...pad, paused: true }, {}, now).replace(chip, ""), /Paused/, "the iPad says it of itself: one chip, never two");
  // "Up next" carries it, in the place of the time (PIXD-219): the one word, that nothing changes on its own, and
  // when the frame fetches (or syncs) all the same, which is when it takes what is changed here.
  const showing = { guid: "AAAA-1", taken: "2026-08-14", nextChangeAt: null };
  // (pixdcon says it of the frame's next wake, PIXD-219 round 3: `upcoming`, here why it brings no change.)
  const handed = { kind: "photo", guid: "AAAA-1", taken: "2026-08-14", key: "key-1", look: null, mixing: null, confirmedAt: null };
  const stays = { kind: "photo", guid: "AAAA-1", taken: "2026-08-14", key: "key-1", chosen: false, change: false, why: "paused" };
  const held = rendersPart.paperNext({ ...paper, paused: true, handed, upcoming: stays }, { showing, next: null }, { now, total: 24 });
  assert.deepEqual([held.at, held.word, held.photo], ["", "Paused", null]);
  assert.match(held.html, /^<span>No change on its own<\/span><span class="fp-s"><span class="fp-k">Next fetch<\/span><span class="fp-v"><span class="num">\d\d:\d\d<\/span> · in /, "it still fetches when the line says");
  assert.notEqual(rendersPart.paperNext({ ...paper, handed, upcoming: { ...stays, why: "same" } }, { showing, next: null }, { now, total: 24 }).word, "Paused");
  // Paused, and something asked for in the page comes all the same: then that is said, with its fetch.
  assert.deepEqual([rendersPart.paperNext({ ...paper, paused: true, handed, upcoming: { ...stays, guid: "BBBB-2", key: "key-2", chosen: true, change: true, why: "choice" } }, { showing, next: null }, { now, total: 24 }).at], ["fetch"]);
  assert.doesNotMatch(openPaperStatusHtml({ ...paper, paused: true }, now), /Paused/, "said once");
  const inkHeld = parts.frameNext({ ...ink, paused: true }, { showing }, now, 24);
  assert.deepEqual([inkHeld.when, inkHeld.photo], ["<b>Paused</b>", null]);
  assert.match(inkHeld.html, /^<span>No change on its own<\/span><span class="fp-s"><span class="fp-k">Next sync<\/span><span class="fp-v"><span class="num">03:30<\/span><\/span><\/span>$/);
  assert.doesNotMatch(statusHtml({ ...ink, paused: true }), /Paused|Pause|Resume/);
  assert.doesNotMatch(statusHtml(ink), /Paused|Pause|Resume/);
  assert.equal(parts.frameNext(pad, undefined, now).when, "<b>Paused</b>", "the iPad says it of itself");
  assert.doesNotMatch(statusHtml(pad), /fp-change/, "the iPad's line is as it was");
  // An Inkplate takes a pause and a resume at its next sync: until then the chip says from when, or until when, and
  // the line says what waits, in the words of a photo chosen to come.
  const pausing = { ...ink, paused: true, pauseTaken: false };
  const resuming = { ...ink, paused: false, pauseTaken: false };
  assert.ok(chipsHtml(pausing, {}, now).endsWith(`<span class="chip">${icon("pause")}Paused<span class="chip-d">from the next sync</span></span>`));
  assert.ok(chipsHtml(resuming, {}, now).endsWith(`<span class="chip">${icon("pause")}Paused<span class="chip-d">until the next sync</span></span>`), "it stands until it synced");
  assert.equal(slideshowItem(pausing), `<span class="fp-s fp-change wait">${icon("spinner")}<b>Pause</b><span>waiting for the sync</span></span>`);
  assert.equal(slideshowItem(resuming), `<span class="fp-s fp-change wait">${icon("spinner")}<b>Resume</b><span>waiting for the sync</span></span>`);
  assert.match(statusHtml(pausing), /<b>Pause<\/b><span>waiting for the sync<\/span><\/span>$/);
  assert.match(statusHtml(resuming), /^<span class="fp-s fp-change wait">.*<b>Resume<\/b><span>waiting for the sync<\/span><\/span>$/);
  // Until its sync the frame goes on as it does: "Up next" says no Paused yet, and none any more after a resume.
  assert.notEqual(parts.frameNext(pausing, { showing }, now, 24).when, "<b>Paused</b>");
  assert.notEqual(parts.frameNext(resuming, { showing }, now, 24).when, "<b>Paused</b>");
  // The screen reader hears a pause as a change of the frame's state, and nothing of it otherwise.
  assert.equal(openPaperLiveText(paper, now), "Normal operation.");
  assert.equal(openPaperLiveText({ ...paper, paused: true }, now), "Normal operation. The slideshow is paused.");
  assert.equal(openPaperLiveText({ ...paper, paused: true, testMode: { startedAt: now, until: now + 60_000 } }, now), "Test mode is on. The slideshow is paused.", "test mode and the pause are said apart");
  // Test mode's chip and the night are their own: a paused frame in test mode has both chips.
  const both = chipsHtml({ ...paper, paused: true, testMode: { startedAt: now, until: now + 60_000 } }, {}, now);
  assert.match(both, /Test mode<\/span>.*Paused<\/span>$/);
  // Each class has its rule already (the status line's and the chip's), and the glyph is in the sprite.
  const index = await readFile(resolve(webRoot, "index.html"), "utf8");
  assert.ok(index.includes('<symbol id="i-pause" viewBox="0 0 24 24">') && index.includes('<symbol id="i-play" viewBox="0 0 24 24">'));
  // The Display Admin's pane header says where the frame is and its charge, each once (PIXD-219): that it is
  // paused, like what it shows and what waits for it, is said where its picture is, not a second time up there.
  const admin = await readFile(resolve(webRoot, "js/pages/displays.js"), "utf8");
  assert.match(admin, /setHtml\(chips, frame \? headChipsHtml\(frame, now, `\$\{displayHash\(`~\$\{name\}`\)\}\/battery`\) : ""\);/);
  const head = parts.headChipsHtml({ ...paper, paused: true, testMode: { startedAt: now, until: now + 60_000 }, state: {} }, now, "#/x");
  assert.match(head, /^<span class="chip ok">.*Asleep<span class="chip-d">last seen <span class="num" data-ago="\d+"><\/span><\/span><\/span>$/, "its presence; no battery is known of this one");
  assert.doesNotMatch(head, /Paused|Test mode/);
});

test("look: rapidly reverting a pending own look reports the final saved choice", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const gate = Promise.withResolvers();
  /** @type {Array<string|null>} */
  const sent = [];
  const change = runInNewContext([functionSource(source, "savePhotoLook"), functionSource(source, "setDrawnLook"), "setDrawnLook"].join("\n"), {
    paintPicker() {}, data: null, refresh() {}, reason,
    sendPhotoLook: async (/** @type {string} */ name, /** @type {string} */ guid, /** @type {string|null} */ look) => {
      sent.push(look);
      await gate.promise;
      return { guid, look };
    },
  });
  const card = /** @type {any} */ ({ frame: { name: "paper" }, looks: new Map() });
  const first = change(card, "A", "vivid");
  await change(card, "A", null);
  gate.resolve(undefined);
  await first;
  assert.deepEqual(sent, ["vivid", null]);
  assert.equal(card.frame.photoLooks.A, undefined);
  assert.deepEqual([card.lookNote.text, card.lookNote.tone, card.lookNote.guid, card.lookNote.where], ["The frame's look again", "ok", "A", "now"]);
});

test("look (PIXD-193): the settings say the look is for all photos and where one photo gets its own; \"Look for this photo\" is the gallery's field, under the picture for the photo on the frame and beside Up next for one chosen to come, set in place, and saves with its request", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const looksModule = await import(new URL("../../web/frames/looks.js", import.meta.url).href);
  const { CLIENT_TYPES, defaultsOf } = await import("../../src/frames/schema.js");
  const schema = CLIENT_TYPES.openpaper.settings;
  /** What the frame was handed (PIXD-219): the photo that is on it. @param {string} guid */
  const has = (guid) => ({ kind: "photo", guid, taken: "2026-08-14", key: `key-${guid}`, look: "natural", mixing: "feedback", confirmedAt: 1 });
  const frame = { name: "paper", type: "openpaper", displayName: "Paper", capabilities: ["images", "battery"], schema, settings: defaultsOf(schema), photoLooks: /** @type {Record<string, string>} */ ({}), testCard: false, comparison: null, handed: /** @type {any} */ (has("AAAA-1")) };
  // Settings: the heading and its first line.
  const picture = looksModule.pictureHtml("fx1", frame, { rows: {} });
  assert.match(picture, /<span class="fs-label" id="fx1-look-l">Look for all photos<\/span>/);
  assert.match(picture, /<span class="fs-hint">The frame's look: every photo gets it, unless it has its own \(Look for this photo, under the picture or on the Photos page\)\.<\/span>/);
  assert.match(picture, /<div class="lk-grid" role="radiogroup" aria-labelledby="fx1-look-l">/, "the group of looks is named by that heading");
  assert.equal(looksModule.LOOKS[0].desc, "Calibrated colours, Feedback");
  assert.ok(looksModule.LOOKS.every((/** @type {any} */ look) => look.desc.length <= 28), "a card's line stays a line");
  assert.doesNotMatch(looksModule.METHODS.map((/** @type {any} */ method) => method.desc).join(" "), /until now/, "no method is called the one until now");
  // The card's skeleton keeps two slots for the field, for OpenPaper only, each with the photo it is for (PIXD-219):
  // under the picture, after what is on the frame and what waits for it; and in "Up next", after its lines. The
  // field itself is painted into them (the skeleton has no dropdown).
  const cardHtml = runInNewContext(`${functionSource(source, "cardHtml")}\ncardHtml`, { esc, icon });
  const skeleton = cardHtml(frame, "fx1");
  assert.match(skeleton, /<p class="dv-cap"><\/p>\s*<p class="fp-note fp-stage-note slot" role="status" aria-live="polite"><\/p>\s*<div class="fp-status"[^>]*><\/div>\s*<p class="vh fp-live" aria-live="polite"><\/p>\s*<div class="fp-look" hidden><\/div>/);
  assert.match(skeleton, /<div class="fn-t"><\/div>\s*<\/div>\s*<div class="fn-look" hidden><\/div><p class="fp-note fn-look-note slot" role="status" aria-live="polite"><\/p>\s*<\/section>/);
  assert.doesNotMatch(cardHtml({ name: "inkplate6", type: "inkplate", capabilities: ["images"] }, "fx2"), /fp-look|fn-look/);
  assert.doesNotMatch(cardHtml({ name: "ipad-wz", type: "ipad", capabilities: ["commands"] }, "fx3"), /fp-look|fn-look/);
  // The field is the gallery's: the same markup but for the class that says whose photo it is for.
  assert.match(looksPart.lookFieldHtml(frame, "fp-look-s"), /^<label class="lk-photo"><span>Look for this photo<\/span><span class="select"><select class="fp-look-s" data-name="paper" disabled><option value="">As the frame<\/option><option value="natural">Natural<\/option>/);
  assert.equal(looksPart.lookFieldHtml({ name: "inkplate6", type: "inkplate" }, "fp-look-s"), "");

  // The painter: the field of the photo on the frame, and the field of a photo chosen to come.
  class Select {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.isSelect === true;
    }
  }
  /** A slot that makes a new field whenever it is written, and counts that. */
  const fieldSlot = () => {
    /** @type {any} */
    const made = { select: null, written: 0 };
    made.slot = fakeEl({ querySelector: (/** @type {string} */ q) => (q === "select" && made.slot.innerHTML.includes("<select") ? made.select : null) });
    Object.defineProperty(made.slot, "innerHTML", { get() { return this.html ?? ""; }, set(value) {
      this.html = value;
      made.written += 1;
      made.select = fakeEl({ isSelect: true, value: "", disabled: true, options: [{ textContent: "As the frame" }],
        dataset: { name: "paper" }, classList: { contains: (/** @type {string} */ cls) => cls === "fp-look-s" } });
    } });
    return made;
  };
  const [now, next] = [fieldSlot(), fieldSlot()];
  const slot = now.slot;
  const data = { render: { frames: { paper: /** @type {any} */ ({ showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }) } } };
  /** @type {any} */
  const card = { frame, looks: new Map(), removing: false, cmdNote: null, imgShown: true, nx: { key: "", state: "empty", fails: 0, retryAt: 0, want: "", guid: null } };
  const cards = new Map([["paper", card]]);
  /** @type {Array<[string, string, unknown]>} */
  const requests = [];
  const state = { fail: "", updated: 0, refreshed: 0 };
  /** @type {string[]} */
  const said = [];
  const image = Object.assign(fakeEl(), {
    classList: { contains: (/** @type {string} */ name) => name === "dv-img" },
    closest: () => ({ getAttribute: () => "paper" }), src: "/A", currentSrc: "/A", complete: true,
  });
  image.setAttribute("src", "/A");
  // Where how a look's change went is said (PIXD-219 r2, 9): under each field; and "Up next" itself, which may be out of sight.
  const notes = /** @type {Record<string, any>} */ ({ ".fp-look-note": fakeEl({ className: "fp-note fp-look-note slot" }), ".fn-look-note": fakeEl({ className: "fp-note fn-look-note slot" }), ".fn": fakeEl(), ".dv-note": fakeEl({ className: "dv-note slot" }) });
  const names = ["sendPhotoLook", "savePhotoLook", "setDrawnLook", "lookField", "paintNote", "paintLook", "onInput", "paintDevice", "onPicture"];
  const api = runInNewContext(`${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
    data, cards, HTMLElement: Select, HTMLInputElement: class {}, HTMLSelectElement: Select,
    HTMLImageElement: class { static [Symbol.hasInstance](/** @type {unknown} */ target) { return target === image; } },
    root: { isConnected: true }, deviceEmptyHtml: () => "", pictureOf: () => ({ key: "B", src: "/B" }),
    lookOf: looksModule.lookOf, lookFieldHtml: looksPart.lookFieldHtml, drawnPhoto: rendersPart.drawnPhoto, chosenPhoto: rendersPart.chosenPhoto,
    setHtml, setAttr, setClass, icon, esc, reason,
    cq: (/** @type {any} */ _card, /** @type {string} */ selector) =>
      selector === ".fp-look" ? now.slot : selector === ".fn-look" ? next.slot : selector === ".dv-img" ? image : (notes[selector] ?? fakeEl()),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    call: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
      requests.push([method, path, JSON.parse(JSON.stringify(body))]);
      if (state.fail) throw new Error(state.fail);
      return { guid: path.split("/").at(-2), look: body.look };
    },
    say: (/** @type {string} */ text, /** @type {string} */ tone) => void said.push(`${tone}: ${text}`),
    updateCard: (/** @type {any} */ of) => {
      state.updated += 1;
      api.paintLook(of);
    },
    refresh: async () => void (state.refreshed += 1),
  });
  api.paintLook(card);
  assert.equal(slot.hidden, false);
  assert.equal(slot.html, looksPart.lookFieldHtml(frame, "fp-look-s"));
  assert.deepEqual([now.select.getAttribute("data-guid"), now.select.value, now.select.disabled, now.select.options[0].textContent], ["AAAA-1", "", false, "As the frame: Natural"]);
  assert.deepEqual([next.slot.hidden, next.written], [true, 0], "no photo is chosen to come: no second field");
  // Painted again: the field is the same element (it may be open, or hold the keyboard); only what it shows is set.
  api.paintLook(card);
  assert.equal(now.written, 1, "written once");
  card.frame = { ...frame, settings: { ...frame.settings, look: "vivid" }, photoLooks: { "AAAA-1": "bw" } };
  api.paintLook(card);
  assert.deepEqual([now.written, now.select.value, now.select.options[0].textContent], [1, "bw", "As the frame: Vivid"]);
  // The frame got another photo: that one is drawn now, and the field is that photo's, once its picture is there.
  const opened = now.select;
  data.render.frames.paper.showing = { guid: "AAAA-2", taken: "2026-08-03" };
  card.frame = { ...card.frame, handed: has("AAAA-2") };
  api.paintDevice(card, 0);
  api.paintLook(card);
  assert.deepEqual([image.src, image.hidden, card.imgShown], ["/B", true, false]);
  assert.equal(slot.hidden, true, "no field for B until B has loaded");
  api.onPicture({ target: image, type: "load" });
  assert.equal(slot.hidden, true, "a late load of A cannot enable B");
  image.currentSrc = image.src;
  api.onPicture({ target: image, type: "load" });
  assert.deepEqual([image.hidden, slot.hidden], [false, false]);
  assert.notEqual(now.select, opened, "an open field is never retargeted");
  assert.equal(opened.getAttribute("data-guid"), "AAAA-1");
  opened.dataset.guid = opened.getAttribute("data-guid");
  opened.value = "vivid";
  api.onInput({ target: opened });
  assert.equal(requests.length, 0, "ignore a delayed event from the detached field");
  assert.deepEqual([now.select.getAttribute("data-guid"), now.select.value], ["AAAA-2", ""]);
  // The fake DOM doesn't mirror data-* attributes into dataset.
  now.select.dataset.guid = now.select.getAttribute("data-guid");
  now.select.value = "natural";
  api.onInput({ target: now.select });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [["PATCH", "/api/v2/frames/clients/paper/photos/AAAA-2/look", { look: "natural" }]]);
  assert.equal(card.frame.photoLooks["AAAA-2"], "natural");
  requests.length = state.updated = state.refreshed = 0;
  // A photo chosen to come (PIXD-219) is not the one on the frame: it has a field of its own beside "Up next", once
  // its small picture is on screen. The field under the picture stays the photo's on the frame, the same element.
  const under = [now.select, now.written];
  /** What pixdcon says comes with the frame's next fetch (PIXD-219 round 3: `upcoming`). @param {string} guid @param {Record<string, unknown>} [more] */
  const coming = (guid, more = {}) => ({ kind: "photo", guid, taken: "2026-08-20", key: `key-${guid}-next`, chosen: true, change: true, why: "choice", ...more });
  data.render.frames.paper.next = { guid: "AAAA-3", taken: "2026-08-20" };
  // (That the playlist names a photo is not that it comes: without pixdcon's word of the next fetch there is no field.)
  api.paintLook(card);
  card.nx = { ...card.nx, want: "AAAA-3", guid: "AAAA-3" };
  api.paintLook(card);
  assert.deepEqual([next.slot.hidden, next.written], [true, 0], "pixdcon does not say it comes: no field");
  card.nx = { ...card.nx, want: "", guid: null };
  card.frame = { ...card.frame, upcoming: coming("AAAA-3") };
  api.paintLook(card);
  assert.deepEqual([next.slot.hidden, next.written], [true, 0], "no field for it until its picture is there");
  card.nx = { ...card.nx, want: "AAAA-3", guid: "AAAA-3" };
  api.paintLook(card);
  assert.deepEqual([next.slot.hidden, next.select.getAttribute("data-guid"), next.select.disabled], [false, "AAAA-3", false]);
  assert.deepEqual([now.select, now.written, now.select.getAttribute("data-guid")], [...under, "AAAA-2"], "the field under the picture is as it was");
  next.select.dataset.guid = next.select.getAttribute("data-guid");
  next.select.value = "bw";
  api.onInput({ target: next.select });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [["PATCH", "/api/v2/frames/clients/paper/photos/AAAA-3/look", { look: "bw" }]]);
  requests.length = state.updated = state.refreshed = 0;
  // Another photo is chosen while the first one's small picture is still up: its field goes, and none stands for
  // the new one until that one's picture is there. The photo on the frame chosen again is no second photo.
  const chosen = next.select;
  data.render.frames.paper.next = { guid: "AAAA-4", taken: "2026-08-21" };
  card.frame = { ...card.frame, upcoming: coming("AAAA-4") };
  api.paintLook(card);
  assert.deepEqual([next.slot.hidden, next.slot.html, chosen.getAttribute("data-guid")], [true, "", "AAAA-3"]);
  data.render.frames.paper.next = { guid: "AAAA-2", taken: "2026-08-03" };
  card.nx = { ...card.nx, want: "AAAA-2", guid: "AAAA-2" };
  // (Whether it comes anew, in another render, or the fetch brings nothing new.)
  for (const upcoming of [coming("AAAA-2"), coming("AAAA-2", { chosen: false, why: "anew" }), coming("AAAA-2", { chosen: false, change: false, why: "same" })]) {
    card.frame = { ...card.frame, upcoming };
    api.paintLook(card);
    assert.equal(next.slot.hidden, true, JSON.stringify(upcoming));
  }
  // PIXD-219 r3 (8): the frame's own order goes on. The photo that follows is not named beside "Up next", and has
  // no field there, though the page once chose a photo (a pending "Choose photo" in the list of changes says
  // nothing of what comes). A frame's first photo, and the one after a card or a removed photo, are named and have one.
  card.nx = { ...card.nx, want: "AAAA-5", guid: "AAAA-5" };
  card.frame = { ...card.frame, pictureActions: [{ kind: "Choose photo", status: "pending" }], upcoming: coming("AAAA-5", { chosen: false, why: "step" }) };
  api.paintLook(card);
  assert.equal(next.slot.hidden, true, "its own order: no photo named, no field");
  card.frame = { ...card.frame, handed: null, upcoming: coming("AAAA-5", { chosen: false, why: "first" }) };
  api.paintLook(card);
  assert.deepEqual([next.slot.hidden, next.select.getAttribute("data-guid")], [false, "AAAA-5"], "a frame's first photo");
  card.frame = { ...card.frame, handed: { ...has("AAAA-2"), kind: "comparison" }, upcoming: coming("AAAA-5", { chosen: false, why: "anew" }) };
  api.paintLook(card);
  assert.deepEqual([next.slot.hidden, next.select.getAttribute("data-guid")], [false, "AAAA-5"], "the photo again, after a comparison");
  card.frame = { ...card.frame, handed: has("AAAA-2"), pictureActions: [], upcoming: undefined };
  data.render.frames.paper.next = null;
  card.nx = { ...card.nx, want: "", guid: null };
  // A test card or a comparison is no photo: no field, whether it is asked for or on the frame. Nor before the
  // frame was handed a picture, and none for a photo that is gone (removed while the frame sleeps).
  for (const [more, rendering] of /** @type {Array<[Record<string, unknown>, any]>} */ ([
    [{ testCard: true }, data.render.frames.paper],
    [{ testCard: true, comparison: { guid: "AAAA-1" } }, data.render.frames.paper],
    [{ handed: { ...has("AAAA-1"), kind: "card", guid: null } }, data.render.frames.paper],
    [{ handed: { ...has("AAAA-1"), kind: "comparison" } }, data.render.frames.paper],
    [{ handed: { ...has("AAAA-1"), guid: null, key: null } }, { showing: null, next: null }],
    [{ handed: null }, { showing: null, next: null }],
  ])) {
    card.frame = { ...frame, ...more };
    data.render.frames.paper = rendering;
    api.paintLook(card);
    assert.deepEqual([slot.hidden, next.slot.hidden], [true, true], JSON.stringify(more));
  }
  data.render.frames.paper = { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null };
  card.frame = frame;
  api.paintLook(card);
  assert.equal(slot.hidden, false);
  const select = now.select;

  // A choice in it: the chooser's request, for the photo the field stood for; the answer shows at once.
  const wrote = (/** @type {string} */ selector) => [notes[selector].innerHTML.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "").replaceAll("&#39;", "'"), notes[selector].className.endsWith(" bad")];
  await api.setDrawnLook(card, "AAAA-1", "vivid");
  assert.deepEqual(requests, [["PATCH", "/api/v2/frames/clients/paper/photos/AAAA-1/look", { look: "vivid" }]]);
  assert.deepEqual([JSON.parse(JSON.stringify(card.frame.photoLooks)), card.lookNote.text, card.lookNote.tone, select.value, state.updated, state.refreshed, card.looks.size], [{ "AAAA-1": "vivid" }, "Own look saved", "ok", "vivid", 1, 1, 0]);
  // PIXD-219 r2 (9): how it went is said right under the field, which stands in the frame's own column on every
  // tab. Not in the Picture group's line, which only Content shows: there a failure was said to nobody.
  assert.deepEqual([wrote(".fp-look-note"), wrote(".fn-look-note"), card.cmdNote], [["Own look saved", false], ["", false], null]);
  // The caption's "Use the frame's look", and the field's first choice: null.
  await api.setDrawnLook(card, "AAAA-1", null);
  assert.deepEqual(requests.at(-1), ["PATCH", "/api/v2/frames/clients/paper/photos/AAAA-1/look", { look: null }]);
  assert.deepEqual([JSON.parse(JSON.stringify(card.frame.photoLooks)), card.lookNote.text, select.value], [{}, "The frame's look again", ""]);
  // Not saved: said under the field, as what went wrong, and the field shows what pixdcon has.
  state.fail = "Unknown look";
  select.value = "grain";
  await api.setDrawnLook(card, "AAAA-1", "grain");
  assert.deepEqual([card.lookNote.text, card.lookNote.tone, card.lookNote.where, JSON.parse(JSON.stringify(card.frame.photoLooks)), select.value], ["The look was not saved: Unknown look", "bad", "now", {}, ""]);
  assert.deepEqual([wrote(".fp-look-note"), wrote(".fn-look-note"), card.cmdNote], [["The look was not saved: Unknown look", true], ["", false], null]);
  // Asked beside "Up next" (the look of a photo that is to come): said there, under that field; and under the
  // picture once "Up next" has nothing to say any more and is out of sight.
  await api.setDrawnLook(card, "AAAA-3", "grain", "next");
  assert.deepEqual([wrote(".fp-look-note"), wrote(".fn-look-note")], [["", false], ["The look was not saved: Unknown look", true]]);
  notes[".fn"].hidden = true;
  api.paintLook(card);
  assert.deepEqual([wrote(".fp-look-note"), wrote(".fn-look-note")], [["The look was not saved: Unknown look", true], ["", false]]);
  notes[".fn"].hidden = false;
  // Saved after all: why it was not is no longer said.
  state.fail = "";
  await api.setDrawnLook(card, "AAAA-3", null, "next");
  assert.deepEqual([wrote(".fp-look-note"), wrote(".fn-look-note")], [["", false], ["The frame's look again", false]]);
  card.lookNote = null;
  api.paintLook(card);
  assert.deepEqual([wrote(".fp-look-note"), wrote(".fn-look-note")], [["", false], ["", false]]);
  // Nothing without a photo, and nothing while the frame is being removed.
  const sent = requests.length;
  await api.setDrawnLook(card, "", "vivid");
  await api.setDrawnLook({ ...card, removing: true }, "AAAA-1", "vivid");
  assert.equal(requests.length, sent);

  // The page's handlers send it there: the field's input, and the caption's button, each with the photo it carries.
  assert.match(functionSource(source, "onInput"), /if \(shown && where\) void setDrawnLook\(shown, target\.dataset\.guid \?\? "", target\.value \|\| null, where\);/);
  assert.match(functionSource(source, "onClick"), /else if \(act === "look-frame"\) await setDrawnLook\(card, button\.dataset\.guid \?\? "", null, button\.closest\("\.fn"\) \? "next" : "now"\);/);
  // The Picture group's note is the last command's alone (and under the frame's picture when it was asked for there:
  // PIXD-219 round 3; never in both places).
  assert.match(functionSource(source, "paintCommands"), /const atPicture = card\.cmdNote\?\.at === "picture";\s*paintNote\(cq\(card, "\.fp-stage-note"\), atPicture \? card\.cmdNote : null\);\s*const slotNote = cq\(card, "\.dv-note"\);\s*const note = atPicture \? null : card\.cmdNote;\s*paintNote\(slotNote, note\);/);
  assert.doesNotMatch(source, /function cardNote|function lookNoteOnCard/);
  assert.match(functionSource(source, "paintPaper"), /paperCaptionHtml\([^;]+;\s*(?:\/\/[^\n]*\n\s*)*paintLook\(card\);/, "painted with the caption it belongs to");
  // The wording is one vocabulary in the three places: the settings, the picture, the chooser.
  const caption = rendersPart.paperCaptionHtml({ ...frame, photoLooks: { "AAAA-1": "vivid" }, handed: { ...has("AAAA-1"), look: "vivid" } }, { showing: { guid: "AAAA-1", taken: "2026-08-14" } }, { looks: undefined, now: 0 });
  assert.match(caption, /own look · Vivid/);
  assert.match(caption, /data-act="look-frame" data-name="paper" data-guid="AAAA-1">Use the frame's look<\/button>/);
  assert.match(rendersPart.paperCaptionHtml(frame, { showing: { guid: "AAAA-1", taken: "2026-08-14" } }, { looks: undefined, now: 0 }), /as the frame · Natural · Feedback/);
  for (const text of [source, await readFile(resolve(webRoot, "frames/renders.js"), "utf8"), await readFile(resolve(webRoot, "frames/looks.js"), "utf8")]) assert.doesNotMatch(text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ""), /a look of its own/, "one word for it: its own look");
  // The stylesheet: the field's row in the panel, and out of sight in a closed card.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  // The field stands beside its name where both have room, else under it as wide as the column: a look's name is
  // not cut short (at 320 px it was "As the frame: …").
  assert.match(css, /\.p-frames :is\(\.fp-look,\.fn-look\) \.lk-photo\{width:100%;flex-wrap:wrap\}\s*\.p-frames :is\(\.fp-look,\.fn-look\) \.select\{flex:1 1 172px;width:auto;min-width:min\(172px,100%\)\}/);
  assert.match(css, /\.p-frames \.fx-card\[data-open\] \.fc-device > \.fp-look\{margin-top:12px\}/, "under the picture, a row of its own");
  assert.match(css, /\.p-frames \.fn-look\{grid-column:2 \/ -1;grid-row:3\}/, "beside \"Up next\", under its lines");
  assert.match(css, /\.p-frames \.fx-card:not\(\[data-open\]\) :is\(\.fn,\.pw,\.fn-look\)\{display:none\}/);
  // The notes under the fields: a line of their own when they have something to say, none in a closed card.
  assert.match(css, /\.p-frames :is\(\.fp-look-note,\.fn-look-note\):not\(:empty\)\{margin-top:6px\}\s*\.p-frames \.fx-card:not\(\[data-open\]\) \.fp-look-note\{display:none\}/);
  assert.match(css, /\.p-frames \.fn-look-note\{grid-column:2 \/ -1\}/);
});

test("frame panel: New password asks in the page first; only the open question sends, Cancel and Escape never do; the tries send what they sent before", async () => {
  const { renewOpenPaperPassword } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.doesNotMatch(source, /window\.confirm/, "no browser dialog: the question is the page's own");
  /** @param {Record<string, unknown>} [deps] */
  const rig = (deps = {}) => {
    /** @type {string[]} */
    const focused = [];
    /** @type {string[]} */
    const asked = [];
    /** @type {Array<[string, string, unknown]>} */
    const requests = [];
    const buttons = [fakeEl(), fakeEl()];
    /** @type {string[]} */
    const marked = [];
    /** What was painted when a request was through, in order. @type {string[]} */
    const painted = [];
    /** @type {any} */
    const card = { frame: { name: "paper", type: "openpaper", capabilities: ["images"], settingsRev: 1 }, ask: "", removing: false, picking: false, tryNote: null, tryOpen: false, adminNote: null, el: fakeEl({ querySelectorAll: (/** @type {string} */ selector) => (selector === ".fp-try button, .fp-admin button" ? buttons : []) }) };
    const action = runInNewContext(`${functionSource(source, "openPaperAction")}\n${functionSource(source, "askOn")}\nopenPaperAction`, {
      call: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body) => {
        requests.push([method, path, body === undefined ? undefined : JSON.parse(JSON.stringify(body))]);
        marked.push(buttons.map((button) => button.getAttribute("aria-disabled")).join());
        return {};
      },
      renewOpenPaperPassword,
      cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => fakeEl({ focus: () => void focused.push(selector) }),
      window: { location: { origin: "http://127.0.0.1" } },
      say() {}, reason, data: {},
      refresh: async () => {},
      paintAdmin: (/** @type {any} */ c) => void asked.push(c.ask),
      paintRemove() {},
      paintBatteries() {},
      paintPanel: () => void painted.push("panel"),
      paintTry: () => void painted.push(`try:${card.tryOpen}`),
      paintPointer: () => void painted.push("pointer"),
      ...deps,
    });
    return { action, card, focused, asked, requests, buttons, marked, painted };
  };

  // The real password helper, with pixdcon answering 503 to whatever reaches it.
  let sent = 0;
  const real = rig();
  await withFetch(async () => {
    sent += 1;
    return Response.json({ error: "Not now" }, { status: 503 });
  }, async () => {
    // The button opens the question in place; nothing is sent, and the keyboard is on Cancel, not on the dangerous button.
    await real.action("op-password", real.card);
    assert.equal(real.card.ask, "password");
    assert.deepEqual(real.asked, ["password"]);
    assert.equal(real.focused.at(-1), '[data-act="op-password-no"]');
    assert.equal(sent, 0);
    // Cancel takes it back.
    await real.action("op-password-no", real.card);
    assert.equal(real.card.ask, "");
    assert.equal(real.focused.at(-1), '[data-act="op-password"]');
    assert.equal(sent, 0);
    // The confirming action without an open question (a stale button, a second click) sends nothing.
    await real.action("op-password-yes", real.card);
    assert.equal(sent, 0);
    // Asked and confirmed: the one request. It failed here: said in the device's group, the question still open.
    await real.action("op-password", real.card);
    await real.action("op-password-yes", real.card);
    assert.equal(sent, 1);
    assert.equal(real.card.ask, "password");
    assert.equal(real.card.adminNote.tone, "bad");
    assert.equal(real.card.adminNote.text, "Not now");
    assert.equal(real.card.tryNote, null);
    assert.equal(real.card.picking, false);
  });
  // When it goes through, the question closes (the connection sheet takes its place).
  /** @type {Array<[string, string, boolean]>} */
  const renewed = [];
  const fine = rig({
    renewOpenPaperPassword: async (/** @type {unknown} */ _host, /** @type {string} */ name, /** @type {string} */ origin, /** @type {(message: string) => boolean} */ confirm) => {
      if (confirm("Create a new password?")) renewed.push([name, origin, true]);
    },
  });
  await fine.action("op-password", fine.card);
  await fine.action("op-password-yes", fine.card);
  assert.deepEqual(renewed, [["paper", "http://127.0.0.1", true]]);
  assert.equal(fine.card.ask, "");
  assert.equal(fine.card.adminNote, null);

  // The question as the page draws it: what happens, Cancel first, then the dangerous button; before it the plain one.
  const slots = /** @type {Record<string, any>} */ ({});
  const paintAdmin = runInNewContext(`${functionSource(source, "paintNote")}\n${functionSource(source, "paintAdmin")}\npaintAdmin`, {
    esc, icon, setClass, setHtml,
    cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => (slots[selector] ??= fakeEl({ className: selector === ".fp-admin-note" ? "fp-note fp-admin-note slot" : "" })),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
  });
  paintAdmin({ frame: { name: "paper", type: "openpaper" }, ask: "", adminNote: null });
  assert.equal(slots[".fp-pass"].innerHTML, '<button class="btn" type="button" data-act="op-password" data-name="paper">New password…</button>');
  paintAdmin({ frame: { name: "paper", type: "openpaper" }, ask: "password", adminNote: { text: "Not now", tone: "bad", until: 0 } });
  assert.match(slots[".fp-pass"].innerHTML, /^<div class="fx-confirm" role="group" aria-label="New password for paper"><span>Create a new password\? The frame stops connecting until you enter the new password on it\.<\/span>/);
  assert.match(slots[".fp-pass"].innerHTML, /<button class="btn" type="button" data-act="op-password-no" data-name="paper">Cancel<\/button><button class="btn danger" type="button" data-act="op-password-yes" data-name="paper">New password<\/button>/);
  assert.match(slots[".fp-admin-note"].innerHTML, /<span>Not now<\/span>$/);
  assert.equal(slots[".fp-admin-note"].className, "fp-note fp-admin-note slot bad");
  // A frame without a password has no such slot to write.
  delete slots[".fp-pass"];
  paintAdmin({ frame: { name: "inkplate6", type: "inkplate" }, ask: "", adminNote: null });
  assert.equal(slots[".fp-pass"], undefined);
  assert.equal(slots[".fp-admin-note"].className, "fp-note fp-admin-note slot");

  // Escape closes the question, and the keyboard goes back to the button that asked it.
  /** @type {any} */
  const closing = { ask: "password", el: fakeEl({ contains: () => false }) };
  /** @type {string[]} */
  const back = [];
  const closeOpen = runInNewContext(`${source.match(/const ASKS = [^\n]+\n/)?.[0]}\n${["closeOpen", "closeAlbumAsk", "closeLink", "askOn"].map((name) => functionSource(source, name)).join("\n")}\ncloseOpen`, {
    data: {}, ui: { albumConfirm: false, linkOpen: false }, cards: new Map([["paper", closing]]), document: { activeElement: null },
    paintAdmin() {}, paintRemove() {}, paintBatteries() {}, render() {},
    cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => fakeEl({ focus: () => void back.push(selector) }),
    q: () => fakeEl(),
  });
  assert.equal(closeOpen(), true);
  assert.equal(closing.ask, "");
  assert.deepEqual(back, ['[data-act="op-password"]']);
  closing.ask = "remove";
  assert.equal(closeOpen(), true);
  assert.equal(closing.ask, "");
  assert.deepEqual(back, ['[data-act="op-password"]', '[data-act="remove"]']);
  // The battery's two questions (PIXD-219) are the card's as well: Escape takes each back to the button that asked it.
  for (const [ask, opener] of [["kind", "pw-kind"], ["fresh", "pw-fresh"]]) {
    closing.ask = ask;
    assert.equal(closeOpen(), true);
    assert.deepEqual([closing.ask, back.at(-1)], ["", `[data-act="${opener}"]`]);
  }
  assert.equal(closeOpen(), false);

  // The tries: the same requests as before; while one runs the panel's buttons are marked, not disabled (the
  // keyboard stays where it is), and a second one is not sent; what failed is said in their group.
  const tries = rig();
  await tries.action("op-card", tries.card);
  await tries.action("op-comparison", tries.card);
  await tries.action("op-mode", tries.card);
  tries.card.frame = { ...tries.card.frame, testMode: { startedAt: 0, until: Date.now() + 60_000 } };
  await tries.action("op-mode", tries.card);
  assert.deepEqual(tries.requests, [
    ["POST", "/api/v2/frames/clients/paper/test-card", undefined],
    ["POST", "/api/v2/frames/clients/paper/comparison-card", undefined],
    ["POST", "/api/v2/frames/clients/paper/test-mode", { enabled: true }],
    ["POST", "/api/v2/frames/clients/paper/test-mode", { enabled: false }],
  ]);
  assert.deepEqual(tries.marked, ["true,true", "true,true", "true,true", "true,true"]);
  assert.deepEqual(tries.buttons.map((button) => button.getAttribute("aria-disabled")), [null, null]);
  assert.ok(tries.buttons.every((button) => button.disabled === undefined), "never disabled");
  /** @type {(value: unknown) => void} */
  let release = () => {};
  let calls = 0;
  const busy = rig({ call: () => new Promise((done) => ((calls += 1), (release = done))) });
  const running = busy.action("op-card", busy.card);
  await busy.action("op-comparison", busy.card);
  release({});
  await running;
  assert.equal(calls, 1);
  const failing = rig({ call: async () => { throw new Error("Choose an album photo for the comparison card"); } });
  await failing.action("op-comparison", failing.card);
  assert.equal(failing.card.tryNote.text, "Choose an album photo for the comparison card");
  assert.equal(failing.card.tryNote.tone, "bad");
  assert.equal(failing.card.adminNote, null);
  // PIXD-219 r2 (9): why a try did not go through is in sight at once. Its note is inside "Try out", which is
  // folded away: it unfolds for it now (painted right after the request), not with the next overview, by which
  // time the note's ten seconds may be over.
  assert.equal(failing.card.tryOpen, true);
  assert.deepEqual(failing.painted, ["panel", "try:true", "pointer"]);
  assert.equal(failing.card.tryNote.at, undefined, "asked for under Try out: said there");
  // Asked for from Fine-tune's "Compare on the frame" (the button is in the settings, far from "Try out" on a
  // phone): said beside that button as well.
  const pointer = fakeEl({ closest: (/** @type {string} */ selector) => (selector === ".ft-cp" ? fakeEl() : null) });
  const fromSettings = rig({ call: async () => { throw new Error("Choose an album photo for the comparison card"); } });
  await fromSettings.action("op-comparison", fromSettings.card, pointer);
  assert.deepEqual([fromSettings.card.tryNote.text, fromSettings.card.tryNote.at, fromSettings.card.tryOpen], ["Choose an album photo for the comparison card", "fine-tune", true]);
  assert.deepEqual(fromSettings.painted, ["panel", "try:true", "pointer"]);
  // A try that goes through leaves the fold as the person has it (what begins unfolds it with the overview: paintTry).
  assert.deepEqual([tries.card.tryOpen, tries.card.tryNote, new Set(tries.painted).has("try:true")], [false, null, false]);
  // A new password's failure is the device group's, and unfolds nothing.
  assert.equal(real.card.tryOpen, false);
  // The real fold, and the real pointer: the note unfolds "Try out" even when the person had folded it while a
  // try was up; and the pointer shows the words only of a try that was asked for from it.
  const openpaperPart = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const fold = fakeEl();
  const paintTry = runInNewContext(`${functionSource(source, "paintTry")}\npaintTry`, { openPaperTesting: openpaperPart.openPaperTesting, setAttr, cq: () => fold });
  /** @type {any} */
  const folded = { frame: { name: "paper", type: "openpaper", testMode: { startedAt: 0, until: Date.now() + 600_000 } }, tryNote: null, tryOpen: false, tried: true };
  paintTry(folded, Date.now());
  assert.equal(fold.hasAttribute("open"), false, "test mode is on and the person folded it: it stays folded");
  Object.assign(folded, { tryNote: failing.card.tryNote, tryOpen: failing.card.tryOpen });
  paintTry(folded, Date.now());
  assert.equal(fold.hasAttribute("open"), true);
  const slot = fakeEl();
  const paintPointer = runInNewContext(`${functionSource(source, "paintPointer")}\npaintPointer`, { setHtml, comparePointerHtml: rendersPart.comparePointerHtml, keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint() });
  const formOf = { querySelector: (/** @type {string} */ selector) => (selector === ".ft-cp" ? slot : null) };
  paintPointer({ frame: failing.card.frame, form: formOf, tryNote: fromSettings.card.tryNote });
  assert.match(slot.innerHTML, /Compare on the frame<\/button><span class="ft-cp-n">.*<span>Choose an album photo for the comparison card<\/span><\/span>$/);
  paintPointer({ frame: failing.card.frame, form: formOf, tryNote: failing.card.tryNote });
  assert.doesNotMatch(slot.innerHTML, /ft-cp-n/);
  paintPointer({ frame: failing.card.frame, form: null, tryNote: fromSettings.card.tryNote });
  assert.match(functionSource(source, "paintPaper"), /if \(!form\) return;\s*paintPointer\(card\);/);
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  // Its line is under the name and its hint, as wide as both, in the colour of what went wrong; the button does not move for it.
  assert.match(css, /\.p-frames \.ft-k \.ft-cp-n\{grid-column:1 \/ -1;[^}]*color:var\(--bad\)[^}]*\}/);
  assert.match(css, /\.p-frames \.ft-k \.ft-cp:has\(\.ft-cp-n\) > \.link\{grid-column:2;grid-row:1 \/ span 2;[^}]*\}/);
});

/**
 * The lines a glyph of the icon sprite is drawn with. Only straight strokes: a glyph with a curve is not one this
 * measures, and says so.
 * @param {string} d a path's data @returns {Array<[[number, number], [number, number]]>}
 */
function strokes(d) {
  /** @type {Array<[[number, number], [number, number]]>} */
  const lines = [];
  let [x, y] = [0, 0];
  let [sx, sy] = [0, 0];
  for (const [, command, rest] of d.matchAll(/([A-Za-z])([^A-Za-z]*)/g)) {
    const n = (rest.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    const relative = command === command.toLowerCase();
    const kind = command.toLowerCase();
    assert.ok("mlhvz".includes(kind), `only straight strokes are measured, not "${command}"`);
    if (kind === "z") {
      lines.push([[x, y], [sx, sy]]);
      [x, y] = [sx, sy];
    } else if (kind === "h" || kind === "v") {
      for (const value of n) {
        const to = /** @type {[number, number]} */ (kind === "h" ? [relative ? x + value : value, y] : [x, relative ? y + value : value]);
        lines.push([[x, y], to]);
        [x, y] = to;
      }
    } else
      for (let i = 0; i + 1 < n.length; i += 2) {
        const to = /** @type {[number, number]} */ (relative ? [x + n[i], y + n[i + 1]] : [n[i], n[i + 1]]);
        // The first pair of a move starts a stroke; the pairs after it are lines.
        if (kind === "m" && i === 0) [sx, sy] = to;
        else lines.push([[x, y], to]);
        [x, y] = to;
      }
  }
  return lines;
}

test("frame panel: a glyph that stands alone in a button is measured: its box and the weight of its strokes are centred on the 24 grid, and it sits in a 16 px box in the middle of a 32 px square", async () => {
  const index = await readFile(resolve(webRoot, "index.html"), "utf8");
  /** @param {string} name */
  const measure = (name) => {
    const symbol = new RegExp(`<symbol id="i-${name}" viewBox="0 0 24 24">(.*?)</symbol>`).exec(index)?.[1];
    assert.ok(symbol, `the sprite has ${name}`);
    assert.doesNotMatch(symbol, /<(?:circle|rect|ellipse)/, `${name} is paths only`);
    const lines = [...symbol.matchAll(/<path d="([^"]+)"\/>/g)].flatMap(([, d]) => strokes(d));
    assert.ok(lines.length > 0);
    const xs = lines.flatMap(([a, b]) => [a[0], b[0]]);
    const ys = lines.flatMap(([a, b]) => [a[1], b[1]]);
    // The centre of its box, and the centre of its ink: every stroke's middle, weighed by its length.
    let [length, mx, my] = [0, 0, 0];
    for (const [a, b] of lines) {
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      length += l;
      mx += (l * (a[0] + b[0])) / 2;
      my += (l * (a[1] + b[1])) / 2;
    }
    return { box: [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2], ink: [mx / length, my / length] };
  };
  // The glyphs the panel and the chooser put alone into a button: the chevrons and the cross. Exactly centred.
  for (const name of ["left", "right", "x"]) assert.deepEqual(measure(name), { box: [12, 12], ink: [12, 12] }, name);
  // The skip glyphs the round transport buttons had: their box is nearly centred, their ink is not, and each leans
  // to its own side. That is what sat off centre.
  const [prev, next] = [measure("prev"), measure("next")];
  assert.ok(Math.abs(prev.box[0] - 12) <= 0.25 && Math.abs(next.box[0] - 12) <= 0.25);
  assert.ok(prev.ink[0] - 12 > 0.8 && 12 - next.ink[0] > 0.8, `${prev.ink[0]}, ${next.ink[0]}`);
  // So no button without a word carries them any more, in the panel, on the picture's halves or in the gallery.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.doesNotMatch(source, /icon\("(?:prev|next)"/);
  assert.doesNotMatch(source, /icon: "(?:prev|next)"/);
  const commands = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0] ?? "";
  const wordless = [...commands.matchAll(/^ {2}\w+: \{ icon: "(\w+)", label: "[^"]+", sent: "[^"]+" \},$/gm)].map(([, glyph]) => glyph);
  assert.deepEqual(wordless, ["left", "right"], "Previous and Next: a chevron each; every other command has its word");
  assert.deepEqual([...functionSource(source, "paintCommands").matchAll(/step\("-?1", "(\w+)", /g)].map(([, glyph]) => glyph), ["left", "right"]);
  assert.deepEqual([...functionSource(source, "cardHtml").matchAll(/data-side="\w+"[^>]*>\$\{icon\("(\w+)", ""\)\}/g)].map(([, glyph]) => glyph), ["left", "right"]);
  const gallery = await readFile(resolve(webRoot, "frames/gallery.js"), "utf8");
  assert.deepEqual([...gallery.matchAll(/<button class="(?:btn gv-x|btn ga-x|gv-go)"[^>]*>\$\{icon\("(\w+)", ""\)\}<\/button>/g)].map(([, glyph]) => glyph).sort(), ["left", "right", "x", "x"]);
  // The geometry: the app's 32 px button as a square, the glyph's 16 px box centred in it; no circles left.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(await readFile(resolve(webRoot, "app.css"), "utf8"), /\.btn\{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;/);
  assert.match(css, /\.fb-sq\{flex:none;width:32px;padding:0\}/);
  assert.match(css, /\.fb-i\{flex:none;display:grid;place-items:center;width:16px;height:16px\}/);
  assert.match(css, /\.pp-x\{flex:none;width:32px;padding:0\}/);
  assert.match(await readFile(resolve(webRoot, "frames/gallery.css"), "utf8"), /\.gv-x\{width:32px;padding:0\}/);
  assert.doesNotMatch(css, /\.cmd\b/, "the round transport buttons are gone");
  assert.doesNotMatch(`${source}${functionSource(source, "paintCommands")}`, /class="cmd\b/);
});

test("frame panel in the Display Admin: the device's own matters are Advanced's, apart from the everyday actions; what is open stays in sight", async () => {
  const admin = await readFile(resolve(webRoot, "admin.css"), "utf8");
  // Remove frame was Advanced's already; a new password joins it there. The question and the connection sheet (the
  // password is shown once) stay visible whichever tab is open.
  assert.match(admin, /\.adm-fslot:not\(\[data-admin-tab="advanced"\]\) \.p-frames :is\(\.fc-facts,\.fc-remove\)\{display:none\}/);
  assert.match(admin, /\.adm-fslot:not\(\[data-admin-tab="advanced"\]\) \.p-frames \.fp-admin:not\(:has\(\.fp-pass \.fx-confirm,\.op-connection\)\)\{display:none\}/);
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.fp-admin\{margin-top:18px;padding-top:16px;border-top:1px solid var\(--line\)\}/, "apart: a line and room above it");
  // The status line is one strip; the groups share one spacing; the closed card keeps only the picture's row.
  assert.match(css, /\.fp\{width:100%;display:grid;gap:18px;margin-top:14px\}/);
  assert.match(css, /\.fp-status\{display:flex;flex-wrap:wrap;/);
  assert.match(css, /\.fx-card:not\(\[data-open\]\) :is\(\.fp-status,\.fp-h,\.fp-cmds2,\.fp-look,\.fp-try,\.fp-admin\)\{display:none\}/);
  // Remove frame keeps its question and its request.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.match(functionSource(source, "paintRemove"), /data-act="remove-no" data-name="\$\{name\}"\$\{off\}>Cancel<\/button><button class="btn danger" type="button" data-act="remove-yes" data-name="\$\{name\}"\$\{off\}>/);
  assert.match(functionSource(source, "paintRemove"), /<button class="btn fx-remove" type="button" data-act="remove" data-name="\$\{name\}">\$\{icon\("trash"\)\}Remove frame…<\/button>/);
});

test("frame panel: what test mode costs is said only once both figures are real numbers; until then there is no such sentence and no room for one", async () => {
  const openpaper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const { openPaperCostText, openPaperModeHintHtml, TEST_WAKE_MEASURED_SECONDS: wake, TEST_BATTERY_MEASURED_PERCENT_PER_HOUR: battery } = openpaper;
  const sentence = "In test mode the frame wakes every ~62 s and uses ~1.5 % battery per hour.";
  assert.equal(openPaperCostText(62, 1.5), sentence);
  // A placeholder, a number as text, nothing, or no real number, in either place: no sentence at all.
  for (const not of ["N (to be measured)", "X (to be measured)", "62", "", null, NaN, Infinity, -Infinity, 0, -3, true, {}, [62]]) {
    assert.equal(openPaperCostText(not, 1.5), "", `wake ${String(not)}`);
    assert.equal(openPaperCostText(62, not), "", `battery ${String(not)}`);
  }
  // The constants are kept (PIXD-185: real-frame measurements only). As they stand the page says nothing; the day
  // both are numbers it says the sentence, with them.
  const measured = typeof wake === "number" && typeof battery === "number";
  assert.equal(openPaperCostText(), measured ? openPaperCostText(wake, battery) : "");
  assert.equal(openPaperCostText() !== "", measured && wake > 0 && battery > 0);
  if (!measured) assert.equal(openPaperCostText(wake, battery), "", "placeholders");

  const now = Date.parse("2026-12-18T12:00:00Z");
  const normal = { name: "paper", type: "openpaper", lastSeenAt: now - 60_000, testMode: null, nextFetchAt: now + 3 * 60 * 60_000 };
  const asleep = { ...normal, testMode: { startedAt: now, until: now + 15 * 60_000 } };
  // Under the switch, by default: what was measured. Nothing measured and nothing else to say: nothing.
  assert.equal(openPaperModeHintHtml(normal, now), openPaperCostText() ? `<p class="fp-hint">${openPaperCostText()}</p>` : "");
  assert.equal(openPaperModeHintHtml(normal, now, ""), "");
  assert.equal(openPaperModeHintHtml(normal, now, openPaperCostText("N (to be measured)", "X (to be measured)")), "");
  assert.match(openPaperModeHintHtml(asleep, now, ""), /^<p class="fp-hint warn">.*press reset once to take test mode now\.<\/span><\/p>$/);
  for (const frame of [normal, asleep]) assert.doesNotMatch(openPaperModeHintHtml(frame, now, ""), /to be measured|battery per hour|wakes every|~/);
  // Measured: the sentence, once, after the hint of a sleeping frame; never on another type's card.
  assert.equal(openPaperModeHintHtml(normal, now, sentence), `<p class="fp-hint">${sentence}</p>`);
  assert.match(openPaperModeHintHtml(asleep, now, sentence), new RegExp(`^<p class="fp-hint warn">.*</p><p class="fp-hint">${sentence.replace(/[.]/g, "\\.")}</p>$`));
  assert.equal(openPaperModeHintHtml(normal, now, "a < b"), '<p class="fp-hint">a &lt; b</p>');
  for (const type of ["ipad", "inkplate"]) assert.equal(openPaperModeHintHtml({ ...normal, type }, now, sentence), "");

  // The page asks for the default (what was measured), and writes the placeholders nowhere else.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.match(functionSource(source, "paintPanel"), /setHtml\(cq\(card, "\.fp-mode-hint"\), openPaperModeHintHtml\(frame, now\)\);/);
  const module = await readFile(resolve(webRoot, "frames/openpaper.js"), "utf8");
  const constants = /^export const TEST_(?:WAKE_MEASURED_SECONDS|BATTERY_MEASURED_PERCENT_PER_HOUR) = [^\n]+;\n/gm;
  assert.equal((module.match(constants) ?? []).length, 2, "both constants are kept");
  assert.doesNotMatch(`${module.replace(constants, "")}${source}`, /to be measured/i);
  assert.equal((module.match(/battery per hour/g) ?? []).length, 1, "the sentence is written in one place: openPaperCostText");
  assert.doesNotMatch(source, /battery per hour|wakes every/);
  // With nothing under the switch its place takes no room (the group's gap is not kept for it).
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.fp-mode\{display:grid;gap:4px;justify-items:start\}/);
  assert.match(css, /\.fp-mode-hint:empty\{display:none\}/);
});

test("frame panel: a picture change is named in the page's words, whatever kind the server wrote; a kind without a name reads in its own words, capitalised", async () => {
  const { pictureActionLabel, pictureActionText, openPaperStatusHtml } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  // Every kind the server writes (clients.js, openpaper.js: openPaperAction) has a name here.
  const named = {
    "Next photo": "Next photo",
    "Previous photo": "Previous photo",
    "Choose photo": "Chosen photo",
    "Sent photo": "Sent photo",
    "Test card": "Test card",
    "Comparison card": "Comparison",
    "Photo again": "Photo again",
    "Smart fill": "Smart fill",
    "Settings: dither": "Settings changed",
    "Settings: dither, match_orientation, saturation": "Settings changed",
  };
  for (const [kind, label] of Object.entries(named)) assert.equal(pictureActionLabel(kind), label, kind);
  const serverRoot = resolve(webRoot, "../src/frames");
  const server = `${await readFile(resolve(serverRoot, "clients.js"), "utf8")}\n${await readFile(resolve(serverRoot, "openpaper.js"), "utf8")}`;
  // The words of each call's kind: its string literals, a template's without what it fills in ("Settings: ${…}").
  const written = [...server.matchAll(/openPaperAction\(name, ([^;]+)\);/g)].flatMap(([, argument]) =>
    [...argument.replace(/\$\{[^}]*\}/g, "").matchAll(/"([^"]+)"|`([^`]+)`/g)].map(([, plain, template]) => (plain ?? template).replace(/:\s*$/, "")),
  );
  assert.equal(written.length, 9, "three steps, a choice Undo gives back, a sent photo, two cards, the smart fill, the settings");
  assert.deepEqual([...new Set(written)].sort(), ["Choose photo", "Comparison card", "Next photo", "Previous photo", "Sent photo", "Settings", "Smart fill", "Test card"], "a kind the server writes that this page has no name for: name it in ACTION_LABELS");
  for (const kind of written) assert.equal(pictureActionLabel(kind), /** @type {Record<string, string>} */ (named)[kind] ?? "Settings changed", kind);
  // The same kind in another spelling (lower case, dashes, underscores, loose spaces), and kinds to come.
  for (const [kind, label] of [
    ["settings", "Settings changed"],
    ["SETTINGS", "Settings changed"],
    ["settings: fit", "Settings changed"],
    ["Settings:", "Settings changed"],
    ["next", "Next photo"],
    ["next_photo", "Next photo"],
    ["NEXT-PHOTO", "Next photo"],
    ["prev", "Previous photo"],
    ["previous", "Previous photo"],
    ["  choose   photo ", "Chosen photo"],
    ["choose", "Chosen photo"],
    ["test-card", "Test card"],
    ["comparison", "Comparison"],
    ["comparison_card", "Comparison"],
    ["photo-again", "Photo again"],
    ["smart_fill", "Smart fill"],
    ["test_mode", "Test mode on"],
    ["Test mode on", "Test mode on"],
    ["test-mode-off", "Test mode off"],
  ])
    assert.equal(pictureActionLabel(kind), label, kind);
  // A kind without a name: its own words, readable and capitalised; never empty, never a property of the table.
  for (const [kind, label] of [
    ["firmware_update", "Firmware update"],
    ["reboot", "Reboot"],
    ["OTA: v2", "OTA: v2"],
    ["wake-up  call", "Wake up call"],
    ["constructor", "Constructor"],
    ["toString", "ToString"],
    ["__proto__", "Proto"],
    ["", "Change"],
    ["  _ ", "Change"],
    [null, "Change"],
    [undefined, "Change"],
    [42, "Change"],
    [{}, "Change"],
  ])
    assert.equal(pictureActionLabel(kind), label, String(kind));
  for (const kind of [...Object.keys(named), "settings", "next_photo", "firmware_update", "reboot", ""]) assert.match(pictureActionLabel(kind), /^[A-Z]/, kind);
  // In the unfolded list a change of settings says which, named as the settings form names them.
  assert.equal(pictureActionText("Settings: dither, match_orientation, some_new_key"), "Settings changed (Mixing method, Matching photos only, Some new key)");
  assert.equal(pictureActionText("Settings: , "), "Settings changed");
  assert.equal(pictureActionText("settings"), "Settings changed");
  assert.equal(pictureActionText("Choose photo"), "Chosen photo");
  assert.equal(pictureActionText("firmware_update"), "Firmware update");
  assert.equal(pictureActionText(null), "Change");

  // The status line: the name, never the raw kind ("settings waiting for the frame"), whether it waits or arrived.
  const now = Date.parse("2026-12-18T12:00:00Z");
  const frame = { name: "paper", type: "openpaper", lastSeenAt: now, nextFetchAt: now + 60_000, testMode: null, state: {} };
  /** @param {any[]} pictureActions */
  const line = (pictureActions) => openPaperStatusHtml({ ...frame, pictureActions }, now, { changesOpen: true });
  assert.match(line([{ kind: "settings", status: "pending" }]), /<span class="fp-s fp-change wait"><span class="fp-l">.*<b>Settings changed<\/b><span>waiting for the frame<\/span><\/span><\/span>$/);
  assert.match(line([{ kind: "Settings: dither", status: "pending" }]), /<b>Settings changed<\/b><span>waiting for the frame<\/span>/);
  assert.match(line([{ kind: "Comparison card", status: "delivered", deliveredAt: now - 1000 }]), /<b>Comparison<\/b><span>delivered /);
  assert.match(line([{ kind: "Choose photo", status: "pending" }]), /<b>Chosen photo<\/b>/);
  const list = line([{ kind: "choose", status: "delivered", deliveredAt: now }, { kind: "Settings: dither, fit", status: "delivered", deliveredAt: now }, { kind: "smart_fill", status: "delivered", deliveredAt: now }, { kind: "<img src=x>", status: "pending" }]);
  assert.match(list, /<summary [^>]*>.*<b>&lt;img src=x&gt;<\/b><span>waiting for the frame<\/span>/, "a kind without a name is still text, not markup");
  assert.match(list, /<ul aria-label="Picture changes"><li>&lt;img src=x&gt; · waiting for the frame<\/li><li>Smart fill · delivered<\/li><li>Settings changed \([^)]+, [^)]+\) · delivered<\/li><li>Chosen photo · delivered<\/li><\/ul>/);
  for (const html of [list, line([{ kind: "settings", status: "pending" }]), line([{ kind: "next_photo", status: "pending" }, { kind: "test-card", status: "pending" }])])
    assert.doesNotMatch(html, /<(?:b|li)>(?:settings|choose|smart_fill|next_photo|test-card)\b|Settings: /, "no raw kind is shown");
});

test("frame panel: a note with nothing to say takes no room, and what went through is said without moving anything", async () => {
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  const app = await readFile(resolve(webRoot, "app.css"), "utf8");
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  // The app's slot keeps a line's height for what fills it later. That was the empty gap under the picture's row.
  assert.match(app, /\.slot\{min-height:20px;/);
  // The panel's notes are written empty: nothing in them, so `:empty` holds until a note is painted.
  const cardHtml = runInNewContext(`${functionSource(source, "cardHtml")}\ncardHtml`, { esc, icon });
  for (const frame of [
    { name: "paper", type: "openpaper", capabilities: ["images"] },
    { name: "inkplate6", type: "inkplate", capabilities: ["images"] },
    { name: "ipad-wz", type: "ipad", capabilities: ["commands"] },
  ]) {
    const html = cardHtml(frame, "fx1");
    // (The first: how something asked for on the frame's own picture went, under that picture, PIXD-219 round 3.
    // An OpenPaper frame has two more: how a change of a photo's look went, under each of its two fields.)
    const paper = frame.type === "openpaper";
    assert.deepEqual(
      [...html.matchAll(/<p class="((?:dv|fp)-note[^"]*)" role="status" aria-live="polite">([^<]*)<\/p>/g)].map(([, cls, inside]) => [cls, inside]),
      [["fp-note fp-stage-note slot", ""], ...(paper ? [["fp-note fp-look-note slot", ""]] : []), ["fp-note fp-try-note slot", ""], ...(paper ? [["fp-note fn-look-note slot", ""]] : []), ["dv-note slot", ""], ["fp-note pw-msg slot", ""], ["fp-note fp-admin-note slot", ""]],
      frame.type,
    );
    // The picture's note is a child of its group, after the group's name and its buttons (the order it is read in).
    const group = html.slice(html.indexOf('class="fp-g fp-pic"'), html.indexOf('class="fc-settings"'));
    const order = ['<h4 class="fp-h"', 'class="dv-cmds"', 'class="fp-row fp-cmds2"', '<p class="dv-note slot"'].map((mark) => group.indexOf(mark));
    assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `${frame.type}: ${order}`);
  }
  // Empty, a note of the opened card is out of the flow: its group (a grid with a gap) has neither a row nor a gap
  // for it, and no height is kept. It is not taken out of the page (`display:none`): a status that appears together
  // with its text can go unheard.
  assert.match(css, /\.fp-g\{display:grid;gap:8px;min-width:0;width:100%\}/);
  assert.match(css, /\.fx-card\[data-open\] \.dv-note:empty,\.fp-note:empty\{position:absolute;min-height:0\}/);
  assert.doesNotMatch(css, /\.fp-note:empty\{display:none\}/);
  // What went through on the picture sits beside the group's name: the first row, second column, as high as the
  // name's own line, in one line. So that row is as high with it as without it, and nothing below moves.
  assert.match(css, /\.fp-h\{font-size:12px;line-height:18px;/);
  assert.match(css, /\.fx-card\[data-open\] \.fp-pic\{grid-template-columns:auto minmax\(0,1fr\)\}/);
  assert.match(css, /\.fx-card\[data-open\] \.fp-pic > \*\{grid-column:1 \/ -1\}/);
  assert.match(css, /\.fx-card\[data-open\] \.fp-pic > \.fp-h\{grid-area:1 \/ 1\}/);
  assert.match(css, /\.fx-card\[data-open\] \.fp-pic > \.dv-note\{[^}]*min-height:0;line-height:18px;[^}]*\}/);
  assert.match(css, /\.fx-card\[data-open\] \.fp-pic > \.dv-note:not\(\.bad,:empty\)\{grid-area:1 \/ 2;justify-self:end;max-width:100%;white-space:nowrap\}/);
  assert.match(css, /\.fx-card\[data-open\] \.fp-pic > \.dv-note:not\(\.bad\) > span\{min-width:0;overflow:hidden;text-overflow:ellipsis\}/);
  // What went wrong keeps the group's full width under the buttons (every other child spans both columns), in full.
  assert.doesNotMatch(css, /\.dv-note\.bad\{[^}]*(?:nowrap|ellipsis)/);
  // The note that is said most (a command to an iPad) is short enough for that line, and is still a sentence of its own.
  // (An e-paper frame's Pause or Resume is carried out by pixdcon, PIXD-193: its note says that, as short.)
  assert.match(functionSource(source, "sendCommand"), /card\.cmdNote = \{ text: own \? slideshowNote\(command, answer\) : `\$\{sent\} sent to the frame`, tone: "ok", until: Date\.now\(\) \+ 4000, \.\.\.atPictureOf\(button\) \};/);
  for (const note of [parts.slideshowNote("pause", { paused: true, pauseTaken: true }), parts.slideshowNote("resume", { paused: false, pauseTaken: true }), parts.slideshowNote("pause", { paused: true, pauseTaken: false }), parts.slideshowNote("resume", { paused: false, pauseTaken: false })])
    assert.ok(note.length <= "Previous sent to the frame".length + 8 && !/[.]$/.test(note), note);
  assert.doesNotMatch(source, /It reaches the frame within seconds/);
  // The painter marks what went wrong on the slot itself (`bad`), which is what the stylesheet places it by.
  assert.match(functionSource(source, "paintNote"), /note\?\.tone === "bad" \? " bad" : ""/);
});

test("frames page (PIXD-219 r3, 4): what is asked for on the frame's own picture says how it went under that picture, which every tab of the Display Admin shows", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const admin = await readFile(resolve(webRoot, "admin.css"), "utf8");
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  /** A function of the page, or nothing where the page has none of that name (so that this test runs against a page
   * before it, and fails there on what that page does). @param {string} name */
  const maybe = (name) => (new RegExp(`^(?:async )?function ${name}\\(`, "m").test(source) ? functionSource(source, name) : "");
  const commandsSource = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0];

  // The card as the page writes it, and where a part of it stands: its ancestors' classes, outermost first, then its own.
  const cardHtml = runInNewContext(`${functionSource(source, "cardHtml")}\ncardHtml`, { esc, icon });
  const skeleton = cardHtml({ name: "paper", type: "openpaper", capabilities: ["images", "battery"] }, "fx1");
  /** @param {string} cls @returns {string[][]} */
  const chain = (cls) => {
    /** @type {string[][]} */
    const open = [];
    for (const [, closing, tag, attrs, selfClosed] of skeleton.matchAll(/<(\/)?([a-zA-Z0-9]+)((?:\s[^<>]*?)?)(\/)?>/g)) {
      if (closing) {
        open.pop();
        continue;
      }
      const classes = (/\sclass="([^"]*)"/.exec(attrs)?.[1] ?? "").split(/\s+/).filter(Boolean);
      if (classes.includes(cls)) return [...open, classes];
      if (!selfClosed && !["img", "input", "br", "use"].includes(tag)) open.push(classes);
    }
    throw new Error(`no .${cls} in the card`);
  };
  // What each tab of the Display Admin takes out of a frame's card (web/admin.css): the classes it does not show.
  const TABS = ["shows", "settings", "advanced"];
  /** Split at the commas (or spaces) that are in no bracket. @param {string} text @param {string} at */
  const split = (text, at) => {
    const out = [""];
    let depth = 0;
    for (const ch of text) {
      if (ch === "(" || ch === "[") depth += 1;
      if (ch === ")" || ch === "]") depth -= 1;
      if (ch === at && depth === 0) out.push("");
      else out[out.length - 1] += ch;
    }
    return out.map((one) => one.trim()).filter(Boolean);
  };
  /** @param {string} tab @returns {Set<string>} */
  const takenOut = (tab) => {
    const out = new Set();
    for (const [, selectors] of admin.matchAll(/([^{}]*data-admin-tab[^{}]*)\{[^{}]*display:none[^{}]*\}/g)) {
      for (const selector of split(selectors.replace(/\/\*[\s\S]*?\*\//g, ""), ",")) {
        const scope = /^\.adm-fslot(?:\[data-admin-tab="(\w+)"\]|:not\(\[data-admin-tab="(\w+)"\]\)) /.exec(selector);
        if (!scope) continue;
        if (scope[1] ? scope[1] !== tab : scope[2] === tab) continue;
        // Whom the rule is about: the last part of the selector, without its conditions.
        let subject = split(selector, " ").at(-1) ?? "";
        for (let before = ""; before !== subject; ) {
          before = subject;
          subject = subject.replace(/:(?:not|has)\((?:[^()]|\([^()]*\))*\)/g, "");
        }
        for (const [, name] of subject.matchAll(/\.([\w-]+)/g)) out.add(name);
      }
    }
    return out;
  };
  /** A part of the card is in sight on a tab: neither it nor anything it stands in is taken out there. @param {string} cls @param {string} tab */
  const seen = (cls, tab) => !chain(cls).some((classes) => classes.some((one) => takenOut(tab).has(one)));
  // (The reading of the stylesheet holds for what is known of it: the frame's own column on every tab, the Picture
  // group, "Up next" and the battery on Content alone, the facts on Advanced alone.)
  assert.deepEqual(TABS.map((tab) => [seen("dv", tab), seen("dv-cap", tab), seen("dv-half", tab), seen("fp-pic", tab), seen("fn", tab), seen("pw", tab), seen("fc-facts", tab)]), [
    [true, true, true, true, true, true, false],
    [true, true, true, false, false, false, false],
    [true, true, true, false, false, false, true],
  ]);
  assert.deepEqual(TABS.map((tab) => seen("dv-note", tab)), [true, false, false], "the Picture group's note is Content's");

  // The page's own actions, with pixdcon refusing (all of the frame's photos are hidden; a frame that cannot be reached).
  const cards = new Map();
  /** @type {any} */
  const api = runInNewContext(`${commandsSource}\n${maybe("atPictureOf")}\n${["pickNext", "sendCommand", "paintNote", "photosHref", "paintCommands"].map((name) => functionSource(source, name)).join("\n")}\n({ pickNext, sendCommand, paintCommands })`, {
    data: { album: { set: true, photos: 40 }, render: { frames: {} } }, cards, esc, icon, setAttr, setClass, setHtml, reason,
    slideshow: parts.slideshow, slideshowNote: parts.slideshowNote,
    cq: (/** @type {any} */ card, /** @type {string} */ selector) => card.slot(selector),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    call: async () => { throw new Error("no photo of this frame can be shown"); },
    say() {}, refresh: async () => false,
    updateCard: (/** @type {any} */ card) => api.paintCommands(card),
  });
  /** A control of the card: in the frame's own column (a half of its picture) or in the Picture group. @param {Record<string, string>} dataset @param {boolean} onPicture */
  const control = (dataset, onPicture) => {
    const button = fakeEl({ dataset, closest: (/** @type {string} */ selector) => (onPicture && selector === ".fc-device" ? {} : null) });
    button.removeAttribute = (/** @type {string} */ attr) => void (attr.startsWith("data-") && delete button.dataset[attr.slice(5)]);
    return button;
  };
  /** Where the card says how the last action went: the classes of the slots that carry it. @param {any} card @param {string} words */
  const saidIn = (card, words) => ["fp-stage-note", "dv-note"].filter((cls) => card.slots[`.${cls}`]?.innerHTML.includes(words));
  for (const [frame, act, dataset, words] of /** @type {Array<[any, "pickNext"|"sendCommand", Record<string, string>, string]>} */ ([
    [{ name: "paper", type: "openpaper", capabilities: ["images", "battery"], commands: [], state: {} }, "pickNext", { step: "1" }, "Not chosen: no photo of this frame can be shown"],
    [{ name: "inkplate6", type: "inkplate", capabilities: ["images", "battery"], commands: [], state: {} }, "pickNext", { step: "-1" }, "Not chosen: no photo of this frame can be shown"],
    [{ name: "ipad-wz", type: "ipad", capabilities: ["commands"], commands: ["next", "prev", "pause", "resume"], state: { playing: true } }, "sendCommand", { command: "next" }, "Not sent: no photo of this frame can be shown"],
  ])) {
    // On the frame's picture, which every tab shows: said under that picture, on every tab.
    const card = panelCard(frame);
    cards.set(frame.name, card);
    await api[act](control({ ...dataset }, true), frame.name);
    api.paintCommands(card);
    const where = saidIn(card, words);
    assert.equal(where.length, 1, `${frame.type}: said once (${where})`);
    for (const tab of TABS) assert.ok(seen(where[0], tab), `${frame.type}, pressed on the picture: ".${where[0]}" is out of sight on the ${tab} tab, so nobody is told "${words}"`);
    assert.equal(where[0], "fp-stage-note");
    assert.match(card.slots[".fp-stage-note"].className, /\bbad$/, "marked as what went wrong");
    // In the Picture group (Content's): said there, beside the buttons, as before. Never in both places.
    await api[act](control({ ...dataset }, false), frame.name);
    api.paintCommands(card);
    assert.deepEqual(saidIn(card, words), ["dv-note"], frame.type);
    assert.equal(card.slots[".fp-stage-note"].innerHTML, "");
  }
  // The same for the caption's Remove (test/frames/send-page.test.js runs it): the caption is in the frame's column.
  assert.match(functionSource(source, "onClick"), /else if \(act === "sent-remove"\) await removeDrawn\(card, button\.dataset\.guid \?\? "", button\);/);
  // The slot is the frame's own: after the caption, a status that is read out, empty until there is something to say
  // (then it takes no room: frames.css `.fp-note:empty`). A closed card has the line its Picture note has.
  assert.deepEqual(chain("fp-stage-note").map((classes) => classes[0]), ["fx-card", "fc-body", "fc-device", "fp-note"]);
  assert.match(skeleton, /<p class="dv-cap"><\/p>\s*<p class="fp-note fp-stage-note slot" role="status" aria-live="polite"><\/p>/);
  assert.match(css, /\.p-frames \.fx-card:not\(\[data-open\]\) \.fp-stage-note\{grid-area:note;/);
  assert.match(css, /\.p-frames \.fx-card:not\(\[data-open\]\) \.fp-stage-note:empty\{display:none\}/);
});

// --- PIXD-186, gate r1 (Codex): one photo, the chooser's guard, the card's questions, one removal -------------------

test("frame panel (gate r1, 3): a card asks one question at a time; each Cancel, and Escape, takes back the question in sight and no other", async () => {
  const rig = await chooserRig();
  const { api, card, click, press } = rig;
  /** @param {any} of @param {string} selector @param {string} act */
  const at = (of, selector, act) => rendered(of.slots[selector]?.innerHTML ?? "", act);
  const asking = (/** @type {any} */ of) => /^<div class="fx-confirm"/.test(of.slots[".fc-remove"].innerHTML) ? "remove" : /^<div class="fx-confirm"/.test(of.slots[".fp-pass"]?.innerHTML ?? "") ? "password" : "";
  api.paintAdmin(card);
  api.paintRemove(card);
  // New password asks; then Remove frame…: the password question gives way to the removal's.
  await click(at(card, ".fp-pass", "op-password"));
  assert.equal(card.ask, "password");
  assert.equal(asking(card), "password");
  await click(at(card, ".fc-remove", "remove"));
  assert.equal(card.ask, "remove");
  assert.equal(asking(card), "remove");
  assert.equal(card.slots[".fp-pass"].innerHTML, '<button class="btn" type="button" data-act="op-password" data-name="paper">New password…</button>');
  assert.equal(card.slots['[data-act="remove-no"]'].focused, 1, "the keyboard is on the removal's Cancel");
  const armed = at(card, ".fc-remove", "remove-yes");
  // Cancel inside Remove (the gate's case): the removal is taken back, nothing else was open, nothing armed is left.
  await click(at(card, ".fc-remove", "remove-no"));
  assert.equal(card.ask, "");
  assert.equal(asking(card), "");
  assert.equal(card.slots['[data-act="remove"]'].focused, 1);
  await click(armed);
  // The other way round: Remove frame… first, then New password; Cancel in the password question takes back that one.
  await click(at(card, ".fc-remove", "remove"));
  const armedAgain = at(card, ".fc-remove", "remove-yes");
  await click(at(card, ".fp-pass", "op-password"));
  assert.equal(card.ask, "password");
  assert.equal(asking(card), "password");
  await click(armedAgain);
  await click(at(card, ".fp-pass", "op-password-no"));
  assert.equal(card.ask, "");
  assert.equal(asking(card), "");
  // A Cancel of a question that is gone (a stale button) takes back nothing else.
  await click(at(card, ".fc-remove", "remove"));
  await click(rendered('<button class="btn" type="button" data-act="op-password-no" data-name="paper">', "op-password-no"));
  assert.equal(card.ask, "remove");
  await click(at(card, ".fc-remove", "remove-no"));
  assert.deepEqual(rig.requests, [], "no question sent anything");

  // With another card's question open too (that card comes first on the page): a Cancel takes back its own.
  const ink = rig.addCard({ name: "ink", type: "inkplate", displayName: "Ink", capabilities: ["images"], settings: {} });
  api.paintAdmin(ink);
  api.paintRemove(ink);
  await click(at(card, ".fc-remove", "remove"));
  await click(at(ink, ".fc-remove", "remove"));
  await click(at(ink, ".fc-remove", "remove-no"));
  assert.equal(ink.ask, "");
  assert.equal(card.ask, "remove");
  await click(at(card, ".fc-remove", "remove-no"));
  // Escape takes back the question of the card the keyboard is in, not the first one open; then the next one open.
  await click(at(card, ".fp-pass", "op-password"));
  await click(at(ink, ".fc-remove", "remove"));
  rig.doc.activeElement = { within: "ink" };
  assert.equal(press("Escape", fakeEl()).prevented, 1);
  assert.equal(ink.ask, "");
  assert.equal(card.ask, "password");
  assert.equal(press("Escape", fakeEl()).prevented, 1);
  assert.equal(card.ask, "");
  assert.equal(press("Escape", fakeEl()).prevented, 0, "nothing left to take back");
  rig.doc.activeElement = { within: "paper" };
  // The album's Cancels take back their own, never a card's question; Escape in a card's question is that card's.
  await click(at(card, ".fc-remove", "remove"));
  rig.data.album.set = true;
  rig.ui.linkOpen = true;
  const cancel = (/** @type {string} */ act) => {
    const button = fakeEl({ dataset: { act } });
    button.closest = () => button;
    return button;
  };
  await click(cancel("album-cancel"));
  assert.equal(rig.ui.linkOpen, false);
  assert.equal(card.ask, "remove");
  rig.ui.albumConfirm = true;
  await click(cancel("album-clear-no"));
  assert.equal(rig.ui.albumConfirm, false);
  assert.equal(card.ask, "remove");
  rig.ui.albumConfirm = true;
  press("Escape", fakeEl());
  assert.equal(card.ask, "", "the keyboard is in the card's question");
  assert.equal(rig.ui.albumConfirm, true);
  rig.doc.activeElement = null;
  press("Escape", fakeEl());
  assert.equal(rig.ui.albumConfirm, false);
  assert.deepEqual(rig.requests, []);
  // The page writes the album's Cancel with its own action.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.match(source, /<button class="btn" type="button" data-act="album-clear-no">Cancel<\/button><button class="btn danger" type="button" data-act="album-clear-yes">/);
  assert.doesNotMatch(source, /confirm-no/);
});

test("frame panel (gate r1, 4): Remove frame sends one DELETE however often it is confirmed; the question is used up, and the card takes no removal until the overview without the frame is in; New password and Remove link send once too", async () => {
  /** @type {Array<(value: unknown) => void>} */
  const deleting = [];
  const rig = await chooserRig({ answer: (method) => (method === "DELETE" ? new Promise((done) => deleting.push(done)) : {}) });
  const { api, card, click, press } = rig;
  const slot = () => card.slots[".fc-remove"].innerHTML;
  const deletes = () => rig.requests.filter(([method]) => method === "DELETE");
  api.paintAdmin(card);
  api.paintRemove(card);
  const plain = rendered(slot(), "remove");
  const password = rendered(card.slots[".fp-pass"].innerHTML, "op-password");
  await click(plain);
  const yes = rendered(slot(), "remove-yes");
  assert.equal(yes.getAttribute("aria-disabled"), null);
  const first = click(yes);
  assert.deepEqual(deletes(), [["DELETE", "/api/v2/frames/clients/paper", undefined]]);
  // Used up: the question stays in sight while it runs, its buttons marked (they take no click), and says so.
  assert.equal(card.ask, "");
  assert.equal(card.removing, true);
  const marked = rendered(slot(), "remove-yes");
  assert.equal(marked.getAttribute("aria-disabled"), "true");
  assert.equal(rendered(slot(), "remove-no").getAttribute("aria-disabled"), "true");
  assert.match(slot(), /<use href="#i-spinner"\/><\/svg>Removing…<\/button><\/span><\/div>$/);
  // The second click of a double click, on the button as it was and as it is now; asking again; New password; Escape.
  await click(yes);
  await click(marked);
  await click(plain);
  assert.equal(card.ask, "");
  await click(password);
  assert.equal(card.ask, "");
  assert.equal(press("Escape", fakeEl()).prevented, 0);
  assert.equal(deletes().length, 1);
  // It went through. Until the overview without the frame is in, the card still takes no removal.
  /** @type {() => void} */
  let overview = () => {};
  rig.hooks.refresh = () => new Promise((done) => (overview = () => done(undefined)));
  deleting[0]({});
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(rig.seen.wall, ["paper was removed."]);
  assert.equal(card.removing, true);
  await click(yes);
  await click(plain);
  await click(rendered(slot(), "remove-yes"));
  rig.cards.delete("paper");
  overview();
  await first;
  assert.equal(deletes().length, 1, "one DELETE: never a removal and then \"was not removed\"");
  assert.deepEqual(rig.seen.wall, ["paper was removed."]);

  // Not removed: said, the question gone and Remove frame… back; a stale confirmation sends nothing, a new question
  // sends one request more.
  const failing = await chooserRig({ answer: (method) => (method === "DELETE" ? new Error("Not now") : {}) });
  const failed = () => failing.card.slots[".fc-remove"].innerHTML;
  failing.api.paintRemove(failing.card);
  await failing.click(rendered(failed(), "remove"));
  const once = rendered(failed(), "remove-yes");
  await failing.click(once);
  assert.deepEqual(failing.seen.wall, ["bad: paper was not removed: Not now"]);
  assert.equal(failing.card.removing, false);
  assert.equal(failing.card.ask, "");
  assert.match(failed(), /^<button class="btn fx-remove" type="button" data-act="remove" data-name="paper">/);
  await failing.click(once);
  assert.equal(failing.requests.filter(([method]) => method === "DELETE").length, 1);
  await failing.click(rendered(failed(), "remove"));
  await failing.click(rendered(failed(), "remove-yes"));
  assert.equal(failing.requests.filter(([method]) => method === "DELETE").length, 2);

  // New password, with the real helper: a double click on its confirmation is one POST. It failed: the question stays
  // open to be asked again.
  const { renewOpenPaperPassword } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const pw = await chooserRig({ renew: renewOpenPaperPassword });
  pw.api.paintAdmin(pw.card);
  let sent = 0;
  /** @type {() => void} */
  let answer = () => {};
  await withFetch(
    () => {
      sent += 1;
      return new Promise((done) => (answer = () => done(Response.json({ error: "Not now" }, { status: 503 }))));
    },
    async () => {
      await pw.click(rendered(pw.card.slots[".fp-pass"].innerHTML, "op-password"));
      const confirm = rendered(pw.card.slots[".fp-pass"].innerHTML, "op-password-yes");
      const running = pw.click(confirm);
      await new Promise((done) => setImmediate(done));
      await pw.click(confirm);
      assert.equal(sent, 1);
      answer();
      await running;
      assert.equal(sent, 1);
      assert.equal(pw.card.adminNote?.text, "Not now");
      assert.equal(pw.card.ask, "password");
      assert.equal(pw.card.picking, false);
    },
  );

  // Remove link (the album's question): a double click is one PUT; after it, a stale confirmation sends nothing.
  /** @type {() => void} */
  let put = () => {};
  const albumRig = await chooserRig({ answer: (method) => (method === "PUT" ? new Promise((done) => (put = () => done({})))  : {}) });
  albumRig.ui.albumConfirm = true;
  const removeLink = fakeEl({ dataset: { act: "album-clear-yes" } });
  removeLink.closest = () => removeLink;
  const clearing = albumRig.click(removeLink);
  await albumRig.click(removeLink);
  assert.deepEqual(albumRig.requests, [["PUT", "/api/v2/frames/album", { url: null }]]);
  put();
  await clearing;
  assert.equal(albumRig.ui.albumConfirm, false);
  await albumRig.click(removeLink);
  assert.equal(albumRig.requests.length, 1);
});
