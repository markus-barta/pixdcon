/**
 * The photo frames of the Devices page (web/frames/frames.js, PIXD-136; a
 * page of their own at first, /frames.html, which now sends on to Devices):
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
import { CHANGE_TIMEOUT_MS, GET_TIMEOUT_MS, SYNC_TIMEOUT_MS, call, reason, syncNote, timedOut } from "../../web/frames/api.js";
import { tabletStyle } from "../../web/frames/crop-preview.js";
import { tileDate } from "../../web/frames/dates.js";

// Browser helpers use DOM types; load them without pulling those into Node's typecheck.
/** @type {any} */
const { setAttr, setHtml } = await import(new URL("../../web/js/dom.js", import.meta.url).href);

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

test("frames page: OpenPaper mode, idle/fetch countdowns, sleeping hint and delivery state; no switch for other types", async () => {
  const { openPaperModeHtml, openPaperCountdown } = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
  const now = Date.parse("2026-12-18T12:00:00Z");
  const frame = {
    type: "openpaper", lastSeenAt: now - 60_000,
    testMode: { startedAt: now, until: now + 15 * 60_000 },
    nextFetchAt: now + 3 * 60 * 60_000,
    pictureActions: [{ kind: "Next photo", status: "pending" }, { kind: "Settings: dither", status: "delivered" }],
  };
  const html = openPaperModeHtml(frame, now);
  assert.match(html, /Test mode/);
  assert.match(html, /idle end in.*15:00/);
  assert.match(html, /Expected next fetch.*180:00/);
  assert.match(html, /The frame sleeps until \d\d:\d\d — press reset once to take test mode now\./);
  assert.match(html, /Next photo · change waiting for the frame/);
  assert.match(html, /Settings: dither · delivered/);
  assert.match(html, /N \(to be measured\).*X \(to be measured\)/);
  assert.equal(openPaperCountdown(frame.testMode.until, now + 60_000), "14:00");
  assert.equal(openPaperCountdown(now, now + 1), "0:00");
  for (const nextFetchAt of [null, undefined]) {
    const unknown = openPaperModeHtml({ ...frame, nextFetchAt }, now);
    assert.match(unknown, /Expected next fetch unknown/);
    assert.match(unknown, /The frame sleeps — press reset once to take test mode now\./);
    assert.doesNotMatch(unknown, /sleeps until/);
  }
  assert.match(openPaperModeHtml({ ...frame, lastSeenAt: now }, now), /press reset/);
  assert.doesNotMatch(openPaperModeHtml({ ...frame, nextFetchAt: now + 60_000 }, now), /press reset/);
  assert.doesNotMatch(openPaperModeHtml({ ...frame, lastSeenAt: now + 1000 }, now), /press reset/);
  assert.doesNotMatch(openPaperModeHtml({ ...frame, lastSeenAt: now + 1000, nextFetchAt: null }, now), /press reset/);
  assert.doesNotMatch(openPaperModeHtml({ ...frame, lastSeenAt: now + 1000, nextFetchAt: now + 60_000 }, now), /press reset/);
  assert.match(openPaperModeHtml({ ...frame, testMode: null }, now), /Normal operation/);
  assert.match(openPaperModeHtml(frame, frame.testMode.until), /Normal operation/);
  for (const type of ["ipad", "inkplate"]) assert.equal(openPaperModeHtml({ ...frame, type }, now), "");
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.match(source, /frame\.type === "openpaper" \? `.*data-act="op-mode"/);
  assert.match(source, /call\("POST", `\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(name\)\}\/test-mode`/);
  assert.match(source, /button\.textContent = active \? "Normal operation" : "Test mode"/);
  assert.match(source, /querySelectorAll\("\[data-op-countdown\]"\)/);
});

test("frames page: every call(method, path) of the page is a declared frames route with that method", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const calls = [...source.matchAll(/call\("([A-Z]+)",\s*(?:`([^`]+)`|"([^"]+)")/g)].map(([, method, template, plain]) => ({
    method,
    // ${…} parts are names: any one segment
    path: (template ?? plain).replace(/\$\{[^}]+\}/g, "x"),
  }));
  assert.ok(calls.length >= 8, `found ${calls.length} calls`);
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

test("frames page: the Devices page loads the frames module and leaves it a slot; frames.html sends on to Devices; the fonts are served", async (t) => {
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
  // … and no stylesheet rule reorders the Devices page.
  const css = await readFile(resolve(webRoot, "app.css"), "utf8");
  assert.doesNotMatch(css, /\border\s*:/, "app.css uses no flex order");
  assert.doesNotMatch(await readFile(resolve(webRoot, "frames/frames.css"), "utf8"), /\border\s*:/, "nor does frames.css");
  // The old address still answers, and only sends on.
  const old = await fetch(`http://127.0.0.1:${port}/frames.html`);
  assert.equal(old.status, 200);
  const html = await old.text();
  assert.match(html, /http-equiv="refresh" content="0; url=\/#\/devices"/);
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
  // The queue's PATCH is the frame's route; it is the page's only PATCH.
  assert.match(source, /patch: async \(body\) => \{\n\s+const answer = await call\("PATCH", `\/api\/v2\/frames\/clients\/\$\{encodeURIComponent\(card\.frame\.name\)\}`, body\);/);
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
  assert.equal([...source.matchAll(/call\("PATCH"/g)].length, 1, "one place sends a frame's settings");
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
      openPaperModeHtml: blank,
      paintCommands: noop, paintRemove: noop, paintStatus: noop,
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
