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
import { esc } from "../../web/js/format.js";

// Browser helpers use DOM types; load them without pulling those into Node's typecheck.
/** @type {any} */
const { icon, setAttr, setClass, setHtml } = await import(new URL("../../web/js/dom.js", import.meta.url).href);
/** @type {any} */
const picker = await import(new URL("../../web/frames/picker.js", import.meta.url).href);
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

test("frames page: OpenPaper status line (test mode's time left, fetch countdown, delivery state), the switch's sleeping hint; none of it for other types", async () => {
  const { openPaperStatusHtml, openPaperModeHintHtml, openPaperLiveText, openPaperTesting, openPaperCountdown, OPENPAPER_TRANSFER_DRAW_MS } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const now = Date.parse("2026-12-18T12:00:00Z");
  const frame = {
    name: "paper", type: "openpaper", lastSeenAt: now - 60_000,
    testMode: { startedAt: now, until: now + 15 * 60_000 },
    nextFetchAt: now + 3 * 60 * 60_000,
    state: { volts: 4.05, usb: true, charging: false },
    pictureActions: [{ kind: "Next photo", status: "pending" }, { kind: "Settings: dither", status: "delivered", deliveredAt: now - 5000 }],
  };
  // One line of items (PIXD-186), not paragraphs: test mode with its time left, seen, next fetch, battery, changes.
  const html = openPaperStatusHtml(frame, now);
  assert.doesNotMatch(html, /<p[ >]/, "a line of items, no loose paragraphs");
  assert.match(html, /class="fp-s on"[^>]*>.*<b>Test mode<\/b><span>ends in <span class="num" data-op-countdown="\d+">15:00<\/span>/);
  assert.match(html, /<span class="fp-k">Seen<\/span><span class="fp-v"><span class="num" data-ago="\d+"><\/span>/);
  // Beyond the hour a countdown reads as a length of time, not as "180:00".
  assert.match(html, /<span class="fp-k">Next fetch<\/span><span class="fp-v"><span class="num">\d\d:\d\d<\/span> · in <span class="num" data-op-countdown="\d+">3 h<\/span>/);
  assert.match(html, /<span class="fp-k">Battery<\/span><span class="fp-v"><span class="num">4\.05 V<\/span> · low · USB<\/span>/);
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
  assert.doesNotMatch(openPaperStatusHtml({ ...frame, state: {} }, now), /Battery/);
  assert.match(openPaperStatusHtml({ ...frame, nextFetchAt: now - 1000 }, now), /Next fetch<\/span><span class="fp-v">due since <span class="num">\d\d:\d\d<\/span>/);
  assert.match(openPaperStatusHtml({ ...frame, lastSeenAt: null }, now), /Seen<\/span><span class="fp-v">not yet</);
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
    assert.match(openPaperStatusHtml({ ...frame, nextFetchAt }, now), /title="Known once the frame has fetched a picture"><span class="fp-k">Next fetch<\/span><span class="fp-v">unknown</);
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
  assert.match(functionSource(source, "paintPanel"), /setAttr\(cq\(card, '\[data-act="op-mode"\]'\), "aria-checked", String\(openPaperTesting\(frame, now\)\)\);/);
  assert.match(source, /call\("POST", `\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(name\)\}\/test-mode`/);
  assert.match(source, /enabled: !\(card\.frame\.testMode\?\.until > Date\.now\(\)\),/);
  assert.match(source, /querySelectorAll\("\[data-op-countdown\]"\)/);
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
  // The photo chooser's two requests are the page's: what the frame may show, and the choice (the route Previous and
  // Next use). Its view (picker.js) asks for nothing but thumbnails.
  assert.ok(calls.some(({ method, path }) => method === "GET" && path === "/api/v2/frames/clients/x/photos"));
  assert.ok(calls.some(({ method, path }) => method === "POST" && path === "/api/v2/frames/clients/x/next"));
  assert.doesNotMatch(await readFile(resolve(webRoot, "frames/picker.js"), "utf8"), /\bcall\(|\bfetch\(|addEventListener/);
  const routes = declared();
  for (const { method, path } of calls)
    assert.ok(
      routes.some((route) => route.method === method && route.regex.test(path)),
      `${method} ${path} is a frames route`,
    );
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
      assert.equal(card.slots[".dv"].getAttribute("data-rot"), expected, `${type} ${orientation}, fit=${fit}, open=${open}`);
      assert.equal(card.slots[".dv-img"].src, "/api/v2/frames/clients/paper/preview.png?r=sensor-2");
      assert.equal(card.el.hasAttribute("data-open"), open);
    }
  }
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
  const ui = {};
  /** @type {string[][]} */
  const requests = [];
  const {onInput, setAlbum} = runInNewContext(
    ["albumSourceForLink", "onInput", "setAlbum"].map(name => functionSource(script, name)).join("\n") + "\n({onInput,setAlbum})",
    {
      URL, ui, HTMLElement: Input, HTMLInputElement: Input,
      q: (/** @type {string} */ name) => name === "#fx-album-source" ? select : input,
      call: (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body) => requests.push([method,path,JSON.stringify(body)]),
      albumSay() {}, refresh() {},
    },
  );
  for (const [url, source] of [
    ["https://photos.icloud.com/shared/album/0Synthetic_Shared-Link123", "photos-shared-album"],
    ["https://www.icloud.com/sharedalbum/#B1aOldSynthetic", "sharedstreams"],
  ]) {
    input.value = url;
    onInput({target:input});
    assert.equal(select.value,source);
    await setAlbum(input.value);
    assert.deepEqual(requests.at(-1),["PUT","/api/v2/frames/album",JSON.stringify({url,source})]);
  }
});

// --- PIXD-186: the photo chooser (a grid of thumbnails) and the panel under a frame's picture ----------------

/** Synthetic album photos as the server lists them: by the date taken, oldest first. @param {number} n */
function syntheticPhotos(n) {
  return Array.from({ length: n }, (_, i) => ({
    guid: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    taken: new Date(Date.UTC(2020, 0, 1) + i * 7 * 86_400_000).toISOString().slice(0, 10),
  }));
}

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
 * The chooser's dialog for the VM: its slots by selector, and the tiles its grid's HTML holds (each with the row the
 * browser would lay it out in, six to a row), built anew when the grid is written anew. Its buttons (the tiles, the
 * pages, Choose photo) carry their action and frame and find the dialog round them, as the page's click and key
 * handlers look for them.
 * @param {string} [name] the frame's
 * @returns {any}
 */
function fakeChooser(name = "paper") {
  const slots = new Map();
  /** @type {{html: string, tiles: any[]}} */
  const laid = { html: "", tiles: [] };
  /** @type {any} */
  let dialog = null;
  /** What `closest` finds from an element of the dialog: the element as the control (and as `own`), the dialog. @param {any} el @param {string} own */
  const within = (el, own) => (/** @type {string} */ selector) => (selector === own || selector === "[data-act]" ? el : selector === "dialog.pp" ? dialog : null);
  const grid = fakeEl({ querySelectorAll: () => tiles() });
  function tiles() {
    if (laid.html !== grid.innerHTML) {
      laid.html = grid.innerHTML;
      laid.tiles = [...grid.innerHTML.matchAll(/<button class="pp-tile"[^>]* data-guid="([^"]+)" data-i="(\d+)">/g)].map(([, guid, i], k) => {
        const badge = fakeEl();
        /** @type {any} */
        const tile = fakeEl({ dataset: { act: "pp-pick", name, guid, i }, offsetTop: Math.floor(k / 6) * 180, querySelector: () => badge, badge });
        tile.closest = within(tile, ".pp-tile");
        tile.setAttribute("data-i", i);
        return tile;
      });
    }
    return laid.tiles;
  }
  const pages = [-1, 1].map((step) => {
    const button = fakeEl({ dataset: { act: "pp-page", name, step: String(step) } });
    button.setAttribute("data-step", step);
    button.closest = within(button, ".pp-page");
    return button;
  });
  const go = fakeEl({ dataset: { act: "pp-choose", name } });
  go.closest = within(go, ".pp-go");
  slots.set(".pp-go", go);
  dialog = fakeEl({
    open: false,
    closed: 0,
    removed: false,
    tiles,
    pages,
    slot: (/** @type {string} */ selector) => slots.get(selector),
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
      this.closed += 1;
    },
    remove() {
      this.removed = true;
    },
    querySelector(/** @type {string} */ selector) {
      if (selector === '.pp-tile[tabindex="0"]') return tiles().find((tile) => tile.getAttribute("tabindex") === "0") ?? null;
      if (!slots.has(selector)) slots.set(selector, selector === ".pp-grid" ? grid : fakeEl());
      return slots.get(selector);
    },
    querySelectorAll: (/** @type {string} */ selector) => (selector === "button.pp-tile" ? tiles() : selector === ".pp-page" ? pages : []),
  });
  dialog.setAttribute("data-name", name);
  dialog.closest = (/** @type {string} */ selector) => (selector === "dialog.pp" ? dialog : null);
  return dialog;
}

/**
 * The page's own chooser functions (frames.js), run in a VM over a fake card: the real state, painter, requests and
 * key handling; only the DOM and the network are stand-ins. The page's click and key handlers (onClick, onKeydown)
 * run with them, with the real Previous / Next, the panel's actions, the card's questions (New password, Remove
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
    const choose = fakeEl({ dataset: { act: "choose", name: of.name } });
    choose.closest = (/** @type {string} */ selector) => (selector === "[data-act]" ? choose : null);
    return {
      uid: "fx1",
      frame: of,
      slots: {},
      chooseButton: choose,
      el: fakeEl({
        appended: /** @type {any[]} */ ([]),
        append(/** @type {any} */ node) { this.appended.push(node); },
        querySelector: (/** @type {string} */ selector) => (selector === '[data-act="choose"]' ? choose : null),
        contains: (/** @type {any} */ node) => node?.within === of.name,
      }),
      picker: null,
      cmdNote: null,
      picking: false,
      choosing: "",
      ask: "",
      removing: false,
      tryNote: null,
      adminNote: null,
    };
  };
  const card = makeCard(frame);
  const chooseButton = card.chooseButton;
  const cards = new Map([[frame.name, card]]);
  const data = options.data ?? { album: { set: true, photos: 0 }, hidden: [], render: { frames: { [card.frame.name]: { showing: null, next: null } } } };
  const ui = { albumConfirm: false, linkOpen: false, albumBusy: "", albumNote: null };
  /** Where the keyboard is: `{within: name}` is in that frame's card. @type {{activeElement: any}} */
  const doc = { activeElement: null };
  /** The page's own slots (q), by selector. @type {Record<string, any>} */
  const page = {};
  const hooks = { refresh: async () => {} };
  const seen = { updated: 0, refreshed: 0, rendered: 0, dialogs: /** @type {any[]} */ ([]), wall: /** @type {string[]} */ ([]) };
  const call = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body) => {
    // The body as it goes over the wire (and an object of this realm, not the VM's).
    requests.push([method, path, body === undefined ? undefined : JSON.parse(JSON.stringify(body))]);
    const answer = options.answer?.(method, path, body);
    if (answer instanceof Error) throw answer;
    return answer ?? {};
  };
  const names = [
    "pickerMarks", "pickerWhy", "paintPicker", "paintPickerTile", "paintPickerLook", "setPhotoLook", "focusPicked", "closePicker", "loadPicker", "openPicker", "choosePhoto", "noteOnCard", "lookNoteOnCard", "pickerClick", "pickerKey",
    "onClick", "onKeydown", "pickNext", "openPaperAction", "paintNote", "paintAdmin", "paintRemove", "askOn", "removeFrame", "closeOpen", "closeCacheAsk", "closeAlbumAsk", "closeLink", "setAlbum", "albumSay",
  ];
  /** @type {any} */
  const api = runInNewContext(`${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
    ...picker,
    PICKER_PAGE: picker.PAGE,
    data, ui, cards,
    // The album's own hiding view (PIXD-200): none is open in these tests.
    shelf: { uid: "fxa", el: null, frame: null, picker: null, picking: false, choosing: "" },
    // How the OpenPaper renders stand (PIXD-190): nothing asked, nothing answered.
    renders: { stats: null, list: null, ask: "", askOn: "", busy: "", note: null },
    tileRenders: rendersPart.tileRenders, pickedText: rendersPart.pickedText, typicalMs: rendersPart.typicalMs, lookOf: looksPart.lookOf,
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
    fromHtml: (/** @type {string} */ html) => {
      const dialog = fakeChooser(/data-name="([^"]*)"/.exec(html)?.[1]);
      dialog.html = html;
      seen.dialogs.push(dialog);
      return dialog;
    },
    call,
    // The real one ends with the panel's painter, which ends with the chooser's.
    updateCard: (/** @type {any} */ of) => {
      seen.updated += 1;
      api.paintPicker(of);
    },
    paintPanel: (/** @type {any} */ of) => api.paintPicker(of),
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
  return { api, card, cards, data, ui, doc, page, hooks, requests, seen, chooseButton, click, press, addCard };
}

test("photo chooser: a page of the album's thumbnails, newest first; never a rendered preview or a full photo; lazy, in boxes of a fixed shape", async () => {
  const { PAGE, pickerPhotos, tilesHtml, thumbSrc, pageCount, pageText, waitingHtml } = picker;
  /** @type {Array<{guid: string, taken: string}>} */
  const photos = pickerPhotos(syntheticPhotos(250));
  assert.equal(photos.length, 250);
  assert.ok(photos.every((photo, i) => i === 0 || photos[i - 1].taken >= photo.taken), "newest first");
  assert.equal(pageCount(250), 5);
  assert.equal(pageCount(0), 1);
  // One page is in the document at a time: an album of 250 is 60 pictures to ask for, never 250.
  const routes = declared();
  for (const page of [0, 1, 4]) {
    const html = tilesHtml(photos, page, "paper");
    const imgs = [...html.matchAll(/<img ([^>]*)>/g)].map(([, attrs]) => attrs);
    assert.equal(imgs.length, page === 4 ? 10 : PAGE, `page ${page}`);
    assert.ok(imgs.length <= PAGE);
    for (const attrs of imgs) {
      assert.match(attrs, /^alt="" loading="lazy" decoding="async" src="\/api\/v2\/frames\/photos\/[A-Za-z0-9-]+\.jpg"$/);
      const src = /src="([^"]+)"/.exec(attrs)?.[1] ?? "";
      // The thumbnail route (a 320 px JPEG), not a frame's rendered preview and not the photo itself.
      assert.ok(routes.some((route) => route.method === "GET" && route.regex.test(src)), src);
    }
    assert.doesNotMatch(html, /preview\.png|\/images\/|\.heic|\/album\//);
    // Every tile is a button of the frame's chooser with its photo and its place in the whole list.
    const tiles = [...html.matchAll(/<button class="pp-tile" type="button" role="radio" aria-checked="false" tabindex="-1" data-act="pp-pick" data-name="paper" data-guid="([^"]+)" data-i="(\d+)">/g)];
    assert.equal(tiles.length, imgs.length);
    assert.deepEqual(tiles.map(([, guid]) => guid), photos.slice(page * PAGE, (page + 1) * PAGE).map((photo) => photo.guid));
    assert.deepEqual(tiles.map(([, , i]) => Number(i)), photos.slice(page * PAGE, (page + 1) * PAGE).map((_, k) => page * PAGE + k));
  }
  assert.equal(thumbSrc("a b"), "/api/v2/frames/photos/a%20b.jpg");
  // The date taken is the caption; what cannot be read as a date is shown as it came, escaped.
  assert.match(tilesHtml(pickerPhotos([{ guid: "a", taken: "2023-08-05" }]), 0, "paper"), /<span class="pp-date">5 Aug 2023<\/span>/);
  const odd = tilesHtml(pickerPhotos([{ guid: 'a"b', taken: "<synthetic>" }, { guid: "c", taken: "" }]), 0, "<frame>");
  assert.match(odd, /<span class="pp-date">&lt;synthetic&gt;<\/span>/);
  assert.match(odd, /data-name="&lt;frame&gt;" data-guid="a&quot;b"/);
  assert.match(odd, /<span class="pp-date">No date<\/span>/);
  assert.doesNotMatch(odd, /<synthetic>|<frame>/);
  // What is not a photo, and a photo named twice, are not tiles.
  assert.deepEqual(pickerPhotos([{ guid: "a", taken: "2024-01-01" }, null, { taken: "2024-01-02" }, { guid: "a", taken: "2024-01-03" }, { guid: "b" }, "x"]).map((/** @type {any} */ photo) => photo.guid), ["a", "b"]);
  assert.deepEqual(pickerPhotos(undefined), []);
  // The pager says which photos the page holds and from when they are.
  assert.equal(pageText(photos, 0), `1–60 of 250 · ${taken(photos[0].taken)} – ${taken(photos[59].taken)}`);
  assert.equal(pageText(photos, 4), `241–250 of 250 · ${taken(photos[240].taken)} – ${taken(photos[249].taken)}`);
  assert.equal(pageText(pickerPhotos(syntheticPhotos(1)), 0), "1 photo · 1 Jan 2020");
  assert.equal(pageText([], 0), "");
  // While the list is on its way the same boxes wait; nothing in them asks for a picture.
  assert.doesNotMatch(waitingHtml(), /<img|<button/);
  assert.equal((waitingHtml(12).match(/class="pp-tile ph"/g) ?? []).length, 12);
  // The boxes keep their shape before a picture arrives (a square and a caption line), and every column count
  // divides the page, so a page ends on a full row.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.pp-img\{display:block;aspect-ratio:1;/);
  assert.match(css, /\.pp-cap\{display:block;min-height:18px;/);
  assert.match(css, /\.pp\{[^}]*height:min\(880px,90dvh\)/, "the dialog's size does not follow its content");
  const columns = [...css.matchAll(/\.pp-grid\{[^}]*grid-template-columns:repeat\((\d+),minmax\(0,1fr\)\)/g)].map(([, n]) => Number(n));
  assert.deepEqual(columns, [6, 5, 4, 3]);
  for (const n of columns) assert.equal(PAGE % n, 0, `${n} columns`);
});

test("photo chooser: the photo on the frame and the one chosen to come are marked; one photo is the tab stop; the picked one is checked", () => {
  const { pickerPhotos, tileState } = picker;
  /** @type {Array<{guid: string, taken: string}>} */
  const photos = pickerPhotos(syntheticPhotos(5));
  const view = { now: photos[1].guid, next: photos[3].guid, selected: photos[2].guid, active: 2 };
  /** @type {Array<{mark: string, badge: string, label: string, checked: boolean, tabindex: string}>} */
  const states = photos.map((photo, i) => tileState(photo, i, view));
  assert.deepEqual(states.map((state) => state.mark), ["", "now", "", "next", ""]);
  assert.deepEqual(states.map((state) => state.badge), ["", "Now", "", "Up next", ""]);
  assert.deepEqual(states.map((state) => state.checked), [false, false, true, false, false]);
  assert.deepEqual(states.map((state) => state.tabindex), ["-1", "-1", "0", "-1", "-1"]);
  assert.equal(states[1].label, `Photo taken ${taken(photos[1].taken)}, on the frame now`);
  assert.equal(states[3].label, `Photo taken ${taken(photos[3].taken)}, up next`);
  assert.equal(states[0].label, `Photo taken ${taken(photos[0].taken)}`);
  // A photo that is both is the one to come; nothing picked yet checks nothing; no date, no date in the name.
  assert.equal(tileState(photos[0], 0, { now: photos[0].guid, next: photos[0].guid }).mark, "next");
  assert.equal(tileState(photos[0], 0, { now: "", next: "", selected: "", active: 0 }).checked, false);
  assert.equal(tileState({ guid: "x", taken: "" }, 0, {}).label, "Photo");
});

test("photo chooser keyboard: the arrow keys move through the photos and across pages; Home, End and the page keys; other keys move nothing", () => {
  const { PAGE, stepIndex, columnsOf } = picker;
  const grid = { columns: 6, total: 130 };
  assert.equal(stepIndex(0, "ArrowRight", grid), 1);
  assert.equal(stepIndex(1, "ArrowLeft", grid), 0);
  assert.equal(stepIndex(0, "ArrowLeft", grid), 0, "the first photo: nowhere to go, and the key is still the grid's");
  assert.equal(stepIndex(129, "ArrowRight", grid), 129);
  assert.equal(stepIndex(7, "ArrowDown", grid), 13);
  assert.equal(stepIndex(7, "ArrowUp", grid), 1);
  assert.equal(stepIndex(1, "ArrowUp", grid), 1, "the first row of the first page");
  // Across pages: right from a page's last photo, down from its last row, up from its first row.
  assert.equal(stepIndex(PAGE - 1, "ArrowRight", grid), PAGE);
  assert.equal(stepIndex(PAGE, "ArrowLeft", grid), PAGE - 1);
  assert.equal(stepIndex(PAGE - 4, "ArrowDown", grid), PAGE + 2, "the same column of the next page's first row");
  assert.equal(stepIndex(PAGE + 2, "ArrowUp", grid), PAGE - 4, "and back");
  // The last page is short (130 = 2 × 60 + 10: a row of six, then four): down lands on what is there.
  assert.equal(stepIndex(120, "ArrowDown", grid), 126);
  assert.equal(stepIndex(125, "ArrowDown", grid), 129, "no photo below: the last one");
  assert.equal(stepIndex(127, "ArrowDown", grid), 127, "the last row of the last page");
  assert.equal(stepIndex(118, "ArrowDown", grid), 124);
  assert.equal(stepIndex(119, "ArrowDown", grid), 125);
  assert.equal(stepIndex(65, "Home", grid), 60);
  assert.equal(stepIndex(65, "End", grid), 119);
  assert.equal(stepIndex(125, "End", grid), 129);
  assert.equal(stepIndex(65, "Home", { ...grid, ctrl: true }), 0);
  assert.equal(stepIndex(65, "End", { ...grid, ctrl: true }), 129);
  assert.equal(stepIndex(5, "PageDown", grid), 65);
  assert.equal(stepIndex(125, "PageDown", grid), 129);
  assert.equal(stepIndex(65, "PageUp", grid), 5);
  assert.equal(stepIndex(5, "PageUp", grid), 0);
  for (const key of ["a", "Tab", "Enter", " ", "Escape", "Shift"]) assert.equal(stepIndex(5, key, grid), null, key);
  assert.equal(stepIndex(0, "ArrowRight", { columns: 6, total: 0 }), null);
  // Whatever the column count (a count that does not divide the page too), every move stays inside the list.
  for (const columns of [1, 3, 4, 5, 6, 7])
    for (const total of [1, 7, 60, 61, 130])
      for (let i = 0; i < total; i += 1)
        for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]) {
          const to = stepIndex(i, key, { columns, total });
          assert.ok(Number.isInteger(to) && to >= 0 && to < total, `${key} from ${i} of ${total} in ${columns} columns: ${to}`);
        }
  // The columns come from where the browser laid the tiles out.
  assert.equal(columnsOf([0, 0, 0, 0, 180, 180].map((offsetTop) => ({ offsetTop }))), 4);
  assert.equal(columnsOf([{ offsetTop: 0 }]), 1);
  assert.equal(columnsOf([]), 1);
});

test("photo chooser: opens from the card as a dialog, lists what the frame's own route answers (left-out and other-format photos are not in it), and says how many are not offered", async () => {
  const album = syntheticPhotos(200);
  // What the server answers for this frame: without the photos it leaves out and the ones in another format.
  const hidden = [album[10], album[11], album[12]];
  const otherFormat = album.filter((_, i) => i % 10 === 5);
  const unreadable = [album[20]];
  const gone = new Set([...hidden, ...otherFormat, ...unreadable].map((photo) => photo.guid));
  const offered = album.filter((photo) => !gone.has(photo.guid));
  const showing = offered[100];
  const frame = { name: "paper", type: "openpaper", displayName: "Paper <L>", capabilities: ["images"], settings: { match_orientation: true }, skippedPhotos: unreadable };
  const data = {
    album: { set: true, photos: album.length },
    hidden: [
      { guid: hidden[0].guid, scope: "all", frame: null, taken: hidden[0].taken },
      { guid: hidden[1].guid, scope: "frame", frame: "paper", taken: hidden[1].taken },
      { guid: hidden[2].guid, scope: "frame", frame: "paper", taken: hidden[2].taken },
      // Another frame's own list, and a photo no longer in the album: neither is missing from this grid.
      { guid: album[30].guid, scope: "frame", frame: "inkplate6", taken: album[30].taken },
      { guid: "99999999-0000-4000-8000-000000000000", scope: "all", frame: null, taken: null },
    ],
    render: { frames: { paper: { showing: { guid: showing.guid }, next: null } } },
  };
  const rig = await chooserRig({ frame, data, answer: () => ({ photos: offered }) });
  await rig.api.openPicker(rig.card);
  const dialog = rig.seen.dialogs[0];
  // A modal dialog inside the card, so its clicks, keys and pictures come through the part's own listeners.
  assert.equal(rig.seen.dialogs.length, 1);
  assert.equal(dialog.open, true);
  assert.deepEqual(rig.card.el.appended, [dialog]);
  assert.match(dialog.html, /^<dialog class="pp" aria-labelledby="fx1-pp-h" data-name="paper" data-state="loading">/);
  assert.match(dialog.html, /<div class="pp-grid" role="radiogroup" aria-label="Photos, newest first"><\/div>/);
  // One request: the frame's own list, the route that leaves out what the frame would not show.
  assert.deepEqual(rig.requests, [["GET", "/api/v2/frames/clients/paper/photos", undefined]]);
  assert.equal(dialog.getAttribute("data-state"), "ready");
  const picked = rig.card.picker;
  assert.equal(picked.photos.length, offered.length);
  const grid = dialog.slot(".pp-grid").innerHTML;
  for (const photo of [...hidden, ...otherFormat, ...unreadable]) assert.ok(!grid.includes(photo.guid), `${photo.guid} is not offered`);
  assert.ok(!rig.card.picker.photos.some((/** @type {any} */ photo) => gone.has(photo.guid)));
  // It opens on the page of the photo the frame shows, that photo marked and in focus.
  const at = picked.photos.findIndex((/** @type {any} */ photo) => photo.guid === showing.guid);
  assert.equal(picked.active, at);
  assert.equal(picked.page, Math.floor(at / picker.PAGE));
  assert.equal(picked.selected, "", "nothing is picked by opening");
  const tiles = dialog.tiles();
  assert.equal(tiles.length, picker.PAGE);
  const now = tiles.filter((/** @type {any} */ tile) => tile.getAttribute("data-mark") === "now");
  assert.equal(now.length, 1);
  assert.equal(now[0].dataset.guid, showing.guid);
  assert.equal(now[0].badge.textContent, "Now");
  assert.match(now[0].getAttribute("aria-label"), /, on the frame now$/);
  assert.equal(now[0].getAttribute("tabindex"), "0");
  assert.equal(now[0].focused, 1, "the keyboard starts on it");
  assert.equal(tiles.filter((/** @type {any} */ tile) => tile.getAttribute("tabindex") === "0").length, 1, "one tab stop");
  assert.ok(tiles.every((/** @type {any} */ tile) => tile.getAttribute("aria-checked") === "false"));
  // The head says whose photos, how many, and why the album has more.
  const sub = dialog.slot(".pp-sub").innerHTML;
  assert.match(sub, new RegExp(`^<span>Paper &lt;L&gt; · ${offered.length} photos, newest first</span>`));
  assert.match(sub, /<span class="pp-why">Not offered: 3 hidden for this frame · 1 not readable · 20 in another format\.<\/span><span class="pp-why pp-key">rendered for this frame's look: it comes without waiting<\/span>$/);
  assert.equal(album.length - offered.length, 24);
  // More than one page: the pager shows, with the newer end marked as the end on the first page only.
  assert.equal(dialog.slot(".pp-pager").hidden, false);
  assert.equal(dialog.slot(".pp-range").textContent, picker.pageText(picked.photos, picked.page));
  assert.deepEqual(dialog.pages.map((/** @type {any} */ button) => button.getAttribute("aria-disabled")), [null, null]);
  // Nothing picked: the button that chooses takes no click yet.
  assert.equal(dialog.slot(".pp-go").getAttribute("aria-disabled"), "true");
  assert.equal(dialog.slot(".pp-go").innerHTML, "Choose photo");
  assert.equal(dialog.slot(".pp-pick").innerHTML, "");

  // The counting itself.
  const { notOfferedText } = picker;
  assert.equal(notOfferedText({ album: 200, offered: 200 }), "");
  assert.equal(notOfferedText({ album: 200, offered: 190, leftOut: 10 }), "Not offered: 10 hidden for this frame.");
  assert.equal(notOfferedText({ album: 200, offered: 190, leftOut: 4, matching: true }), "Not offered: 4 hidden for this frame · 6 in another format.");
  assert.equal(notOfferedText({ album: 200, offered: 190, leftOut: 4 }), "Not offered: 4 hidden for this frame · 6 not available.");
  assert.equal(notOfferedText({ album: 200, offered: 199, leftOut: 5, unreadable: 2 }), "Not offered: 1 hidden for this frame.", "never more than are missing");
  assert.equal(notOfferedText({ album: 200, offered: 210 }), "", "an album that grew since the overview");
  const fallback = "No photo matches the frame's format, so all otherwise eligible photos are offered.";
  assert.equal(notOfferedText({ album: 200, offered: 200, fallback: true, matching: true }), fallback);
  assert.equal(notOfferedText({ album: 200, offered: 197, fallback: true, matching: true }), `${fallback} Not offered: 3 not available.`);
  assert.equal(notOfferedText({ album: 200, offered: 197, leftOut: 2, unreadable: 1, fallback: true, matching: true }), `${fallback} Not offered: 2 hidden for this frame · 1 not readable.`);
  assert.equal(notOfferedText({ album: 200, offered: 196, leftOut: 2, unreadable: 1, fallback: true, matching: true }), `${fallback} Not offered: 2 hidden for this frame · 1 not readable · 1 not available.`);
  assert.equal(notOfferedText({ album: 200, offered: 199, leftOut: 5, unreadable: 2, fallback: true, matching: true }), `${fallback} Not offered: 1 hidden for this frame.`, "fallback still caps exclusions at the missing count");

  // With no matching format, the actual dialog keeps the hidden/unreadable counts.
  const excluded = new Set([...hidden, ...unreadable].map((photo) => photo.guid));
  const eligible = album.filter((photo) => !excluded.has(photo.guid));
  const fallbackRig = await chooserRig({ frame: { ...frame, orientationFallback: true }, data, answer: () => ({ photos: eligible }) });
  await fallbackRig.api.openPicker(fallbackRig.card);
  assert.equal(fallbackRig.card.picker.photos.length, 196);
  assert.match(fallbackRig.seen.dialogs[0].slot(".pp-sub").innerHTML, /all otherwise eligible photos are offered\. Not offered: 3 hidden for this frame · 1 not readable\./);
  assert.doesNotMatch(fallbackRig.seen.dialogs[0].slot(".pp-sub").innerHTML, /every photo is offered|in another format/);

  // A frame with no photo to offer, and a list that could not be had: said in the dialog, with a way to try again.
  const empty = await chooserRig({ answer: () => ({ photos: [] }) });
  await empty.api.openPicker(empty.card);
  assert.equal(empty.card.picker.state, "empty");
  assert.equal(empty.seen.dialogs[0].slot(".pp-grid").hidden, true);
  assert.match(empty.seen.dialogs[0].slot(".pp-none").innerHTML, /This frame has no photo to choose from\./);
  let fail = true;
  const failing = await chooserRig({ answer: () => (fail ? new Error("pixdcon answered 502") : { photos: syntheticPhotos(3) }) });
  await failing.api.openPicker(failing.card);
  assert.equal(failing.card.picker.state, "failed");
  assert.match(failing.seen.dialogs[0].slot(".pp-none").innerHTML, /The photos could not be loaded: pixdcon answered 502<\/span><button class="btn" type="button" data-act="pp-retry" data-name="paper">/);
  fail = false;
  await failing.api.pickerClick(failing.card, fakeEl({ dataset: { act: "pp-retry" } }), 1);
  assert.equal(failing.card.picker.state, "ready");
  assert.equal(failing.seen.dialogs[0].tiles().length, 3);
  // A list that arrives for a chooser closed meanwhile is dropped.
  /** @type {(value: unknown) => void} */
  let release = () => {};
  const slow = await chooserRig({ answer: () => new Promise((done) => (release = done)) });
  const opening = slow.api.openPicker(slow.card);
  slow.api.closePicker(slow.card);
  release({ photos: syntheticPhotos(3) });
  await opening;
  assert.equal(slow.card.picker, null);
  assert.equal(slow.seen.dialogs[0].removed, true);
});

test("photo chooser: a photo passed by while its file cannot be read is not readable, not in another format (PIXD-198)", async () => {
  const album = syntheticPhotos(30);
  // One skipped for good, two passed by for now, four in another format.
  const frame = { name: "paper", type: "openpaper", capabilities: ["images"], settings: { match_orientation: true }, skippedPhotos: [album[0]], unreadablePhotos: 2 };
  const data = { album: { set: true, photos: album.length }, hidden: [], render: { frames: { paper: { showing: null, next: null } } } };
  const rig = await chooserRig({ frame, data, answer: () => ({ photos: album.slice(7) }) });
  await rig.api.openPicker(rig.card);
  assert.match(rig.seen.dialogs[0].slot(".pp-sub").innerHTML, /Not offered: 3 not readable · 4 in another format\./);
});

test("photo chooser: picking, the pages, and Choose: the existing request (POST …/next with the photo), then the card says what comes; a failure stays in the dialog", async () => {
  const album = syntheticPhotos(130);
  /** @type {any} */
  let answer = (/** @type {string} */ method, /** @type {string} */ _path, /** @type {any} */ body) => (method === "GET" ? { photos: album } : { next: { guid: body.photo, previewKey: "k", taken: "2022-01-01", index: 3, handed: false } });
  const rig = await chooserRig({ answer: (method, path, body) => answer(method, path, body) });
  const { api, card } = rig;
  await api.openPicker(card);
  const dialog = rig.seen.dialogs[0];
  const chosen = () => card.picker;
  const guids = chosen().photos.map((/** @type {any} */ photo) => photo.guid);
  // A click picks: the tile is checked, the foot says what choosing it does, and the button takes a click.
  await api.pickerClick(card, dialog.tiles()[4], 1);
  assert.equal(chosen().selected, guids[4]);
  assert.equal(chosen().active, 4);
  assert.equal(dialog.tiles().filter((/** @type {any} */ tile) => tile.getAttribute("aria-checked") === "true").length, 1);
  assert.equal(dialog.tiles()[4].getAttribute("aria-checked"), "true");
  assert.equal(dialog.tiles()[4].getAttribute("tabindex"), "0");
  assert.equal(dialog.slot(".pp-pick").innerHTML, `<span><b>${taken(chosen().photos[4].taken)}</b> comes with the frame's next fetch</span>`);
  assert.equal(dialog.slot(".pp-go").getAttribute("aria-disabled"), null);
  assert.equal(rig.requests.length, 1, "picking sends nothing");
  // Picking writes no tile anew: the pictures stay as they are.
  const written = dialog.slot(".pp-grid").innerHTML;
  await api.pickerClick(card, dialog.tiles()[7], 1);
  assert.equal(dialog.slot(".pp-grid").innerHTML, written);
  assert.equal(dialog.tiles()[4].getAttribute("aria-checked"), "false");
  assert.equal(dialog.tiles()[7].getAttribute("aria-checked"), "true");
  // The pages: older photos, and back; at an end the button is marked and does nothing.
  const [newer, older] = dialog.pages;
  assert.equal(newer.getAttribute("aria-disabled"), "true");
  await api.pickerClick(card, older, 1);
  assert.equal(chosen().page, 1);
  assert.equal(chosen().active, picker.PAGE, "the tab stop moves to the page");
  assert.equal(dialog.tiles()[0].dataset.guid, guids[picker.PAGE]);
  assert.equal(dialog.slot(".pp-range").textContent, picker.pageText(chosen().photos, 1));
  assert.equal(chosen().selected, guids[7], "what was picked stays picked on another page");
  await api.pickerClick(card, older, 1);
  assert.equal(chosen().page, 2);
  assert.equal(dialog.tiles().length, 10);
  assert.equal(older.getAttribute("aria-disabled"), "true");
  await api.pickerClick(card, older, 1);
  assert.equal(chosen().page, 2);
  await api.pickerClick(card, newer, 1);
  assert.equal(chosen().page, 1);

  // Choose: a failure is said in the dialog, which stays open with the pick.
  answer = () => new Error("This photo is left out of this frame; show it again first");
  await api.pickerClick(card, fakeEl({ dataset: { act: "pp-choose" } }), 1);
  assert.deepEqual(rig.requests.at(-1), ["POST", "/api/v2/frames/clients/paper/next", { photo: guids[7] }]);
  assert.equal(dialog.open, true);
  assert.equal(card.picking, false);
  assert.match(dialog.slot(".pp-pick").innerHTML, /Not chosen: This photo is left out of this frame; show it again first/);
  assert.equal(dialog.slot(".pp-pick").className, "pp-pick slot bad");
  assert.equal(rig.seen.refreshed, 0);
  // Choose, and it goes through: the one request the dropdown made, the answer's `next` on the card, the dialog gone.
  answer = (/** @type {string} */ _method, /** @type {string} */ _path, /** @type {any} */ body) => ({ next: { guid: body.photo, previewKey: "k" } });
  const before = rig.requests.length;
  await api.pickerClick(card, fakeEl({ dataset: { act: "pp-choose" } }), 1);
  assert.equal(rig.requests.length, before + 1);
  assert.deepEqual(rig.requests.at(-1), ["POST", "/api/v2/frames/clients/paper/next", { photo: guids[7] }]);
  assert.equal(rig.data.render.frames.paper.next.guid, guids[7]);
  assert.equal(card.picker, null);
  assert.equal(dialog.open, false);
  assert.equal(dialog.removed, true);
  assert.equal(rig.chooseButton.focused, 1, "the keyboard is back on Choose a photo");
  assert.equal(card.cmdNote, null);
  assert.equal(rig.seen.updated, 1);
  assert.equal(rig.seen.refreshed, 1);

  // A double click picks and chooses. An Inkplate takes the same request; choosing the photo it shows answers no
  // `next`, and the card says so instead of leaving nothing changed without a word.
  const ink = await chooserRig({
    frame: { name: "inkplate6", type: "inkplate", capabilities: ["images"], settings: { sync_at: "03:30" } },
    answer: (method) => (method === "GET" ? { photos: album } : { next: null }),
  });
  await ink.api.openPicker(ink.card);
  const inkDialog = ink.seen.dialogs[0];
  await ink.api.pickerClick(ink.card, inkDialog.tiles()[2], 1);
  assert.match(inkDialog.slot(".pp-pick").innerHTML, /comes with the frame's next sync \(03:30\)<\/span>$/);
  await ink.api.pickerClick(ink.card, inkDialog.tiles()[2], 2);
  assert.deepEqual(ink.requests.at(-1), ["POST", "/api/v2/frames/clients/inkplate6/next", { photo: guids[2] }]);
  assert.equal(ink.card.picker, null);
  assert.equal(ink.card.cmdNote.text, "The frame shows that photo now.");
  // While a choice is on its way a second one is not sent.
  /** @type {(value: unknown) => void} */
  let release = () => {};
  const slow = await chooserRig({ answer: (method) => (method === "GET" ? { photos: album } : new Promise((done) => (release = done))) });
  await slow.api.openPicker(slow.card);
  await slow.api.pickerClick(slow.card, slow.seen.dialogs[0].tiles()[1], 1);
  const first = slow.api.choosePhoto(slow.card);
  assert.equal(slow.card.picking, true);
  assert.match(slow.seen.dialogs[0].slot(".pp-go").innerHTML, /Choosing…$/);
  assert.equal(slow.seen.dialogs[0].slot(".pp-go").getAttribute("aria-disabled"), "true");
  await slow.api.choosePhoto(slow.card);
  await slow.api.pickerClick(slow.card, slow.seen.dialogs[0].tiles()[3], 2);
  release({ next: { guid: "x" } });
  await first;
  assert.equal(slow.requests.filter(([method]) => method === "POST").length, 1);
});

test("photo chooser keyboard in the page: arrows move and pick (turning the page), Enter chooses, Escape closes and sends nothing", async () => {
  const album = syntheticPhotos(130);
  const rig = await chooserRig({ answer: (method, _path, /** @type {any} */ body) => (method === "GET" ? { photos: album } : { next: { guid: body.photo } }) });
  const { api, card } = rig;
  await api.openPicker(card);
  const dialog = rig.seen.dialogs[0];
  const guids = card.picker.photos.map((/** @type {any} */ photo) => photo.guid);
  /** @param {string} key @param {any} target @param {Record<string, unknown>} [more] */
  const press = (key, target, more = {}) => {
    const event = { key, target, prevented: 0, preventDefault() { this.prevented += 1; }, ...more };
    api.pickerKey(card, event);
    return event;
  };
  const focused = () => dialog.tiles().find((/** @type {any} */ tile) => tile.getAttribute("tabindex") === "0");
  // Right, then down a row (six to a row, as laid out): the photo in focus is the picked one, as in a radio group.
  assert.equal(press("ArrowRight", focused()).prevented, 1);
  assert.equal(card.picker.active, 1);
  assert.equal(card.picker.selected, guids[1]);
  press("ArrowDown", focused());
  assert.equal(card.picker.active, 7);
  assert.equal(focused().dataset.guid, guids[7]);
  assert.equal(focused().getAttribute("aria-checked"), "true");
  assert.ok(focused().focused >= 1, "the keyboard follows");
  // At the list's start a key moves nothing but is still taken (the page behind does not scroll).
  press("Home", focused());
  assert.equal(press("ArrowLeft", focused()).prevented, 1);
  assert.equal(card.picker.active, 0);
  // Past the page's last photo: the next page is written and the focus is on its first.
  press("End", focused());
  assert.equal(card.picker.active, picker.PAGE - 1);
  press("ArrowRight", focused());
  assert.equal(card.picker.page, 1);
  assert.equal(card.picker.active, picker.PAGE);
  assert.equal(dialog.tiles()[0].dataset.guid, guids[picker.PAGE]);
  assert.equal(focused().dataset.guid, guids[picker.PAGE]);
  press("PageDown", focused());
  assert.equal(card.picker.page, 2);
  press("End", focused(), { ctrlKey: true });
  assert.equal(card.picker.active, 129);
  press("Home", focused(), { metaKey: true });
  assert.equal(card.picker.page, 0);
  // A key that is not the grid's is left alone (Tab leaves the grid; a letter does nothing).
  for (const key of ["Tab", "a", " "]) assert.equal(press(key, focused()).prevented, 0, key);
  // Outside the photos the arrow keys are the control's own (the pager, the buttons).
  const before = card.picker.active;
  assert.equal(press("ArrowRight", fakeEl()).prevented, 0);
  assert.equal(card.picker.active, before);
  assert.equal(rig.requests.length, 1, "no key so far sent anything");
  // Enter on a photo chooses it: the same request.
  press("ArrowRight", focused());
  press("ArrowRight", focused());
  const enter = press("Enter", focused());
  assert.equal(enter.prevented, 1);
  await Promise.resolve();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(rig.requests.at(-1), ["POST", "/api/v2/frames/clients/paper/next", { photo: guids[2] }]);
  assert.equal(card.picker, null);
  assert.equal(dialog.removed, true);

  // Escape: closed, nothing sent, the keyboard back on the button that opened it; also while the list loads.
  const other = await chooserRig({ answer: () => ({ photos: album }) });
  await other.api.openPicker(other.card);
  await other.api.pickerClick(other.card, other.seen.dialogs[0].tiles()[3], 1);
  const escape = { key: "Escape", target: other.seen.dialogs[0].tiles()[3], prevented: 0, preventDefault() { this.prevented += 1; } };
  other.api.pickerKey(other.card, escape);
  assert.equal(escape.prevented, 1);
  assert.equal(other.card.picker, null);
  assert.equal(other.seen.dialogs[0].open, false);
  assert.equal(other.seen.dialogs[0].closed, 1);
  assert.equal(other.seen.dialogs[0].removed, true);
  assert.equal(other.chooseButton.focused, 1);
  assert.deepEqual(other.requests.map(([method]) => method), ["GET"]);
  // With nothing in focus (a click beside the photos) the moving keys move from the tab stop; Enter chooses nothing.
  const loose = await chooserRig({ answer: () => ({ photos: album }) });
  await loose.api.openPicker(loose.card);
  const looseDialog = loose.seen.dialogs[0];
  const moved = { key: "ArrowRight", target: looseDialog, prevented: 0, preventDefault() { this.prevented += 1; } };
  loose.api.pickerKey(loose.card, moved);
  assert.equal(moved.prevented, 1);
  assert.equal(loose.card.picker.active, 1);
  loose.api.pickerKey(loose.card, { key: "Enter", target: looseDialog, preventDefault() {} });
  assert.deepEqual(loose.requests.map(([method]) => method), ["GET"]);
  // A click puts the keyboard on the photo it picked (a browser that does not focus a clicked button would leave it).
  await loose.api.pickerClick(loose.card, looseDialog.tiles()[5], 1);
  assert.equal(looseDialog.tiles()[5].focused, 1);
  // Closed by the browser itself (its own Escape, a back gesture): the next paint drops the chooser's state.
  looseDialog.open = false;
  loose.api.paintPicker(loose.card);
  assert.equal(loose.card.picker, null);
  assert.equal(looseDialog.removed, true);
  // The page hands every key in the chooser to it, and to nothing behind it; a page change closes it.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const onKeydown = functionSource(source, "onKeydown");
  assert.match(onKeydown, /const chooser = event\.target instanceof Element \? event\.target\.closest\("dialog\.pp"\) : null;\s*if \(chooser\) \{\s*const card = cards\.get\(chooser\.getAttribute\("data-name"\) \?\? ""\);\s*if \(card\) pickerKey\(card, keyboard\);\s*\} else if \(key === "Escape" && \(closeCacheAsk\(\) \|\| closeOpen\(\)\)\) event\.preventDefault\(\);/);
  assert.match(functionSource(source, "place"), /for \(const card of cards\.values\(\)\) closePicker\(card\);/);
  // Its pictures fade in, or give way to a drawn box, through the part's one picture listener.
  assert.match(functionSource(source, "onPicture"), /img\.parentElement\?\.classList\.contains\("pp-img"\)\)\s*img\.parentElement\.setAttribute\(failed \? "data-failed" : "data-loaded", ""\);/);
});

test("photo chooser keyboard: every move brings the photo in focus fully into view, and so does opening", async () => {
  // As it was found (round 2): the chooser opens on the page of the photo on the frame, some rows down; two steps to
  // the right named the new photo in the foot while its tile lay under the dialog's edge.
  const album = syntheticPhotos(130);
  const showing = [...album].reverse()[20]; // newest first: the third photo of the fourth row of six
  const data = { album: { set: true, photos: album.length }, hidden: [], render: { frames: { paper: { showing: { guid: showing.guid }, next: null } } } };
  const rig = await chooserRig({ data, answer: () => ({ photos: album }) });
  const { api, card } = rig;
  await api.openPicker(card);
  const dialog = rig.seen.dialogs[0];
  const nearest = { block: "nearest", inline: "nearest" };
  const focused = () => dialog.tiles().find((/** @type {any} */ tile) => tile.getAttribute("tabindex") === "0");
  // Opening: the keyboard is on the photo the frame shows and its tile is scrolled into view, by the least that
  // shows all of it. One scroll, the page's own: the focus brings none of the browser's with it.
  assert.equal(card.picker.active, 20);
  assert.equal(focused().dataset.guid, showing.guid);
  assert.equal(focused().focused, 1);
  assert.deepEqual(focused().focusOptions, { preventScroll: true });
  assert.deepEqual(focused().scrolled, [nearest]);
  /** How often each tile was scrolled to so far: a move scrolls to its tile once more, and to no other. */
  const counted = new Map([[focused(), 1]]);
  /** @param {string} key @param {number} to @param {Record<string, unknown>} [more] */
  const move = (key, to, more = {}) => {
    api.pickerKey(card, { key, target: focused(), preventDefault() {}, ...more });
    const tile = focused();
    assert.equal(card.picker.active, to, key);
    assert.equal(tile.dataset.i, String(to), `${key}: the tab stop`);
    assert.equal(tile.scrolled.length, (counted.get(tile) ?? 0) + 1, `${key}: scrolled to`);
    assert.deepEqual(tile.scrolled.at(-1), nearest, key);
    assert.deepEqual(tile.focusOptions, { preventScroll: true }, key);
    assert.equal(tile.focused, tile.scrolled.length, `${key}: the keyboard is on it`);
    counted.set(tile, tile.scrolled.length);
    const others = dialog.tiles().filter((/** @type {any} */ other) => other !== tile);
    assert.ok(others.every((/** @type {any} */ other) => other.scrolled.length === (counted.get(other) ?? 0)), `${key}: no other tile`);
  };
  move("ArrowRight", 21);
  move("ArrowRight", 22);
  // Every key that moves: the arrows, the ends of the page and of the list, a page on and back (a page turned by
  // the keyboard is written anew; its tile is scrolled to all the same).
  move("ArrowDown", 28);
  move("ArrowLeft", 27);
  move("ArrowUp", 21);
  move("End", 59);
  move("Home", 0);
  move("ArrowLeft", 0); // at the list's start: nothing to move to, and the tile stays in view
  move("PageDown", 60);
  assert.equal(card.picker.page, 1);
  move("PageUp", 0);
  move("End", 129, { ctrlKey: true });
  assert.equal(card.picker.page, 2);
  move("Home", 0, { metaKey: true });
  // A key that moves nothing scrolls nothing; neither does turning the page with its buttons (that starts at the top).
  const still = focused();
  for (const key of ["Tab", "a", " "]) api.pickerKey(card, { key, target: still, preventDefault() {} });
  assert.equal(still.scrolled.length, counted.get(still));
  await api.pickerClick(card, dialog.pages[1], 1);
  assert.equal(card.picker.page, 1);
  assert.equal(dialog.slot(".pp-body").scrollTop, 0);
  assert.ok(dialog.tiles().every((/** @type {any} */ tile) => tile.scrolled.length === 0 && tile.focused === 0));
  // A pick with the pointer puts the keyboard on its tile the same way.
  await api.pickerClick(card, dialog.tiles()[4], 1);
  assert.deepEqual(dialog.tiles()[4].scrolled, [nearest]);
  assert.equal(rig.requests.length, 1, "none of it sent anything");

  // The one place that does it, and who calls it: the list when it arrives (opening, Try again), every moving key,
  // every pick.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const reveal = functionSource(source, "focusPicked");
  assert.match(reveal, /tile\.focus\(\{ preventScroll: true \}\);\s*tile\.scrollIntoView\(\{ block: "nearest", inline: "nearest" \}\);/);
  assert.match(functionSource(source, "loadPicker"), /paintPicker\(card\);\s*focusPicked\(card\);\s*\}$/);
  assert.match(functionSource(source, "pickerKey"), /picker\.page = Math\.floor\(to \/ PICKER_PAGE\);\s*paintPicker\(card\);\s*focusPicked\(card\);\s*\}$/);
  assert.equal((source.match(/tile\.scrollIntoView\(/g) ?? []).length, 1);
  // (The page's only other one brings the Rendering section into view, from the alert's "See Rendering"; PIXD-190.)
  assert.equal((source.match(/\.scrollIntoView\(/g) ?? []).length, 2);
  assert.doesNotMatch(source, /\.pp-tile[^\n]*\)\)\?\.focus\(\)/, "no bare focus on a tile is left");
  // The scroller is the dialog's body; a tile brought into view keeps the body's own edge round it (and with it the
  // room for its focus ring), so the first row scrolls to the very top and the last to the very end.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.pp-body\{overflow-y:auto;padding:16px 20px 20px;/);
  assert.match(css, /\.pp-tile\{scroll-margin:16px 0 20px\}/);
});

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
const HIDE = (name) => `<button class="btn fb" type="button" data-act="hide" data-name="${name}" aria-haspopup="dialog"><span>Hide photos</span></button>`;

test("frame panel: a status line, then Picture · Try out · Device; every former action is on the card of each type, with one primary action", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const cardHtml = runInNewContext(`${functionSource(source, "cardHtml")}\ncardHtml`, { esc, icon });
  const data = { album: { set: true, photos: 40 } };
  const commandsSource = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0];
  assert.ok(commandsSource);
  const paintCommands = runInNewContext(`${commandsSource}\n${functionSource(source, "paintNote")}\n${functionSource(source, "cardNote")}\n${functionSource(source, "paintCommands")}\npaintCommands`, {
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
    // In the document's order (the keyboard's too): the picture and its caption, the status line, what to do with
    // the picture, what to try, the facts, and last and apart the device's own matters.
    const order = ['class="dv"', 'class="dv-cap"', 'class="fp-status"', 'class="fp-g fp-pic"', 'class="fp-g fp-try"', 'class="fc-facts"', 'class="fp-g fp-admin"', 'class="fc-settings"'].map((mark) => html.indexOf(mark));
    assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `${type}: ${order}`);
    assert.deepEqual([...html.matchAll(/<h4 class="fp-h" id="fx1-g-\w+">([^<]+)<\/h4>/g)].map(([, title]) => title), [type === "ipad" ? "Slideshow" : "Picture", "Try out", "Device"]);
    // Trying things out: the smart crops review on every card; on OpenPaper's alone the comparison's block first
    // (PIXD-190: one block that sends it, says where it is and takes the winner; its buttons are painted into it),
    // then the test card beside the smart crops, and the test mode switch.
    const tryOut = html.slice(html.indexOf('class="fp-g fp-try"'), html.indexOf('class="fc-facts"'));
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
    const device = html.slice(html.indexOf('class="fp-g fp-admin"'), html.indexOf('class="fc-settings"'));
    assert.equal(device.includes('<div class="fp-pass"></div>'), type === "openpaper", type);
    assert.equal(device.includes('<div class="op-credentials"></div>'), type === "openpaper", type);
    assert.match(device, /<div class="fc-remove"><\/div>/);
    assert.doesNotMatch(html.slice(0, html.indexOf('class="fp-g fp-admin"')), /fp-pass|fc-remove|op-credentials/, "nothing of it among the everyday actions");
    // No loose status paragraphs, no stack of buttons, no dropdown.
    assert.doesNotMatch(html, /op-mode-status|op-actions|op-picker|<select/);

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
      // An e-paper frame: Previous, Choose a photo (the primary action), Next. The chooser is on the Inkplate's card
      // too: it takes the same request (frames-api contract: POST …/next with a photo).
      assert.deepEqual(acts(row), ["pick", "choose", "pick"]);
      assert.match(row, new RegExp(`^<button class="btn fb fb-sq" type="button" data-act="pick" data-name="${name}" data-step="-1" aria-label="Previous photo to come" title="Previous photo to come">`));
      assert.match(row, new RegExp(`<button class="btn primary fb fb-main" type="button" data-act="choose" data-name="${name}" aria-haspopup="dialog"><svg class="i " aria-hidden="true"><use href="#i-photo"/></svg><span>Choose a photo</span></button>`));
      assert.match(row, new RegExp(`data-act="pick" data-name="${name}" data-step="1" aria-label="Next photo to come" title="Next photo to come">`));
      // Under it OpenPaper's Send a photo (PIXD-174), and on every card Hide photos (PIXD-200).
      assert.equal(more, `${type === "openpaper" ? SEND : ""}${HIDE(name)}`);
      assert.equal(card.slot(".fp-cmds2").hidden, false);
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
    assert.deepEqual(acts(alone), ["choose"], frame.type);
    assert.equal(alone, `<button class="btn primary fb fb-main" type="button" data-act="choose" data-name="${name}" aria-haspopup="dialog"><svg class="i " aria-hidden="true"><use href="#i-photo"/></svg><span>Choose a photo</span></button>`);
    const bare = () => card.halves.map((/** @type {any} */ half) => [half.hidden, ...["data-act", "data-step", "data-command", "title"].map((attr) => half.getAttribute(attr))]);
    assert.deepEqual(bare(), [[true, null, null, null, null], [true, null, null, null, null]]);
    data.album = { set: true, photos: 2 };
    paintCommands(card);
    assert.deepEqual(acts(card.slot(".dv-cmds").innerHTML), ["pick", "choose", "pick"]);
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
    /else if \(act\?\.startsWith\("op-"\)\) await openPaperAction\(act, card\);/,
    /else if \(act === "choose"\) await openPicker\(card\);/,
    /else if \(act === "send"\) openSendFor\(card\);/,
    /else if \(act === "sent-remove"\) await removeDrawn\(card, button\.dataset\.guid \?\? ""\);/,
    /else if \(act\?\.startsWith\("pp-"\)\) await pickerClick\(card, button, /,
    /\} else if \(act === "remove-yes"\) await removeFrame\(name\);/,
  ])
    assert.match(onClick, wiring);
  for (const request of [
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/commands`, { name: command })',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/next`, step === "clear" ? { photo: null } : { step: Number(step) })',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/next`, { photo: picker.selected })',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-card`)',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/comparison-card`)',
    'call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-mode`, {',
    'call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(name)}`)',
  ])
    assert.ok(source.includes(request), request);
  assert.match(await readFile(resolve(webRoot, "frames/openpaper.js"), "utf8"), /"POST",\s*`\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(name\)\}\/password`,/);
  // The dropdown and its form are gone from the page.
  assert.doesNotMatch(source, /op-picker|photoPickerHtml|new FormData/);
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
    statusHtml: parts.statusHtml,
    data, esc, icon, setAttr, setClass, setHtml,
    cq: (/** @type {any} */ card, /** @type {string} */ selector) => (card.slots[selector] ??= fakeEl()),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    paintAdmin: () => void painted.push("admin"),
    paintPicker: () => void painted.push("picker"),
  });
  /** @type {any} */
  const paper = { frame: { name: "paper", type: "openpaper", capabilities: ["images"], lastSeenAt: now - 1000, nextFetchAt: now + 60_000, testMode: null, state: {}, pictureActions: [] }, slots: {}, tryNote: null, changesOpen: false, said: null };
  paintPanel(paper, now);
  assert.match(paper.slots[".fp-status"].innerHTML, /<span class="fp-k">Next fetch<\/span>/);
  assert.equal(paper.slots[".fp-status"].hidden, false);
  assert.equal(paper.slots['[data-act="op-mode"]'].getAttribute("aria-checked"), "false");
  assert.equal(paper.slots[".fp-mode-hint"].innerHTML, "", "normal operation, nothing measured: nothing under the switch");
  assert.ok(!(".fp-live" in paper.slots), "nothing is announced for the state the card appears with");
  assert.deepEqual(painted, ["admin", "picker"]);
  // Test mode switched on: the switch says so, the line leads with it, and now the screen reader hears it.
  paper.frame = { ...paper.frame, testMode: { startedAt: now, until: now + 900_000 }, pictureActions: [{ kind: "Test card", status: "pending" }] };
  paintPanel(paper, now);
  assert.equal(paper.slots['[data-act="op-mode"]'].getAttribute("aria-checked"), "true");
  assert.match(paper.slots[".fp-status"].innerHTML, /^<span class="fp-s on"/);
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
  // Another type: its own line, no switch, nothing of OpenPaper's.
  /** @type {any} */
  const ink = { frame: { name: "inkplate6", type: "inkplate", capabilities: ["images"], lastSeenAt: now, settings: { sync_at: "03:30" }, state: {} }, slots: {}, tryNote: null, said: null };
  paintPanel(ink, now);
  assert.match(ink.slots[".fp-status"].innerHTML, /Next sync.*03:30.*Chosen photo<\/b><span>waiting for the sync/);
  assert.deepEqual(Object.keys(ink.slots).sort(), [".fp-status", ".fp-try-note"]);
});

test("frame panel: the status line of a frame that syncs or takes commands: seen, next sync, battery, and what has yet to reach it", () => {
  const { statusHtml, statusItem } = parts;
  const ink = { type: "inkplate", capabilities: ["images"], lastSeenAt: 1_700_000_000_000, settings: { sync_at: "03:30" }, state: { battery: { pct: 78.4 } } };
  assert.equal(
    statusHtml(ink, { next: null }),
    '<span class="fp-s"><span class="fp-k">Seen</span><span class="fp-v"><span class="num" data-ago="1700000000000"></span></span></span>' +
      '<span class="fp-s"><span class="fp-k">Next sync</span><span class="fp-v"><span class="num">03:30</span></span></span>' +
      '<span class="fp-s"><span class="fp-k">Battery</span><span class="fp-v"><span class="num">78 %</span></span></span>',
  );
  // A photo chosen in the page: waiting for the sync, then handed to the frame.
  assert.match(statusHtml(ink, { next: { handed: false } }), /<span class="fp-s fp-change wait">.*<b>Chosen photo<\/b><span>waiting for the sync<\/span><\/span>$/);
  assert.match(statusHtml(ink, { next: { handed: true } }), /<span class="fp-s fp-change ok">.*<b>Chosen photo<\/b><span>handed to the frame<\/span><\/span>$/);
  assert.doesNotMatch(statusHtml(ink, undefined), /fp-change/);
  // The iPad: no sync time; a low battery is marked; commands on their way are counted.
  const pad = { type: "ipad", capabilities: ["commands"], lastSeenAt: null, pendingCommands: 2, settings: {}, state: { battery: { pct: 8, charging: false } } };
  const line = statusHtml(pad, undefined);
  assert.match(line, /<span class="fp-k">Seen<\/span><span class="fp-v">not yet<\/span>/);
  assert.doesNotMatch(line, /Next sync/);
  assert.match(line, /<span class="fp-s bad"><span class="fp-k">Battery<\/span><span class="fp-v"><span class="num">8 %<\/span> · low<\/span><\/span>/);
  assert.match(line, /<b>2 commands<\/b><span>waiting for the frame<\/span><\/span>$/);
  assert.match(statusHtml({ ...pad, state: { battery: { pct: 15, charging: true } } }, undefined), /<span class="fp-s"><span class="fp-k">Battery<\/span><span class="fp-v"><span class="num">15 %<\/span> · charging<\/span>/);
  assert.match(statusHtml({ ...pad, state: { battery: { pct: 15 } } }, undefined), /<span class="fp-s warn"><span class="fp-k">Battery/);
  assert.equal(statusItem("A<b>", "v", "warn", 'say "why"'), '<span class="fp-s warn" title="say &quot;why&quot;"><span class="fp-k">A&lt;b&gt;</span><span class="fp-v">v</span></span>');
});

// --- PIXD-193: pause and resume of an e-paper frame's slideshow; the frame's look and a photo's own ------------

test("slideshow (PIXD-193): an OpenPaper and an Inkplate card get the iPad's Pause/Resume toggle under Choose a photo, which stays the one primary action; a frame that says nothing of a pause gets none", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const data = { album: { set: true, photos: 40 } };
  const commandsSource = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0];
  assert.ok(commandsSource);
  const paintCommands = runInNewContext(`${commandsSource}\n${functionSource(source, "paintNote")}\n${functionSource(source, "cardNote")}\n${functionSource(source, "paintCommands")}\npaintCommands`, {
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
    assert.deepEqual(acts(row), ["pick", "choose", "pick"], frame.type);
    assert.equal(more, `<button class="btn fb" type="button" data-act="cmd" data-toggle data-name="${frame.name}"><span class="fb-i"><span class="i-pause">${icon("pause", "")}</span><span class="i-play">${icon("play", "")}</span><span class="fb-busy">${icon("spinner", "")}</span><span class="fb-ok">${icon("check", "")}</span></span><span class="fb-t"></span></button>` + (frame.type === "openpaper" ? SEND : "") + HIDE(frame.name));
    assert.equal(card.slot(".fp-cmds2").hidden, false);
    assert.equal((`${row}${more}`.match(/class="btn primary /g) ?? []).length, 1, `${frame.type}: Choose a photo is still the one primary action`);
    assert.match(row, /<button class="btn primary fb fb-main" type="button" data-act="choose"/);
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
    assert.deepEqual([acts(card.slot(".dv-cmds").innerHTML), acts(card.slot(".fp-cmds2").innerHTML)], [["choose"], ["cmd", ...send, "hide"]]);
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
  assert.deepEqual([acts(old.slot(".dv-cmds").innerHTML), old.slot(".fp-cmds2").innerHTML, old.slot(".fp-cmds2").hidden], [["pick", "choose", "pick"], SEND + HIDE("paper"), false]);
  // … and so is one that lists the commands but says nothing of a pause, or the other way round.
  for (const half of [{ commands: ["pause", "resume"] }, { commands: [], paused: false }]) {
    const card = cardOf({ name: "paper", type: "openpaper", capabilities: ["images"], state: {}, ...half });
    paintCommands(card);
    assert.equal(card.slot(".fp-cmds2").innerHTML, SEND + HIDE("paper"), JSON.stringify(half));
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
  const sendCommand = runInNewContext(`${commandsSource}\n${functionSource(source, "sendCommand")}\nsendCommand`, {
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
  const press = async (/** @type {string} */ name, /** @type {string} */ command) => {
    const button = fakeEl({ dataset: { command } });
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
  // The iPad is as it was: its command is sent to the frame, which takes it.
  answers["ipad-wz"] = { id: "c1", name: "pause", at: 1 };
  await press("ipad-wz", "pause");
  assert.deepEqual(requests.at(-1), ["POST", "/api/v2/frames/clients/ipad-wz/commands", { name: "pause" }]);
  assert.equal(cards.get("ipad-wz").cmdNote.text, "Pause sent to the frame");
  assert.equal(refreshed, requests.length, "every outcome is followed by a fresh overview");
  for (const text of ["Paused", "Resumed", "Paused from the frame's next sync", "Resumes at the frame's next sync"]) assert.doesNotMatch(text, /sent to the frame/);
});

test("slideshow (PIXD-193): a paused e-paper frame has the iPad's Paused chip and a line in its status; an Inkplate's pause and resume wait for its sync and say so; a frame that runs has neither, and the iPad is as it was", async () => {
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
    // Paused: the chip, as the iPad's reads.
    const paused = { ...frame, paused: true };
    assert.ok(chipsHtml(paused, {}, now).endsWith(chip), frame.type);
    assert.equal(slideshowItem(paused), `<span class="fp-s fp-change">${icon("pause")}<b>Paused</b><span>no change on its own</span></span>`, frame.type);
  }
  assert.ok(chipsHtml(pad, {}, now).endsWith(chip), "the same chip as the iPad's");
  assert.match(chipsHtml({ ...pad, state: { playing: true } }, {}, now), /Playing/);
  assert.doesNotMatch(chipsHtml({ ...pad, paused: true }, {}, now).replace(chip, ""), /Paused/, "the iPad says it of itself: one chip, never two");
  // The status lines carry it where the frame's state is said.
  assert.match(openPaperStatusHtml({ ...paper, paused: true }, now), /<span class="fp-k">Next fetch<\/span>.*<b>Paused<\/b><span>no change on its own<\/span><\/span>$/, "it still fetches when the line says");
  assert.doesNotMatch(openPaperStatusHtml(paper, now), /Paused/);
  assert.match(statusHtml({ ...ink, paused: true }, {}), /<span class="fp-k">Next sync<\/span>.*<b>Paused<\/b><span>no change on its own<\/span><\/span>$/);
  assert.doesNotMatch(statusHtml(ink, {}), /Paused|Pause|Resume/);
  assert.doesNotMatch(statusHtml(pad, undefined), /fp-change/, "the iPad's line is as it was");
  // An Inkplate takes a pause and a resume at its next sync: until then the chip says from when, or until when, and
  // the line says what waits, in the words of a photo chosen to come.
  const pausing = { ...ink, paused: true, pauseTaken: false };
  const resuming = { ...ink, paused: false, pauseTaken: false };
  assert.ok(chipsHtml(pausing, {}, now).endsWith(`<span class="chip">${icon("pause")}Paused<span class="chip-d">from the next sync</span></span>`));
  assert.ok(chipsHtml(resuming, {}, now).endsWith(`<span class="chip">${icon("pause")}Paused<span class="chip-d">until the next sync</span></span>`), "it stands until it synced");
  assert.equal(slideshowItem(pausing), `<span class="fp-s fp-change wait">${icon("spinner")}<b>Pause</b><span>waiting for the sync</span></span>`);
  assert.equal(slideshowItem(resuming), `<span class="fp-s fp-change wait">${icon("spinner")}<b>Resume</b><span>waiting for the sync</span></span>`);
  assert.match(statusHtml(pausing, {}), /<b>Pause<\/b><span>waiting for the sync<\/span><\/span>$/);
  assert.match(statusHtml(resuming, { next: { handed: false } }), /<b>Chosen photo<\/b><span>waiting for the sync<\/span><\/span><span class="fp-s fp-change wait">.*<b>Resume<\/b><span>waiting for the sync<\/span><\/span>$/);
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
  // The Display Admin's pane header and the card's header paint the same chips.
  const admin = await readFile(resolve(webRoot, "js/pages/displays.js"), "utf8");
  assert.match(admin, /setHtml\(chips, frame \? chipsHtml\(frame, answer\?\.render\?\.frames\?\.\[name\], now\) : ""\);/);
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
  assert.equal(card.cmdNote.text, "The frame's look again");
});

test("look (PIXD-193): the settings say the look is for all photos and where one photo gets its own; under the picture \"Look for this photo\" is the chooser's field, set in place for the drawn photo, and saves with the chooser's request", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const looksModule = await import(new URL("../../web/frames/looks.js", import.meta.url).href);
  const { CLIENT_TYPES, defaultsOf } = await import("../../src/frames/schema.js");
  const schema = CLIENT_TYPES.openpaper.settings;
  const frame = { name: "paper", type: "openpaper", displayName: "Paper", capabilities: ["images", "battery"], schema, settings: defaultsOf(schema), photoLooks: /** @type {Record<string, string>} */ ({}), testCard: false, comparison: null };
  // Settings: the heading and its first line.
  const picture = looksModule.pictureHtml("fx1", frame, { rows: {} });
  assert.match(picture, /<span class="fs-label" id="fx1-look-l">Look for all photos<\/span>/);
  assert.match(picture, /<span class="fs-hint">The frame's look: every photo gets it, unless it has its own \(Look for this photo, under the picture or in Choose a photo\)\.<\/span>/);
  assert.match(picture, /<div class="lk-grid" role="radiogroup" aria-labelledby="fx1-look-l">/, "the group of looks is named by that heading");
  assert.equal(looksModule.LOOKS[0].desc, "Calibrated colours, Feedback");
  assert.ok(looksModule.LOOKS.every((/** @type {any} */ look) => look.desc.length <= 28), "a card's line stays a line");
  assert.doesNotMatch(looksModule.METHODS.map((/** @type {any} */ method) => method.desc).join(" "), /until now/, "no method is called the one until now");
  // The card's skeleton keeps a slot for the field in the Picture group, for OpenPaper only; the field itself is
  // painted into it (the skeleton has no dropdown).
  const cardHtml = runInNewContext(`${functionSource(source, "cardHtml")}\ncardHtml`, { esc, icon });
  const skeleton = cardHtml(frame, "fx1");
  assert.match(skeleton, /<div class="fp-row fp-cmds2" role="group" aria-label="More for the frame" hidden><\/div>\s*<div class="fp-look" hidden><\/div>\s*<p class="dv-note slot"/);
  assert.doesNotMatch(cardHtml({ name: "inkplate6", type: "inkplate", capabilities: ["images"] }, "fx2"), /fp-look/);
  assert.doesNotMatch(cardHtml({ name: "ipad-wz", type: "ipad", capabilities: ["commands"] }, "fx3"), /fp-look/);
  // The field is the chooser's: the same markup but for the class that says whose photo it is for.
  assert.equal(picker.lookFieldHtml(frame, "fp-look-s"), picker.lookFieldHtml(frame, "pp-look-s").replace("pp-look-s", "fp-look-s"));
  assert.ok(picker.pickerHtml(frame, "fx1").includes(picker.lookFieldHtml(frame, "pp-look-s")), "the chooser's foot has that very field");
  assert.match(picker.lookFieldHtml(frame, "fp-look-s"), /^<label class="pp-look"><span>Look for this photo<\/span><span class="select"><select class="fp-look-s" data-name="paper" disabled><option value="">As the frame<\/option><option value="natural">Natural<\/option>/);
  assert.equal(picker.lookFieldHtml({ name: "inkplate6", type: "inkplate" }, "fp-look-s"), "");

  // The painter: the field of the drawn photo.
  class Select {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.isSelect === true;
    }
  }
  /** @type {any} */
  let select;
  let written = 0;
  const slot = fakeEl({ querySelector: (/** @type {string} */ q) => (q === "select" && slot.innerHTML.includes("<select") ? select : null) });
  Object.defineProperty(slot, "innerHTML", { get() { return this.html ?? ""; }, set(value) {
    this.html = value;
    written += 1;
    select = fakeEl({ isSelect: true, value: "", disabled: true, options: [{ textContent: "As the frame" }],
      dataset: { name: "paper" }, classList: { contains: (/** @type {string} */ cls) => cls === "fp-look-s" } });
  } });
  const data = { render: { frames: { paper: /** @type {any} */ ({ showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }) } } };
  /** @type {any} */
  const card = { frame, looks: new Map(), removing: false, cmdNote: null, picker: null, imgShown: true };
  const cards = new Map([["paper", card]]);
  /** @type {Array<[string, string, unknown]>} */
  const requests = [];
  const state = { fail: "", updated: 0, refreshed: 0, pickerPaints: 0 };
  /** @type {string[]} */
  const said = [];
  const image = Object.assign(fakeEl(), {
    classList: { contains: (/** @type {string} */ name) => name === "dv-img" },
    closest: () => ({ getAttribute: () => "paper" }), src: "/A", currentSrc: "/A", complete: true,
  });
  image.setAttribute("src", "/A");
  const names = ["sendPhotoLook", "savePhotoLook", "setDrawnLook", "lookNoteOnCard", "lookField", "paintLook", "onInput", "paintDevice", "onPicture"];
  const api = runInNewContext(`${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
    data, cards, HTMLElement: Select, HTMLInputElement: class {}, HTMLSelectElement: Select,
    HTMLImageElement: class { static [Symbol.hasInstance](/** @type {unknown} */ target) { return target === image; } },
    root: { isConnected: true }, deviceEmptyHtml: () => "", pictureOf: () => ({ key: "B", src: "/B" }),
    lookOf: looksModule.lookOf, lookFieldHtml: picker.lookFieldHtml, drawnPhoto: rendersPart.drawnPhoto,
    setHtml, setAttr, reason,
    cq: (/** @type {any} */ _card, /** @type {string} */ selector) =>
      selector === ".fp-look" ? slot : selector === ".dv-img" ? image : fakeEl(),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    call: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
      requests.push([method, path, JSON.parse(JSON.stringify(body))]);
      if (state.fail) throw new Error(state.fail);
      return { guid: path.split("/").at(-2), look: body.look };
    },
    say: (/** @type {string} */ text, /** @type {string} */ tone) => void said.push(`${tone}: ${text}`),
    paintPicker: () => void (state.pickerPaints += 1),
    updateCard: (/** @type {any} */ of) => {
      state.updated += 1;
      api.paintLook(of);
    },
    refresh: async () => void (state.refreshed += 1),
  });
  api.paintLook(card);
  assert.equal(slot.hidden, false);
  assert.equal(slot.html, picker.lookFieldHtml(frame, "fp-look-s"));
  assert.deepEqual([select.getAttribute("data-guid"), select.value, select.disabled, select.options[0].textContent], ["AAAA-1", "", false, "As the frame: Natural"]);
  // Painted again: the field is the same element (it may be open, or hold the keyboard); only what it shows is set.
  api.paintLook(card);
  assert.equal(written, 1, "written once");
  card.frame = { ...frame, settings: { ...frame.settings, look: "vivid" }, photoLooks: { "AAAA-1": "bw" } };
  api.paintLook(card);
  assert.deepEqual([written, select.value, select.options[0].textContent], [1, "bw", "As the frame: Vivid"]);
  // The photo chosen to come is the one drawn: the field is that photo's.
  const opened = select;
  data.render.frames.paper.next = { guid: "AAAA-2", taken: "2026-08-03" };
  api.paintDevice(card, 0);
  api.paintLook(card);
  assert.deepEqual([image.src, image.hidden, card.imgShown], ["/B", true, false]);
  assert.equal(slot.hidden, true, "no field for B until B has loaded");
  api.onPicture({ target: image, type: "load" });
  assert.equal(slot.hidden, true, "a late load of A cannot enable B");
  image.currentSrc = image.src;
  api.onPicture({ target: image, type: "load" });
  assert.deepEqual([image.hidden, slot.hidden], [false, false]);
  assert.notEqual(select, opened, "an open field is never retargeted");
  assert.equal(opened.getAttribute("data-guid"), "AAAA-1");
  opened.dataset.guid = opened.getAttribute("data-guid");
  opened.value = "vivid";
  api.onInput({ target: opened });
  assert.equal(requests.length, 0, "ignore a delayed event from the detached field");
  assert.deepEqual([select.getAttribute("data-guid"), select.value], ["AAAA-2", ""]);
  // The fake DOM doesn't mirror data-* attributes into dataset.
  select.dataset.guid = select.getAttribute("data-guid");
  select.value = "natural";
  api.onInput({ target: select });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [["PATCH", "/api/v2/frames/clients/paper/photos/AAAA-2/look", { look: "natural" }]]);
  assert.equal(card.frame.photoLooks["AAAA-2"], "natural");
  requests.length = state.updated = state.refreshed = 0;
  data.render.frames.paper.next = null;
  // A test card or a comparison is no photo: no field. Nor before the frame was offered one.
  for (const [more, rendering] of /** @type {Array<[Record<string, unknown>, any]>} */ ([[{ testCard: true }, data.render.frames.paper], [{ testCard: true, comparison: { guid: "AAAA-1" } }, data.render.frames.paper], [{}, { showing: null, next: null }]])) {
    card.frame = { ...frame, ...more };
    data.render.frames.paper = rendering;
    api.paintLook(card);
    assert.equal(slot.hidden, true, JSON.stringify(more));
  }
  data.render.frames.paper = { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null };
  card.frame = frame;
  api.paintLook(card);
  assert.equal(slot.hidden, false);

  // A choice in it: the chooser's request, for the photo the field stood for; the answer shows at once.
  await api.setDrawnLook(card, "AAAA-1", "vivid");
  assert.deepEqual(requests, [["PATCH", "/api/v2/frames/clients/paper/photos/AAAA-1/look", { look: "vivid" }]]);
  assert.deepEqual([JSON.parse(JSON.stringify(card.frame.photoLooks)), card.cmdNote.text, card.cmdNote.tone, select.value, state.updated, state.refreshed, card.looks.size], [{ "AAAA-1": "vivid" }, "Own look saved", "ok", "vivid", 1, 1, 0]);
  // The caption's "Use the frame's look", and the field's first choice: null.
  await api.setDrawnLook(card, "AAAA-1", null);
  assert.deepEqual(requests.at(-1), ["PATCH", "/api/v2/frames/clients/paper/photos/AAAA-1/look", { look: null }]);
  assert.deepEqual([JSON.parse(JSON.stringify(card.frame.photoLooks)), card.cmdNote.text, select.value], [{}, "The frame's look again", ""]);
  // Not saved: said in the Picture group's line, and the field shows what pixdcon has.
  state.fail = "Unknown look";
  select.value = "grain";
  await api.setDrawnLook(card, "AAAA-1", "grain");
  assert.deepEqual([card.lookNote.text, card.lookNote.tone, JSON.parse(JSON.stringify(card.frame.photoLooks)), select.value], ["The look was not saved: Unknown look", "bad", {}, ""]);
  state.fail = "";
  // Nothing without a photo, and nothing while the frame is being removed.
  const sent = requests.length;
  await api.setDrawnLook(card, "", "vivid");
  await api.setDrawnLook({ ...card, removing: true }, "AAAA-1", "vivid");
  assert.equal(requests.length, sent);
  assert.equal(state.pickerPaints > 0, true, "an open chooser's field follows the same save");

  // The page's handlers send it there: the field's input, and the caption's button, each with the photo it carries.
  assert.match(functionSource(source, "onInput"), /setDrawnLook\(shown, target\.dataset\.guid \?\? "", target\.value \|\| null\)/);
  assert.match(functionSource(source, "onClick"), /else if \(act === "look-frame"\) await setDrawnLook\(card, button\.dataset\.guid \?\? "", null\);/);
  assert.match(functionSource(source, "paintPaper"), /paperCaptionHtml\([^;]+;\s*(?:\/\/[^\n]*\n\s*)*paintLook\(card\);/, "painted with the caption it belongs to");
  // The wording is one vocabulary in the three places: the settings, the picture, the chooser.
  const caption = rendersPart.paperCaptionHtml({ ...frame, photoLooks: { "AAAA-1": "vivid" } }, { showing: { guid: "AAAA-1", taken: "2026-08-14" } }, { looks: undefined, now: 0 });
  assert.match(caption, /own look · Vivid/);
  assert.match(caption, /data-act="look-frame" data-name="paper" data-guid="AAAA-1">Use the frame's look<\/button>/);
  assert.match(rendersPart.paperCaptionHtml(frame, { showing: { guid: "AAAA-1", taken: "2026-08-14" } }, { looks: undefined, now: 0 }), /as the frame · Natural · Feedback/);
  for (const text of [source, await readFile(resolve(webRoot, "frames/renders.js"), "utf8"), await readFile(resolve(webRoot, "frames/looks.js"), "utf8")]) assert.doesNotMatch(text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ""), /a look of its own/, "one word for it: its own look");
  // The stylesheet: the field's row in the panel, and out of sight in a closed card.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.p-frames \.fp-look \.select\{flex:1 1 0;width:auto;min-width:0\}/);
  assert.match(css, /\.fx-card\[data-open\] \.fp-pic > \*\{grid-column:1 \/ -1\}/, "a row of the Picture group, as wide as the group");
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
    /** @type {any} */
    const card = { frame: { name: "paper", type: "openpaper", capabilities: ["images"], settingsRev: 1 }, ask: "", removing: false, picking: false, tryNote: null, adminNote: null, el: fakeEl({ querySelectorAll: (/** @type {string} */ selector) => (selector === ".fp-try button, .fp-admin button" ? buttons : []) }) };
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
      paintPanel() {},
      ...deps,
    });
    return { action, card, focused, asked, requests, buttons, marked };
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
  const closeOpen = runInNewContext(`${["closeOpen", "closeAlbumAsk", "closeLink", "askOn"].map((name) => functionSource(source, name)).join("\n")}\ncloseOpen`, {
    data: {}, ui: { albumConfirm: false, linkOpen: false }, cards: new Map([["paper", closing]]), document: { activeElement: null },
    paintAdmin() {}, paintRemove() {}, render() {},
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
  // So no button without a word carries them any more, in the panel, on the picture's halves or in the chooser.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.doesNotMatch(source, /icon\("(?:prev|next)"/);
  assert.doesNotMatch(source, /icon: "(?:prev|next)"/);
  const commands = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0] ?? "";
  const wordless = [...commands.matchAll(/^ {2}\w+: \{ icon: "(\w+)", label: "[^"]+", sent: "[^"]+" \},$/gm)].map(([, glyph]) => glyph);
  assert.deepEqual(wordless, ["left", "right"], "Previous and Next: a chevron each; every other command has its word");
  assert.deepEqual([...functionSource(source, "paintCommands").matchAll(/step\("-?1", "(\w+)", /g)].map(([, glyph]) => glyph), ["left", "right"]);
  assert.deepEqual([...functionSource(source, "cardHtml").matchAll(/data-side="\w+"[^>]*>\$\{icon\("(\w+)", ""\)\}/g)].map(([, glyph]) => glyph), ["left", "right"]);
  const chooser = picker.pickerHtml({ name: "paper" }, "fx1");
  assert.deepEqual([...chooser.matchAll(/<button class="btn pp-(?:x|page)"[^>]*><svg class="i " aria-hidden="true"><use href="#i-(\w+)"\/><\/svg><\/button>/g)].map(([, glyph]) => glyph), ["x", "left", "right"]);
  // The geometry: the app's 32 px button as a square, the glyph's 16 px box centred in it; no circles left.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(await readFile(resolve(webRoot, "app.css"), "utf8"), /\.btn\{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;/);
  assert.match(css, /\.fb-sq\{flex:none;width:32px;padding:0\}/);
  assert.match(css, /\.fb-i\{flex:none;display:grid;place-items:center;width:16px;height:16px\}/);
  assert.match(css, /\.pp-x,\.pp-page\{flex:none;width:32px;padding:0\}/);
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
  assert.equal(written.length, 8, "three steps, a sent photo, two cards, the smart fill, the settings");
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
    assert.deepEqual(
      [...html.matchAll(/<p class="((?:dv|fp)-note[^"]*)" role="status" aria-live="polite">([^<]*)<\/p>/g)].map(([, cls, inside]) => [cls, inside]),
      [["dv-note slot", ""], ["fp-note fp-try-note slot", ""], ["fp-note fp-admin-note slot", ""]],
      frame.type,
    );
    // The picture's note is a child of its group, after the group's name and its buttons (the order it is read in).
    const group = html.slice(html.indexOf('class="fp-g fp-pic"'), html.indexOf('class="fp-g fp-try"'));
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
  assert.match(functionSource(source, "sendCommand"), /card\.cmdNote = \{ text: own \? slideshowNote\(command, answer\) : `\$\{sent\} sent to the frame`, tone: "ok", until: Date\.now\(\) \+ 4000 \};/);
  for (const note of [parts.slideshowNote("pause", { paused: true, pauseTaken: true }), parts.slideshowNote("resume", { paused: false, pauseTaken: true }), parts.slideshowNote("pause", { paused: true, pauseTaken: false }), parts.slideshowNote("resume", { paused: false, pauseTaken: false })])
    assert.ok(note.length <= "Previous sent to the frame".length + 8 && !/[.]$/.test(note), note);
  assert.doesNotMatch(source, /It reaches the frame within seconds/);
  // The painter marks what went wrong on the slot itself (`bad`), which is what the stylesheet places it by.
  assert.match(functionSource(source, "paintNote"), /note\?\.tone === "bad" \? " bad" : ""/);
});

// --- PIXD-186, gate r1 (Codex): one photo, the chooser's guard, the card's questions, one removal -------------------

test("photo chooser (gate r1, 1): with one photo in the album Choose a photo is on the card; its click opens the chooser, which chooses that photo, the way back from a test card", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const commandsSource = source.match(/const COMMANDS = [\s\S]*?\n\}\);\n/)?.[0];
  assert.ok(commandsSource);
  const album = syntheticPhotos(1);
  const guid = album[0].guid;
  for (const type of ["openpaper", "inkplate"]) {
    // A test card is up (OpenPaper) or the frame shows its photo (Inkplate): one photo, and the row has its button.
    const frame = { name: "paper", type, displayName: "Paper", capabilities: ["images"], settings: {}, state: {}, testCard: type === "openpaper" };
    const data = { album: { set: true, photos: 1 }, hidden: [], render: { frames: { paper: { showing: { guid }, next: null } } } };
    const paintCommands = runInNewContext(`${commandsSource}\n${functionSource(source, "paintNote")}\n${functionSource(source, "cardNote")}\n${functionSource(source, "paintCommands")}\npaintCommands`, {
      data, esc, icon, setAttr, setClass, setHtml,
      cq: (/** @type {any} */ card, /** @type {string} */ selector) => card.slot(selector),
      keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    });
    const panel = panelCard(frame);
    paintCommands(panel);
    const row = panel.slot(".dv-cmds").innerHTML;
    assert.equal(rendered(row, "pick"), null, `${type}: nothing to step through`);
    const choose = rendered(row, "choose");
    assert.ok(choose, `${type}: Choose a photo`);
    // The button as written, clicked through the page's handler: the chooser opens on the frame's own list.
    const rig = await chooserRig({ frame, data, answer: (method, _path, /** @type {any} */ body) => (method === "GET" ? { photos: album } : { next: { guid: body.photo, previewKey: "k" } }) });
    await rig.click(choose);
    const dialog = rig.seen.dialogs[0];
    assert.equal(dialog.open, true, type);
    assert.deepEqual(rig.requests, [["GET", "/api/v2/frames/clients/paper/photos", undefined]]);
    assert.equal(rig.card.picker.state, "ready");
    assert.equal(dialog.tiles().length, 1);
    // While a test card is up no photo is "Now": the one photo can be chosen to come back to it (a double click).
    assert.equal(dialog.tiles()[0].getAttribute("data-mark"), type === "openpaper" ? null : "now");
    await rig.click(dialog.tiles()[0], 2);
    assert.deepEqual(rig.requests.at(-1), ["POST", "/api/v2/frames/clients/paper/next", { photo: guid }]);
    assert.equal(rig.card.picker, null);
    assert.equal(rig.data.render.frames.paper.next.guid, guid);
  }
});

test("photo chooser (gate r1, 2): the guard of a choice is the frame's: closed and opened anew while it runs, the chooser waits for it and sends none of its own; Previous and Next wait too; a late answer never overwrites a newer choice", async () => {
  const album = syntheticPhotos(20);
  /** @type {Array<{done: (value: unknown) => void, fail: (error: Error) => void}>} */
  const pending = [];
  const rig = await chooserRig({ answer: (method) => (method === "GET" ? { photos: album } : new Promise((done, fail) => pending.push({ done, fail }))) });
  const { card, click, press } = rig;
  const posts = () => rig.requests.filter(([method]) => method === "POST");
  await click(rig.chooseButton);
  const first = rig.seen.dialogs[0];
  const guids = card.picker.photos.map((/** @type {any} */ photo) => photo.guid);
  // Choose A; its answer is slow. Escape closes the chooser while it runs.
  await click(first.tiles()[2]);
  const a = click(first.slot(".pp-go"));
  assert.equal(posts().length, 1);
  assert.equal(card.picking, true);
  assert.equal(card.choosing, guids[2]);
  assert.equal(press("Escape", first.tiles()[2]).prevented, 1);
  assert.equal(card.picker, null);
  assert.equal(first.removed, true);
  // Opened anew: A is its pick, its Choose is marked and says what runs; no click, double click or key sends B.
  await click(rig.chooseButton);
  const second = rig.seen.dialogs[1];
  assert.equal(card.picker.selected, guids[2]);
  assert.equal(card.picker.active, 2);
  assert.equal(second.tiles()[2].getAttribute("aria-checked"), "true");
  assert.equal(second.slot(".pp-go").getAttribute("aria-disabled"), "true");
  assert.match(second.slot(".pp-go").innerHTML, /<use href="#i-spinner"\/><\/svg>Choosing…$/);
  await click(second.tiles()[5]);
  await click(second.tiles()[5], 2);
  assert.equal(card.picker.selected, guids[2], "no pick while the choice runs");
  press("Enter", second.tiles()[5]);
  await click(second.slot(".pp-go"));
  await rig.api.choosePhoto(card);
  // Previous and Next on the card (the same request) wait as well.
  for (const step of ["-1", "1"]) {
    const button = fakeEl({ dataset: { act: "pick", name: "paper", step } });
    button.closest = () => button;
    await click(button);
  }
  assert.equal(posts().length, 1, "one request about the picture at a time");
  // A answers: the frame's next is A; the chooser opened anew stays open, marks A as up next and takes a choice again.
  pending[0].done({ next: { guid: guids[2], previewKey: "k" } });
  await a;
  assert.equal(rig.data.render.frames.paper.next.guid, guids[2]);
  assert.equal(card.picker?.dialog, second);
  assert.equal(second.open, true);
  assert.equal(card.picking, false);
  assert.equal(card.choosing, "");
  assert.equal(second.tiles()[2].getAttribute("data-mark"), "next");
  assert.equal(second.slot(".pp-go").getAttribute("aria-disabled"), null);
  assert.equal(second.slot(".pp-go").innerHTML, "Choose photo");
  // B now: its own request, after A's; its answer is the last word, and the chooser closes.
  await click(second.tiles()[5]);
  const b = click(second.slot(".pp-go"));
  assert.deepEqual(posts().map(([, , body]) => body), [{ photo: guids[2] }, { photo: guids[5] }]);
  pending[1].done({ next: { guid: guids[5], previewKey: "k" } });
  await b;
  assert.equal(rig.data.render.frames.paper.next.guid, guids[5]);
  assert.equal(card.picker, null);

  // A choice that fails while its chooser is closed: said on the card, as Previous and Next say theirs.
  await click(rig.chooseButton);
  await click(rig.seen.dialogs[2].tiles()[1]);
  const c = click(rig.seen.dialogs[2].slot(".pp-go"));
  press("Escape", rig.seen.dialogs[2].tiles()[1]);
  card.cmdNote = null;
  pending[2].fail(new Error("Not now"));
  await c;
  assert.equal(card.cmdNote?.text, "Not chosen: Not now");
  assert.equal(card.cmdNote?.tone, "bad");
  assert.equal(card.picking, false);
  // … and while a chooser opened anew is open: said in it (it shows the same pick), which takes a choice again.
  await click(rig.chooseButton);
  await click(rig.seen.dialogs[3].tiles()[4]);
  const d = click(rig.seen.dialogs[3].slot(".pp-go"));
  press("Escape", rig.seen.dialogs[3].tiles()[4]);
  await click(rig.chooseButton);
  const fifth = rig.seen.dialogs[4];
  card.cmdNote = null;
  pending[3].fail(new Error("Not now"));
  await d;
  assert.equal(card.cmdNote, null);
  assert.equal(card.picker?.dialog, fifth);
  assert.equal(fifth.slot(".pp-pick").innerHTML, `<svg class="i sm" aria-hidden="true"><use href="#i-alert"/></svg><span>Not chosen: Not now</span>`);
  assert.equal(fifth.slot(".pp-go").getAttribute("aria-disabled"), null);
  assert.equal(posts().length, 4);
});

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
