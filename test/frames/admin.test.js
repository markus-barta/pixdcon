/**
 * The Display Admin (PIXD-138): its model (every display as one kind of
 * thing, grouped by room, fit marks), the frames' Room row and groups that
 * its tabs show, and how the page is wired (which requests and slots it
 * uses, which slot it leaves the frames part). The page runs in a browser;
 * what needs no DOM is run here, the wiring is read from the source.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

/** @type {any} */
const model = await import(new URL("../../web/js/view/displays-model.js", import.meta.url).href);
/** @type {any} */
const { formHtml, labelOf, ROOM_KEY } = await import(new URL("../../web/frames/settings.js", import.meta.url).href);

/** @type {any} */
const { tabletStyle } = await import(new URL("../../web/frames/crop-preview.js", import.meta.url).href);

/** @type {any} */
const { TABS, tabsHtml } = await import(new URL("../../web/js/components/display-tabs.js", import.meta.url).href);
/** @type {any} */
const battery = await import(new URL("../../web/frames/battery.js", import.meta.url).href);
/** @type {any} */
const openpaperPart = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);

const page = await readFile(new URL("../../web/js/pages/displays.js", import.meta.url), "utf8");
/** The pane of a pixel display, mounted by the page for the selected one (PIXD-205). */
const pane = await readFile(new URL("../../web/js/pages/device.js", import.meta.url), "utf8");
const router = await readFile(new URL("../../web/js/router.js", import.meta.url), "utf8");
const frames = await readFile(new URL("../../web/frames/frames.js", import.meta.url), "utf8");

const pixoo = { name: "pixoo-159", type: "pixoo", displayName: "Pixoo Wohnzimmer (U)", room: "Wohnzimmer", size: { width: 64, height: 64 }, desired: { scene: { scene: "home3" } } };
const ulanzi = { name: "ulanzi-56", type: "ulanzi", displayName: "Ulanzi Badezimmer", room: " Badezimmer ", desired: { scene: { scene: "clock_with_homestats2" } } };
const ipad = { name: "ipad-mini", displayName: "", room: "", capabilities: ["commands"], state: { battery: { pct: 61.6, charging: true } } };
const ink = { name: "inkplate6", displayName: "inkplate6", room: "Ärztezimmer", capabilities: ["images"], state: { battery: { pct: 99 } } };
const name = (/** @type {any} */ key) => `scene:${key}`;

/** @param {string} source @param {string} signature its first line, from "function" on @returns {string} a top-level function of a module */
function functionOf(source, signature) {
  const start = source.indexOf(`\n${signature}`) + 1;
  assert.ok(start > 0, signature);
  return source.slice(start, source.indexOf("\n}\n", start) + 2);
}

test("admin model: a pixel display and a frame are one kind of entry, with hardware, room, content and battery", () => {
  assert.deepEqual(model.pixelEntry(pixoo, name), { kind: "pixel", id: "pixoo-159", name: "pixoo-159", title: "Pixoo Wohnzimmer (U)", room: "Wohnzimmer", badge: "Pixoo64", hardware: "Divoom Pixoo64 · 64×64 RGB LED", content: "scene:home3", look: "pixoo", battery: null, charging: false });
  const u = model.pixelEntry(ulanzi, name);
  assert.deepEqual([u.room, u.badge, u.hardware, u.look], ["Badezimmer", "TC001", "Ulanzi TC001 · 32×8 RGB LED", "ulanzi"]);
  const i = model.frameEntry(ipad);
  assert.deepEqual([i.id, i.title, i.badge, i.look, i.battery, i.charging, i.content, i.room], ["~ipad-mini", "ipad-mini", "iPad", "pad", 62, true, "Photos", ""]);
  // A pixel display and a frame may share a name (two lists): their ids differ (Codex round 1 on #76).
  assert.notEqual(model.frameEntry({ name: "pixoo-159", capabilities: [] }).id, model.pixelEntry(pixoo, name).id);
  const p = model.frameEntry(ink);
  assert.deepEqual([p.badge, p.look, p.battery, p.charging], ["Inkplate", "paper", 99, false]);
  assert.equal(model.frameEntry({ name: "x", capabilities: [] }).battery, null, "no battery reported: none shown");
});

test("admin model: the sidebar groups by room, rooms by name as German reads them, displays by title, the ones without a room last", () => {
  const entries = [model.frameEntry(ipad), model.pixelEntry(pixoo, name), model.pixelEntry(ulanzi, name), model.frameEntry(ink), { ...model.pixelEntry({ ...pixoo, name: "pixoo-189", displayName: "Pixoo Wohnzimmer (O)" }, name) }];
  const groups = model.byRoom(entries);
  assert.deepEqual(groups.map((/** @type {any} */ g) => g.room), ["Ärztezimmer", "Badezimmer", "Wohnzimmer", ""]);
  assert.deepEqual(groups[2].entries.map((/** @type {any} */ e) => e.id), ["pixoo-189", "pixoo-159"], "(O) before (U)");
  assert.equal(model.NO_ROOM, "No room");
});

test("admin model: fit is marked, never blocked: made for this size, any size, made for another size, the display's own", () => {
  assert.deepEqual(model.fitOf({ key: "home3", deviceType: "pixoo" }, "home3", pixoo), { level: 3, text: "Made for 64×64" });
  assert.deepEqual(model.fitOf({ key: "clock", deviceType: "ulanzi" }, "clock", pixoo), { level: 1, text: "Made for 32×8; hard to read at 64×64" });
  assert.deepEqual(model.fitOf({ key: "any" }, "any", ulanzi), { level: 2, text: "Draws at any size" });
  assert.deepEqual(model.fitOf(null, "builtin:clock", pixoo), { level: 3, text: "The display's own" });
  assert.deepEqual(model.fitOf(null, "gone", ulanzi), { level: 1, text: "Not in config.json" });
  assert.deepEqual(model.fitOf(null, "", ulanzi), { level: 0, text: "" });
});

test("admin model: Content lists every scene, made for this display first, the other size last, then the built-in modes and Nothing (marked, never blocked)", () => {
  const state = { scenes: [{ key: "clock", deviceType: "ulanzi" }, { key: "home3", deviceType: "pixoo", pretty_name: "Home 3" }, { key: "any" }], builtins: { pixoo: [{ key: "builtin:clock", label: "Clock" }] } };
  const choices = model.showChoices(state, { type: "pixoo", desired: { scene: { scene: "gone" } } });
  assert.deepEqual(choices.items.map((/** @type {any} */ i) => `${i.kind}:${i.value}`), ["scene:home3", "scene:any", "scene:clock", "builtin:builtin:clock", "scene:gone", "none:"]);
  assert.equal(choices.items[0].label, "Home 3");
  assert.equal(choices.items[4].label, "gone (not in config.json)");
  assert.equal(choices.items[5].label, "Nothing");
  assert.equal(choices.value, "gone");
});

test("admin model: tabs and addresses: Content by default, a display's tab in its address, the same tabs for a pixel display and a frame, and Settings for a pixel display alone", () => {
  assert.deepEqual(["settings", "advanced", "shows", undefined, "oops"].map(model.tabOf), ["settings", "advanced", "shows", "shows", "shows"]);
  assert.deepEqual([model.tabOf("scene", "pixoo-159"), model.tabOf("scene", "~ipad-mini")], ["scene", "shows"], "a frame has no Settings");
  assert.deepEqual([model.displayHash("pixoo-159", "scene"), model.displayHash("~ipad-mini", "scene")], ["#/displays/pixoo-159/scene", "#/displays/~ipad-mini"]);
  assert.equal(model.displayHash("ipad-mini"), "#/displays/ipad-mini");
  assert.equal(model.displayHash("pixoo 1", "advanced"), "#/displays/pixoo%201/advanced");
  assert.equal(model.displayHash("pixoo-159", "shows"), "#/displays/pixoo-159");
  assert.equal(model.displayHash("~ipad-mini", "settings"), "#/displays/~ipad-mini/settings", "a frame's id stays readable");
  // The labels are new (PIXD-205); the addresses keep their first names, so a saved link still opens its tab.
  assert.deepEqual(TABS, [["shows", "Content"], ["scene", "Settings"], ["settings", "Display"], ["advanced", "Advanced"]]);
  const tabs = [...tabsHtml("settings", "~ipad-mini").matchAll(/<a class="adm-tab" role="tab" href="([^"]+)" aria-selected="(true|false)" data-tab="(\w+)"( tabindex="-1")?>(\w+)<\/a>/g)].map((m) => m.slice(1));
  assert.deepEqual(tabs, [
    ["#/displays/~ipad-mini", "false", "shows", ' tabindex="-1"', "Content"],
    ["#/displays/~ipad-mini/settings", "true", "settings", undefined, "Display"],
    ["#/displays/~ipad-mini/advanced", "false", "advanced", ' tabindex="-1"', "Advanced"],
  ]);
  assert.deepEqual([...tabsHtml("scene", "d1").matchAll(/aria-selected="(\w+)" data-tab="(\w+)"/g)].map((m) => m.slice(1)), [["false", "shows"], ["true", "scene"], ["false", "settings"], ["false", "advanced"]]);
  assert.match(page, /setHtml\(tabs, tabsHtml\(route\.tab, `~\$\{name\}`\)\);/, "a frame's pane");
  assert.match(pane, /setHtml\(q\("\.adm-tabw"\), tabsHtml\(tab, view\.name\)\);/, "a pixel display's pane");
  // A panel for each tab, all in the page, and only the open one shown.
  assert.deepEqual([...pane.matchAll(/role="tabpanel" aria-label="(\w+)" data-panel="(\w+)"/g)].map(([, label, key]) => [key, label]), TABS);
  assert.match(pane, /\.hidden = panel\.getAttribute\("data-panel"\) !== tab;/);
});

test("admin: a frame's form has a Room row beside its name, and every group says which it is (the tabs show groups)", () => {
  const html = formHtml({ name: "ipad-mini", displayName: "", room: "Wohnzimmer", schema: { interval: { kind: "enum", values: [60, 120] }, night: { kind: "window", nullable: true }, fit: { kind: "enum", values: ["fit", "fill"] } }, settings: { interval: 60, night: null, fit: "fill" } }, "t");
  assert.equal(ROOM_KEY, "@room");
  assert.equal(labelOf(ROOM_KEY), "Room", "a failure of the room's change names the row (Codex round 2 on #76)");
  assert.match(html, /data-key="@room" data-kind="text"[\s\S]*?Room[\s\S]*?id="t-room"[^>]*maxlength="40"[^>]*value="Wohnzimmer"/);
  const groups = [...html.matchAll(/<fieldset class="fs-g" data-group="([a-z]+)"><legend>([^<]+)</g)].map(([, g, l]) => `${g}:${l}`);
  assert.deepEqual(groups, ["show:Slideshow", "night:Night", "picture:Picture", "frame:Frame"]);
});

test("admin page: a pixel display's controls act through the operation slots of the display's life, each with its own request; adding one is the page's", async () => {
  // The pane's controls, run with a stand-in for ops.js and api.js: what each sends, and the slot it runs in.
  const start = pane.indexOf("\nconst SLOTS = {");
  const end = pane.indexOf("/** @param {any} view @param {typeof FIELDS[number]} field @returns {any} what config.json says of a field */", start);
  assert.ok(start > 0 && end > start);
  /** @type {any[]} */
  const sent = [];
  /** @type {any[]} */
  const answers = [];
  const view = { name: "pixoo 1", type: "pixoo", epoch: "e7", incarnation: 3, screenTimes: { from: "06:30", to: "18:00" } };
  const state = { devices: new Map([[view.name, view]]) };
  const controls = runInNewContext(`let name = "pixoo 1";\n${pane.slice(start, end)}\n({ chooseScene, setMode, setBrightness, returnToChoice, adopt, patch, show: (other) => (name = other) })`, {
    getState: () => state,
    render() {},
    sceneName: () => "Home",
    op: () => ({ busy: false, failure: null }),
    deviceSlot: (/** @type {string} */ control, /** @type {any} */ v) => `${control}:${v.name}@${v.epoch}/${v.incarnation}`,
    start: (/** @type {string} */ key, /** @type {(current: () => boolean) => Promise<any>} */ run) => {
      sent.push([key]);
      void run(() => true);
    },
    request: (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ options) => {
      sent.at(-1).push(method, path, options.resource, options.key, options.body && JSON.parse(JSON.stringify(options.body)));
      return Promise.resolve("answer");
    },
    applyAnswer: (/** @type {any} */ answer) => void answers.push(answer),
  });
  const at = "/api/v2/devices/pixoo%201";
  for (const [what, act, slot, method, path, body] of /** @type {Array<[string, () => void, string, string, string, any]>} */ ([
    ["scene", () => controls.chooseScene("home3"), "scene", "PUT", `${at}/scene`, { scene: "home3" }],
    ["nothing", () => controls.chooseScene(null), "scene", "PUT", `${at}/scene`, { scene: null }],
    ["mode", () => controls.setMode("pause"), "mode", "PUT", `${at}/mode`, { mode: "pause" }],
    ["brightness, fixed", () => controls.setBrightness(40), "brightness", "PUT", `${at}/brightness`, { override: 40 }],
    ["brightness, back to the scene", () => controls.setBrightness(null), "brightness", "PUT", `${at}/brightness`, { override: null }],
    ["return to your choice (PIXD-141)", () => controls.returnToChoice(), "restore", "DELETE", `${at}/scene-overlay`, undefined],
    ["add to config.json, in the slot System shares", () => controls.adopt(), "adopt", "POST", `${at}/adopt`, {}],
    ["name", () => controls.patch("displayName", "Pixoo"), "displayName", "PATCH", at, { displayName: "Pixoo" }],
    ["room", () => controls.patch("room", "Bad"), "room", "PATCH", at, { room: "Bad" }],
    ["note", () => controls.patch("comment", "x"), "comment", "PATCH", at, { comment: "x" }],
    ["pixel grid", () => controls.patch("showGrid", true), "showGrid", "PATCH", at, { preview: { showGrid: true } }],
    ["refresh", () => controls.patch("pollMs", 3000), "pollMs", "PATCH", at, { preview: { pollMs: 3000 } }],
    ["screen times off (PIXD-221)", () => controls.patch("screenTimes", false), "screenTimes", "PATCH", at, { screenTimes: null, replaces: { from: "06:30", to: "18:00" } }],
    ["screen times, as a change of the saved ones", () => controls.patch("screenHours", "07:00 19:00"), "screenHours", "PATCH", at, { screenTimes: { from: "07:00", to: "19:00" }, replaces: { from: "06:30", to: "18:00" } }],
  ])) {
    sent.length = 0;
    act();
    // A change of the screen times waits for the one before it.
    if (what.startsWith("screen times")) await new Promise((resolve) => setImmediate(resolve));
    const key = `${slot}:pixoo 1@e7/3`;
    assert.deepEqual(sent, [[key, method, path, "device:pixoo 1", key, body]], what);
  }
  // A display that is not listed has no slot: nothing is sent.
  sent.length = 0;
  controls.show("gone");
  controls.setMode("play");
  assert.deepEqual(sent, []);
  assert.equal((pane.match(/\bstart\(/g) ?? []).length, 1, "every control is the one start() of ops.js: ignored while its slot is busy");
  assert.match(pane, /start\(key, async \(current\) => applyAnswer\(await send\(key, \(\) => current\(\)\)\), \{/, "every answer goes through the store's fence");
  assert.equal((pane.match(/\brequest\(/g) ?? []).length, (pane.match(/\(key(?:, saved)?\) =>\s*request\(/g) ?? []).length, "no request outside a control's operation");
  // Add a display (PIXD-145), in the slot System's Add shares, is the page's only action.
  assert.match(page, /"add-device",[\s\S]*?applyAnswer\(\s*await request\("POST", "\/api\/v2\/devices"/);
  for (const call of [/\bstart\(/g, /applyAnswer\(/g, /\brequest\(/g]) assert.equal((page.match(call) ?? []).length, 1, String(call));
});

test("admin page: it listens on its own root and to the store only; it leaves the frames part its slot and asks nothing about frames; so does its pane, and both take their listeners with them", () => {
  // PIXD-151: the router mounts the next page into the same root, and the page the next display into the same host.
  for (const [what, source, kinds] of /** @type {const} */ ([["the page", page, ["input", "keydown", "submit"]], ["the pane", pane, ["click", "input", "change", "focusout", "keydown", "keyup"]]])) {
    const added = [...source.matchAll(/\broot\.addEventListener\("([a-z]+)", (on[A-Z][a-z]+)\)/g)].map(([, kind, handler]) => `${kind} ${handler}`);
    assert.deepEqual(added.map((each) => each.split(" ")[0]), kinds, what);
    const unmount = source.slice(source.indexOf("\n  unmount() {"));
    const removed = [...unmount.matchAll(/\broot\??\.removeEventListener\("([a-z]+)", (on[A-Z][a-z]+)\)/g)].map(([, kind, handler]) => `${kind} ${handler}`);
    assert.deepEqual(removed, added, `${what}: every listener leaves on unmount`);
    assert.equal((source.match(/\bsubscribe\(/g) ?? []).length, 1, what);
    assert.match(unmount, /unsubscribe\?\.\(\);\s*unsubscribe = null;/, what);
    assert.doesNotMatch(source, /\/api\/v2\/frames"|call\(/, `${what}: the frames' answer comes from frames/shared.js`);
  }
  assert.match(page, /class="adm-fslot" data-wall-frames data-admin-frames/);
  assert.match(frames, /setFrames\(answer\)/);
  assert.match(frames, /card\.open \|\| card\.el\.closest\("\[data-admin-frames\]"\)/);
});

test("admin page (PIXD-205): the pane of a pixel display is mounted once for each display, updated for another tab or its help, and gone for a frame, for nothing and with the page", () => {
  assert.match(page, /import \{ page as pixelPane \} from "\.\/device\.js";/);
  /** @type {string[]} */
  const calls = [];
  /** What the pane does to the page while it is mounted or left: its options publish to the store, and the page paints. */
  let during = () => {};
  const say = (/** @type {string} */ what) => (/** @type {any[]} */ ...args) => {
    const params = args.at(-1);
    calls.push(params ? `${what} ${params.name} ${params.tab}${params.recovery ? " recovery" : ""}` : what);
    during();
  };
  const host = {};
  const { showPixel, go } = runInNewContext(`let pane = null; let leaving = false; let route = { name: "", tab: "shows", recovery: false };\n${functionOf(page, "function showPixel(name) {")}\n({ showPixel, go: (tab, recovery = false) => (route = { name: "", tab, recovery }) })`, {
    root: { querySelector: (/** @type {string} */ selector) => (assert.equal(selector, ".adm-pixel"), host) },
    pixelPane: { mount: (/** @type {any} */ into, /** @type {any} */ params) => (assert.equal(into, host), say("mount")(params)), update: say("update"), unmount: say("unmount") },
  });
  const after = (/** @type {() => void} */ act) => (calls.splice(0), act(), [...calls]);
  assert.deepEqual(after(() => showPixel("")), [], "nothing chosen");
  assert.deepEqual(after(() => showPixel("a")), ["mount a shows"]);
  assert.deepEqual(after(() => (showPixel("a"), showPixel("a"))), [], "every paint of the page: the same pane");
  assert.deepEqual(after(() => (go("settings"), showPixel("a"), showPixel("a"))), ["update a settings"]);
  assert.deepEqual(after(() => (go("shows", true), showPixel("a"), showPixel("a"))), ["update a shows recovery"], "the help is asked for once");
  assert.deepEqual(after(() => (go("shows"), showPixel("a"), showPixel("a"))), ["update a shows"], "and its address left once");
  assert.deepEqual(after(() => (showPixel("b"), showPixel("b"))), ["unmount", "mount b shows"], "another display is another mount");
  // What the end and the start of a pane publish paints the page again, which must not end or mount one twice, nor mount
  // the next one while the last one still stands in its place.
  during = () => {
    const last = calls.at(-1);
    showPixel("c");
    assert.equal(calls.at(-1), last, "nothing happens inside it");
  };
  assert.deepEqual(after(() => showPixel("c")), ["unmount", "mount c shows"]);
  during = () => showPixel("");
  assert.deepEqual(after(() => showPixel("")), ["unmount"], "a frame, or nothing");
  // The page says which display that is, and leaves with its pane.
  assert.match(page, /showPixel\(entry\?\.kind === "pixel" \? entry\.name : ""\);/);
  assert.match(page, /unmount\(\) \{\s*openings \+= 1;[\s\S]*?unsubscribe\?\.\(\);\s*unsubscribe = null;\s*if \(pane\) \{\s*pane = null;\s*pixelPane\.unmount\(\);\s*\}/);
  assert.equal(page.split("pixelPane.").length - 1, 4, "mount, update and two ends: nowhere else");
});

test("admin page (PIXD-205): a paint asked for while the page or the pane paints runs once after it, never inside it", () => {
  for (const [what, source, signature] of /** @type {const} */ ([["the page", page, "function render() {"], ["the pane", pane, "function render(state) {"]])) {
    let depth = 0;
    let deepest = 0;
    let draws = 0;
    /** @type {any} */
    const context = {
      root: {},
      getState: () => ({}),
      draw() {
        depth += 1;
        draws += 1;
        deepest = Math.max(deepest, depth);
        if (draws === 1) {
          context.render({});
          context.render({});
        }
        depth -= 1;
      },
    };
    context.render = runInNewContext(`let rendering = false; let renderAgain = false;\n${functionOf(source, signature)}\nrender`, context);
    context.render({});
    assert.deepEqual([draws, deepest], [2, 1], what);
  }
});

test("Photos (PIXD-148, PIXD-212): the album and its gallery are a page of their own, not a row of the Displays sidebar; a frame's name in the address opens it for that frame", async () => {
  const photos = await readFile(new URL("../../web/js/pages/photos.js", import.meta.url), "utf8");
  const index = await readFile(new URL("../../web/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(page, /_house|HOUSE|paintHouse|data-admin-house/, "no House row or pane in the admin");
  // The page is a slot for the frames part, which shows its album line and its gallery there, for the frame the
  // address names or for all of them; the same page with another frame is not built anew.
  assert.match(photos, /<div class="ph-slot" data-wall-frames><\/div>/);
  assert.match(photos, /slot\?\.setAttribute\("data-album-page", params\.frame \?\? ""\);/);
  assert.match(frames, /if \(slot\.hasAttribute\("data-album-page"\)\) gallery\?\.enter\(slot\.getAttribute\("data-album-page"\) \?\? ""\);/);
  const parseHash = runInNewContext(`${router.slice(router.indexOf("export function parseHash"), router.indexOf("\n}\n", router.indexOf("export function parseHash")) + 2).replace("export ", "")}\nparseHash`, { SYSTEM_SECTIONS: [] });
  const of = (/** @type {string} */ hash) => JSON.stringify(parseHash(hash));
  assert.equal(of("#/photos"), JSON.stringify({ route: "photos", params: {}, nav: "photos" }));
  assert.equal(of("#/photos/ipad%20wz"), JSON.stringify({ route: "photos", params: { frame: "ipad wz" }, nav: "photos" }));
  assert.equal(of("#/displays/_house"), of("#/photos"), "the old House address");
  // … and the nav entry beside Displays.
  assert.match(index, /<a href="#\/displays" data-nav="displays">Displays<\/a\s*><a href="#\/photos" data-nav="photos">Photos<\/a/);
});

test("admin frames (Codex on #84): the frames part marks the admin's chosen card itself, after it draws its cards, so Photos → Displays shows the right frame's controls at once", () => {
  const render = frames.slice(frames.indexOf("function render() {"), frames.indexOf("\n}\n", frames.indexOf("function render() {")));
  assert.match(render, /paintCards\(now\);\s*gallery\?\.paint\(\);\s*tickText\(now\);[\s\S]*?const chosen = root\.closest\("\[data-admin-frame\]"\)\?\.getAttribute\("data-admin-frame"\) \?\? null;[\s\S]*?"data-admin-on", el\.getAttribute\("data-frame"\) === chosen \? "" : null\)/);
});

test("admin page: the router opens #/displays, and another display or tab updates the page in place", () => {
  assert.match(router, /if \(first === "displays"\) return \{ route: "displays"/);
  assert.match(router, /if \(current\.route === route && mounted\?\.update\) \{/);
  assert.match(page, /update\(params\) \{/);
});

test("admin page (PIXD-141): a pixel display's Settings carry its scene's options and Content says when an automation overrides the choice", () => {
  // The options: the settings form, in a tab of its own (PIXD-211).
  assert.match(pane, /import \{ createSettingsForm, failedEnds, retryEnd \} from "\.\.\/components\/settings-form\.js";/);
  // A preview whose end failed is said in the pane, with Retry (Codex P2 on #79).
  assert.match(pane, /const ended = failedEnds\(view\)\[0\];\s*if \(ended\) \{[\s\S]*?data-act="end-retry" data-scene="\$\{esc\(ended\.scene\)\}"/);
  assert.match(pane, /case "end-retry": \{\s*const view = getState\(\)\.devices\.get\(name\);\s*if \(view\) retryEnd\(view, String\(button\.dataset\.scene\), getSession\(\)\);/);
  const html = pane.slice(pane.indexOf("const paneHtml = () => `"), pane.indexOf("export const page = {"));
  const content = html.slice(html.indexOf('data-panel="shows"'), html.indexOf('data-panel="settings"'));
  const order = ['<div class="adm-nowh"></div>', '<ul class="adm-choices"></ul>', '<section class="adm-opts settings-host" aria-labelledby="h-settings"></section>'].map((mark) => content.indexOf(mark));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], "what overrides the choice, the choices, their options");
  assert.ok(content.slice(order[1], order[2]).includes('role="tabpanel" aria-label="Settings" data-panel="scene" hidden'), "the options are in Settings");
  assert.match(pane, /form \?\?= createSettingsForm\([^;]*?querySelector\("\.settings-host"\)\), \{\s*device: name,\s*session: getSession,/);
  // The form's scene, in this life of the display: another epoch or incarnation drops what it shows.
  assert.match(pane, /form\.setScene\(showing \|\| null, [^;]*?\{\s*epoch: view\.epoch \?\? null,\s*incarnation: Number\(view\.incarnation \?\? 0\),\s*\}\);/);
  // Leaving ends what it previewed: Display or Advanced here; another display, a frame or the page by unmount (the test above).
  assert.match(pane, /function drawForm\(state, view, showing, frozen, shadow\) \{\s*if \(tab !== "shows" && tab !== "scene"\) \{\s*closeForm\(\);\s*return;\s*\}/);
  assert.match(pane, /\n {2}unmount\(\) \{\s*unsubscribe\?\.\(\);\s*unsubscribe = null;[\s\S]*?\n {4}closeForm\(\);/);
  // Taken first, then ended: the render its end causes may close again (Codex P1 on #79).
  assert.match(pane, /function closeForm\(\) \{\s*if \(!form\) return;[\s\S]*?const closing = form;\s*form = null;\s*previewFailure = null;\s*void closing\.end\(\);\s*closing\.destroy\(\);\s*\}/);
  /** @type {string[]} */
  const ends = [];
  /** @type {any} */
  const context = { previewFailure: "x", form: { end: () => (ends.push("end"), context.closeForm()), destroy: () => void ends.push("destroy") } };
  context.closeForm = runInNewContext(`${functionOf(pane, "function closeForm() {")}\ncloseForm`, context);
  context.closeForm();
  assert.deepEqual([ends, context.form, context.previewFailure], [["end", "destroy"], null, null], "ended once, also when its end closes it again");
  assert.doesNotMatch(`${page}${pane}`, /The options of a scene \(colours, times, sensors\) are on|\/copy\b/, "no pointer to another page for them, and no copy of a scene");
  // The override: Return to your choice clears the scene overlay (its request and slot: the test of the controls).
  assert.match(pane, /setHtml\(q\("\.adm-nowh"\), nowHtml\(view, now, overlaid\)\);/);
  assert.match(pane, /data-act="return"/);
  assert.match(pane, /case "return":\s*returnToChoice\(\);\s*break;/);
});

test("admin page (PIXD-205): Mode and Brightness stand beside the picture, above the tabs, so they are there on every tab", () => {
  const html = pane.slice(pane.indexOf("const paneHtml = () => `"), pane.indexOf("export const page = {"));
  const [head, bar] = [html.slice(html.indexOf('<header class="adm-head">'), html.indexOf("</header>")), html.indexOf('<div class="adm-tabw"></div>')];
  assert.ok(html.indexOf("</header>") < bar && bar < html.indexOf('role="tabpanel"'));
  assert.ok(head.includes('class="adm-pv px"'), "the picture");
  assert.deepEqual([...head.matchAll(/data-act="mode" data-mode="(\w+)">\$\{icon\("\w+"\)\}(\w+)</g)].map((m) => m.slice(1)), [["play", "Play"], ["pause", "Pause"], ["stop", "Stop"]]);
  assert.match(head, /<input type="range" min="1" max="100" step="1" value="50" data-field="brightness" aria-label="Fixed brightness in percent">/);
  assert.equal(pane.split('data-act="mode" data-mode="play"').length - 1, 1, "once");
});

test("admin sidebar (PIXD-190 B4): a frame's picture shows once it loaded and never as a broken image; one that could not be had is tried again after a pause that doubles", async () => {
  const start = page.indexOf("export function paintThumb(");
  const end = page.indexOf("// --- the sidebar ---", start);
  assert.ok(start > 0 && end > start);
  /** @type {any} */
  const world = { now: 1_000_000 };
  class Img {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.isImg === true;
    }
  }
  class FakeDate extends Date {
    static now() {
      return world.now;
    }
  }
  const attrs = (/** @type {Map<string, string>} */ map) => ({
    getAttribute: (/** @type {string} */ name) => map.get(name) ?? null,
    hasAttribute: (/** @type {string} */ name) => map.has(name),
    setAttribute: (/** @type {string} */ name, /** @type {string} */ value) => void map.set(name, value),
    removeAttribute: (/** @type {string} */ name) => void map.delete(name),
  });
  /** @type {any} */
  const slot = attrs(new Map());
  const own = new Map();
  let geometries = 0;
  /** @type {any} */
  const img = { isImg: true, dataset: new Proxy({}, { set: (state, key, value) => (key === "geometry" && geometries++, Reflect.set(state, key, value)) }), hidden: true, complete: true, late: "", get currentSrc() { return this.late || this.src; }, parentElement: slot, ...attrs(own), get src() { return own.get("src") ?? ""; }, set src(value) { own.set("src", value); } };
  const setAttr = (/** @type {any} */ element, /** @type {string} */ name, /** @type {string|null} */ value) => (value === null ? element.removeAttribute(name) : element.setAttribute(name, value));
  const { paintThumb, onThumb, hangThumb } = runInNewContext(`${page.slice(start, end).replace("export function", "function")}\n({ paintThumb, onThumb, hangThumb })`, { HTMLImageElement: Img, Date: FakeDate, setAttr, turnOf: model.turnOf, tabletStyle });
  const shown = () => [img.hidden, slot.getAttribute("data-pic"), own.get("src") ?? null];
  const src = "/api/v2/frames/clients/paper/preview.png?r=k1";
  // No address yet (nothing rendered, no album): the drawn frame alone.
  paintThumb(img, "", world.now);
  assert.deepEqual(shown(), [true, "none", null]);
  // Asked for: nothing of an image shows until it loaded.
  paintThumb(img, src, world.now);
  assert.deepEqual(shown(), [true, "none", src]);
  onThumb({ target: img, type: "load" });
  assert.deepEqual(shown(), [false, "ready", src]);
  // The next picture is not rendered: its preview cannot be had. The picture that loaded stays while its successor
  // is asked for; when that fails, no image shows (the browser's broken-image mark with it), only the drawn frame.
  const next = "/api/v2/frames/clients/paper/preview.png?r=k2";
  paintThumb(img, next, world.now);
  assert.deepEqual(shown(), [false, "ready", next]);
  onThumb({ target: img, type: "error" });
  assert.deepEqual(shown(), [true, "none", next]);
  // Every paint of the list keeps it so (round 1 un-hid it with each paint: `img.hidden = !src`).
  paintThumb(img, next, world.now + 1000);
  assert.deepEqual(shown(), [true, "none", next]);
  // After its pause it is asked for again, under an address of its own; the pause doubles, a minute at most.
  paintThumb(img, next, world.now + 7999);
  assert.equal(own.get("src"), next);
  world.now += 8000;
  paintThumb(img, next, world.now);
  assert.deepEqual(shown(), [true, "none", `${next}&t=1`]);
  onThumb({ target: img, type: "error" });
  assert.equal(Number(img.dataset.retry) - world.now, 16_000);
  for (let fails = 2; fails < 6; fails++) {
    world.now += 64_000;
    paintThumb(img, next, world.now);
    onThumb({ target: img, type: "error" });
  }
  assert.equal(Number(img.dataset.retry) - world.now, 64_000);
  // It is rendered: the try goes through and the picture shows.
  world.now += 64_000;
  paintThumb(img, next, world.now);
  onThumb({ target: img, type: "load" });
  assert.deepEqual([img.hidden, slot.getAttribute("data-pic")], [false, "ready"]);
  // A new render has a new address: asked for at once, whatever was counted before.
  onThumb({ target: img, type: "error" });
  const third = "/api/v2/frames/clients/paper/preview.png?r=k3";
  paintThumb(img, third, world.now);
  assert.deepEqual([own.get("src"), img.dataset.fails, slot.getAttribute("data-pic")], [third, "0", "none"]);
  // PIXD-201: an e-paper frame hung another way: the picture made for the old way is gone at once, not turned on its
  // side while the new one is on its way; an iPad's photo is upright either way and stays.
  onThumb({ target: img, type: "load" });
  const device = attrs(new Map([["data-rot", "0"]]));
  const hung = (/** @type {any} */ frame, /** @type {string} */ look, /** @type {string} */ address) => paintThumb(img, address, world.now, hangThumb(device, img, frame, look));
  const hang = (/** @type {number} */ buffer, /** @type {string} */ look, /** @type {string} */ address) => {
    hung({ type: look === "pad" ? "ipad" : "openpaper", capabilities: look === "pad" ? [] : ["images"], settings: { orientation: buffer }, effectiveOrientation: look === "pad" ? null : { buffer } }, look, address);
    return [device.getAttribute("data-rot"), img.hidden];
  };
  hang(0, "openpaper", third);
  onThumb({ target: img, type: "load" });
  assert.deepEqual(hang(0, "openpaper", `${third}a`), ["0", false], "another photo, hung the same: the old one stays until it loaded");
  onThumb({ target: img, type: "load" });
  assert.deepEqual(hang(90, "openpaper", `${third}b`), ["90", true]);
  const written = geometries;
  assert.ok(written > 0);
  assert.deepEqual(hang(90, "openpaper", `${third}b`), ["90", true], "and stays away until the new one is there");
  assert.equal(geometries, written, "a repaint that turns nothing writes nothing");
  // The picture for the old way was still loading at the turn and arrives now: it is not the one asked for.
  img.late = `${third}a`;
  onThumb({ target: img, type: "load" });
  assert.equal(img.hidden, true, "a late picture for the old way does not show");
  img.late = "";
  img.complete = false;
  onThumb({ target: img, type: "error" });
  assert.deepEqual([img.dataset.pic, img.dataset.fails], ["loading", "0"], "nor is its failure the new one's");
  img.complete = true;
  onThumb({ target: img, type: "load" });
  assert.deepEqual(hang(90, "openpaper", `${third}b`), ["90", false]);
  hang(0, "pad", `${third}c`);
  onThumb({ target: img, type: "load" });
  assert.deepEqual(hang(90, "pad", `${third}c2`), ["90", false], "an iPad turned: its photo is upright either way");
  // The iPad's smart crops: the next photo's crop is not laid on the photo before it.
  const crop = (/** @type {number} */ left, /** @type {string} */ address) => {
    const smartPreview = { mode: "crop", image: { width: 1600, height: 1200 }, crop: { left, top: 0, width: 800, height: 600 } };
    hung({ type: "ipad", capabilities: [], settings: { orientation: 90, fit: "smart" }, smartPreview }, "pad", address);
    assert.equal(own.get("style"), tabletStyle(smartPreview, 90));
    return img.hidden;
  };
  onThumb({ target: img, type: "load" });
  assert.equal(crop(0, `${third}d`), true, "a photo without a crop, then one with");
  onThumb({ target: img, type: "load" });
  assert.equal(crop(0, `${third}e`), false, "another photo in the same place: the old one stays until it loaded");
  onThumb({ target: img, type: "load" });
  assert.equal(crop(400, `${third}f`), true, "another photo in another place");
  onThumb({ target: img, type: "load" });
  assert.equal(crop(700, `${third}f`), false, "the same photo, its crop moved: shown at once");
  assert.equal(crop(700, `${third}g`), false, "and it still stays for the next photo in that place (no load event came for the move)");
  assert.equal(crop(100, `${third}g`), true, "a crop that moves while its photo is on its way: the photo before it goes");
  // A whole photo upright, then a whole one across: one style, but not one shape.
  const whole = (/** @type {number} */ width, /** @type {number} */ height, /** @type {string} */ address) => {
    const smartPreview = { mode: "crop", image: { width, height }, crop: { left: 0, top: 0, width, height } };
    hung({ type: "ipad", capabilities: [], settings: { orientation: width > height ? 90 : 0, fit: "smart" }, smartPreview }, "pad", address);
    return [own.get("style"), img.hidden];
  };
  const [style] = whole(1200, 1600, `${third}h`);
  onThumb({ target: img, type: "load" });
  assert.deepEqual(whole(1600, 1200, `${third}i`), [style, true]);
  onThumb({ target: img, type: "load" });
  assert.ok(page.indexOf("hangThumb(device, img, frame, e.look)") < page.indexOf("if (img) paintThumb(img, frame ?"), "hung first, then painted");
  // The frame went (or has no picture any more): no address, no image.
  paintThumb(img, "", world.now);
  assert.deepEqual(shown(), [true, "none", null]);
  // The list's rows use it, each picture says its own load and error, and the drawn frame has its rule.
  assert.match(page, /if \(img\) paintThumb\(img, frame \? frameThumb\(frame\) : "", Date\.now\(\), moved\);/);
  assert.match(page, /for \(const img of host\.querySelectorAll\("\.adm-thumb img"\)\) \{\s*img\.addEventListener\("load", onThumb\);\s*img\.addEventListener\("error", onThumb\);\s*\}/);
  assert.doesNotMatch(page, /img\.hidden = !src/);
  // Without a picture the drawing stays: the frame with an empty panel.
  assert.match(page, /<span class="dv" data-kind="\$\{e\.look\}" data-rot="0"><span class="dv-body"><span class="dv-screen"><img class="dv-img" alt="" decoding="async" hidden><\/span><\/span><\/span>/);
});

test("PIXD-201: every frame hangs in its drawing as it hangs on the wall, by the rule of its card", () => {
  const eink = { type: "inkplate", capabilities: ["images"] };
  const open = { type: "openpaper", capabilities: ["images"], settings: { orientation: "auto" } };
  for (const turn of [0, 90, 180, 270]) {
    assert.equal(model.turnOf({ ...eink, settings: { orientation: turn } }), turn);
    assert.equal(model.turnOf({ type: "ipad", capabilities: ["commands"], settings: { orientation: turn } }), turn);
    assert.equal(model.turnOf({ ...open, effectiveOrientation: { buffer: turn } }), turn, "Auto hangs as the sensor says");
  }
  // Nothing said, or nothing known: an e-paper frame as its panel is made, an iPad across.
  assert.equal(model.turnOf(open), 0);
  assert.equal(model.turnOf({ ...eink, settings: { orientation: 45 } }), 0);
  assert.equal(model.turnOf({ type: "ipad", capabilities: [] }), 90);
  // The card has the same rule.
  assert.match(frames, /const turn = frame\.type === "openpaper" && frame\.effectiveOrientation\?\.buffer != null\s*\? frame\.effectiveOrientation\.buffer\s*: Number\(frame\.settings\?\.orientation\);/);
  assert.match(page, /const moved = device && img && frame \? hangThumb\(device, img, frame, e\.look\) : false;/);
  assert.equal(model.frameEntry({ name: "o", ...open }).look, "openpaper", "a colour panel in a wooden frame, not the Inkplate's grey one");
});

test("PIXD-201: an Inkplate's picture address says how the frame hangs, so a turn asks for a new picture even with the old key; an OpenPaper's is the one render it was handed", () => {
  const start = page.indexOf("function frameThumb(");
  const source = page.slice(start, page.indexOf("\n}\n", start) + 2);
  /** @type {any} */
  const data = { render: { frames: {} } };
  const openPaperPreview = (/** @type {any} */ frame) => (frame.key ? { key: frame.key, src: `/op.png?r=${frame.key}` } : null);
  const frameThumb = runInNewContext(`${source}\nframeThumb`, { turnOf: model.turnOf, framesData: () => data, openPaperPreview });
  const eink = (/** @type {number} */ orientation) => ({ name: "ink", type: "inkplate", capabilities: ["images"], settings: { orientation }, settingsRev: 3, state: { photo: { id: "P1" } } });
  const at = "/api/v2/frames/clients/ink/preview.png?";
  assert.equal(frameThumb(eink(0)), `${at}r=3-P1&h=0`);
  data.render.frames.ink = { showing: { previewKey: "k1" }, next: null };
  assert.deepEqual([frameThumb(eink(0)), frameThumb(eink(90))], [`${at}r=k1&h=0`, `${at}r=k1&h=90`]);
  // A photo chosen to come is not on the frame yet: the list shows what hangs there now (PIXD-219).
  data.render.frames.ink.next = { guid: "G2", previewKey: "k2" };
  assert.deepEqual([frameThumb(eink(0)), frameThumb(eink(270))], [`${at}r=k1&h=0`, `${at}r=k1&h=270`]);
  // An OpenPaper's is the render the frame was handed last (PIXD-219 r2: `handed`, by its key), as its own page
  // draws it. That one picture is what the panel has whichever way the frame hangs or is set by now: its address
  // is the key alone, and the drawing turns it with the panel (hangThumb). Nothing was handed yet: no picture.
  const open = (/** @type {number} */ buffer, /** @type {string} */ key) => ({ name: "op", type: "openpaper", capabilities: ["images"], settings: { orientation: "auto" }, effectiveOrientation: { buffer }, key });
  assert.deepEqual([frameThumb(open(0, "k")), frameThumb(open(90, "k")), frameThumb(open(90, ""))], ["/op.png?r=k", "/op.png?r=k", ""]);
  const real = runInNewContext(`${source}\nframeThumb`, { turnOf: model.turnOf, framesData: () => data, openPaperPreview: openpaperPart.openPaperPreview });
  const has = (/** @type {any} */ handed) => ({ name: "op", type: "openpaper", capabilities: ["images"], settings: { orientation: 90 }, effectiveOrientation: { buffer: 90 }, handed });
  data.render.frames.op = { showing: { guid: "G1", previewKey: "today" }, next: { guid: "G2", previewKey: "next" } };
  assert.equal(real(has({ kind: "photo", guid: "G1", key: "abc", look: "natural", mixing: "feedback", confirmedAt: null })), "/api/v2/frames/renders/abc.webp?turn=0", "not today's render of its photo, and not the photo that comes");
  assert.equal(real(has({ kind: "card", guid: null, key: "def", look: "natural", mixing: null, confirmedAt: 1 })), "/api/v2/frames/renders/def.webp?turn=0", "a test card it has");
  assert.deepEqual([real(has(null)), real(has({ kind: "photo", guid: null, key: null, look: null, mixing: null, confirmedAt: null }))], ["", ""], "nothing yet, or a photo that was removed");
  // The iPad's photo is upright whichever way it hangs: one address.
  const pad = (/** @type {number} */ orientation) => ({ name: "pad", type: "ipad", capabilities: ["commands"], settings: { orientation }, state: { photo: { id: "A1" } } });
  assert.deepEqual([frameThumb(pad(0)), frameThumb(pad(90))], Array(2).fill("/api/v2/frames/photos/A1.jpg?r=1"));
});

test("PIXD-201: a device is drawn once, in devices.css, for the sidebar and the card; the OpenPaper L is black wood, a white passe-partout and its panel, to scale", async () => {
  const [index, admin, card, devices] = await Promise.all([web("index.html"), web("admin.css"), web("frames/frames.css"), web("frames/devices.css")]);
  const at = (/** @type {string} */ href) => index.indexOf(`href="${href}"`);
  assert.ok(at("/frames/frames.css") > 0 && at("/frames/frames.css") < at("/frames/devices.css") && at("/frames/devices.css") < at("/admin.css"));
  for (const [name, css] of Object.entries({ admin, card })) assert.doesNotMatch(css, /\.dv-(?:body|screen)\{(?!border-radius)|\.dv-body::|grayscale/, `${name}: no second drawing`);
  // 320 × 400 mm outside, 200 × 268 mm of picture: upright, and across with the panel turned in it.
  const upright = /\.dv\[data-kind="openpaper"\] \.dv-screen\{inset:([\d.]+)% ([\d.]+)%;/.exec(devices);
  assert.deepEqual(upright?.slice(1).map(Number), [(100 * (400 - 268)) / 2 / 400, (100 * (320 - 200)) / 2 / 320]);
  const across = /\[data-rot="270"\]\) \.dv-screen\{inset:auto;top:50%;left:50%;width:([\d.]+)%;height:([\d.]+)%;transform:translate\(-50%,-50%\) rotate\(90deg\)\}/.exec(devices);
  assert.deepEqual(across?.slice(1).map(Number), [(100 * 200) / 400, (100 * 268) / 320]);
  assert.match(devices, /--wood:calc\(16 \* var\(--mm\)\);aspect-ratio:4\/5;/);
});

// --- PIXD-191: the shared rules of the polish pass, pinned in the stylesheets and the markup they are written for ---

/** @param {string} name @returns {Promise<string>} a file under web/ */
const web = (name) => readFile(new URL(`../../web/${name}`, import.meta.url), "utf8");
/** @param {string} css @param {string} text @returns {number} how often a stylesheet says it */
const times = (css, text) => css.split(text).length - 1;

test("PIXD-191: a choice of one among a few has one look: a tinted track and the app's pill, in .seg, the Display Admin's tabs and the frames' segmented control, in either theme", async () => {
  const [app, admin, frames] = await Promise.all([web("app.css"), web("admin.css"), web("frames/frames.css")]);
  const pill = "{background:var(--seg-pill);color:var(--text);box-shadow:var(--seg-shadow)}";
  assert.ok(app.includes(`.seg button[aria-pressed="true"]${pill}`), "the app's segmented control");
  assert.ok(admin.includes(`.adm-tab[aria-selected="true"]${pill}`), "the Display Admin's tabs");
  assert.ok(frames.includes(`.ch.fs-seg .ch-o input:checked + span${pill}`), "the frames' segmented control");
  // The pill is said once per theme, the two dark ones alike (system dark and chosen dark), and nowhere else.
  const pills = [...app.matchAll(/--seg-pill:(#[0-9a-f]{6})/g)].map(([, colour]) => colour);
  assert.deepEqual(pills, ["#ffffff", "#282d35", "#282d35"]);
  assert.equal(times(app, "--seg-shadow:"), 1);
  for (const [name, css] of Object.entries({ admin, frames })) assert.doesNotMatch(css, /--seg-(?:pill|shadow):/, `${name}.css only uses the pill`);
  // The dark pill is lighter than its track (it was darker under the tabs and lighter in the frames' settings).
  const dark = /:root\[data-theme="dark"\]\{[^}]*--tint:(#[0-9a-f]{6})[^}]*--seg-pill:(#[0-9a-f]{6})/.exec(app);
  assert.ok(dark && parseInt(dark[2].slice(1), 16) > parseInt(dark[1].slice(1), 16), "raised in dark too");
  // One track: tinted, 3 px round the pills, 10 px corners.
  assert.match(app, /\.seg\{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;height:32px;padding:3px;border-radius:10px;background:var\(--tint\)\}/);
  assert.match(admin, /\.adm-tabs\{display:inline-flex;gap:2px;padding:3px;margin:0 0 4px;border-radius:10px;background:var\(--tint\)\}/);
  assert.match(frames, /\.ch\.fs-seg\{display:inline-flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:10px;background:var\(--tint\)\}/);
  // No segment is painted in the accent any more, pressed, hovered or disabled; nothing clips its focus ring.
  for (const [, selector, body] of app.matchAll(/(\.seg[^{}]*)\{([^}]*)\}/g)) {
    assert.doesNotMatch(body, /--accent|overflow:hidden|border-left/, selector);
  }
  assert.doesNotMatch(app, /\.seg\.off\b/, "the unused modifier is gone");
  // A disabled segment changes colour and cursor only, never its box (the rule PIXD-111 holds every action to).
  assert.match(app, /\.seg button:disabled\{color:var\(--text-3\);cursor:not-allowed\}/);
  assert.match(app, /\.seg button\[aria-pressed="true"\]:disabled\{color:var\(--text-2\)\}/);
  // Health's two are the app's 32 px control: no smaller copy with smaller words.
  assert.doesNotMatch(app, /\.kv dd \.seg\{[^}]*height|\.kv dd \.seg button\{[^}]*font-size/);
  // The markup: a pixel display's Mode and Brightness are the app's segmented control, the pressed one said to a screen reader.
  assert.match(pane, /<div class="seg" role="group" aria-labelledby="adm-mode-h"><button type="button" data-act="mode" data-mode="play">/);
  assert.ok(pane.includes('<div class="seg" role="group" aria-labelledby="adm-bri-h"><button type="button" data-act="bri-mode" data-value="auto">Auto</button><button type="button" data-act="bri-mode" data-value="override">Fixed</button></div>'));
  assert.match(pane, /setAttr\(button, "aria-pressed", String\(mode\.value === value\)\);/);
  assert.match(pane, /setAttr\(button, "aria-pressed", String\(value === \(override === null \? "auto" : "override"\)\)\);/);
  assert.doesNotMatch(`${page}${pane}`, /role="radiogroup"/, "no second look beside it");
});

test("PIXD-191: the card pages share one rule each for the way back, a section's card and its heading line; a group's label and a row's label are the frames'", async () => {
  const [app, admin, frames] = await Promise.all([web("app.css"), web("admin.css"), web("frames/frames.css")]);
  // Written once (they were written per page, and the heading note's alignment had begun to differ).
  for (const [rule, selector] of /** @type {const} */ ([
    [".crumb{display:inline-flex;", ":is(.p-config,.p-raw) .crumb{"],
    [".sec{margin-top:16px;padding:20px 24px 22px;", ":is(.p-config,.p-health) .sec{"],
    [".sec-h{display:flex;align-items:baseline;gap:16px;padding-bottom:10px;border-bottom:1px solid var(--line)}", ":is(.p-config,.p-health) .sec-h{"],
    [".sec-h .t3{font-size:12px;margin-left:auto;text-align:right}", ":is(.p-config,.p-health) .sec-h .t3{"],
  ])) {
    assert.equal(times(app, rule), 1, `${rule} is written once`);
    assert.ok(app.includes(selector), selector);
  }
  // … before the page blocks, so a page's own rule of equal weight still wins, and before Overlays, whose sections are no cards.
  const shared = app.indexOf(":is(.p-config,.p-health) .sec{");
  for (const block of ["/* ---- The scene settings form (components/settings-form.js)", "\n.p-overlays {", "\n.p-config {", "\n.p-health {"]) assert.ok(shared < app.indexOf(block) && app.includes(block), block);
  assert.match(app, /\.p-overlays \{[\s\S]*?\n {2}\.sec\{margin-top:28px\}/, "Overlays keeps its own sections");
  // The control page is a pane of the Display Admin (PIXD-205): no rule is left for a page of its own.
  assert.doesNotMatch(`${app}${admin}`, /\.p-device\b/);
  // A group's label: the frames' 12 px, strong, grey, for the scene settings' groups and the pane's Mode and Brightness.
  const label = "font-size:12px;line-height:18px;font-weight:600;color:var(--text-3)";
  assert.ok(app.includes(`.adm-opts .grp h3{${label}}`));
  assert.ok(admin.includes(`.adm-ctl h3{margin:0 0 8px;${label}}`));
  assert.match(frames, /\.fs-g legend\{padding:0;margin-bottom:2px;font-size:12px;line-height:18px;font-weight:600;color:var\(--text-3\)\}/);
  assert.match(frames, /\.fp-h\{font-size:12px;line-height:18px;font-weight:600;color:var\(--text-3\)\}/);
  assert.match(app, /\n {2}\.grp h3\{padding:0 0 2px\}/);
  // A row's label is medium like the frames' (.fs-label); what stands under it in the label stays regular.
  assert.match(app, /\n {2}\.fr label\{font-size:13px;line-height:18px;font-weight:500\}/);
  assert.match(frames, /\.fs-label\{display:block;font-size:13px;line-height:18px;font-weight:500\}/);
  assert.match(app, /\n {2}\.fr \.hint2\{display:block;font-size:12px;line-height:16px;font-weight:400;color:var\(--text-3\)\}/);
  // A table in a card and Health's key/value rows end without a line into the card's edge; a row's line is unbroken.
  assert.ok(app.includes(":is(.p-config,.p-health) :is(.ct-row,.st-row,.ht-row):last-child{border-bottom:0}"));
  assert.match(app, /\n {2}\.kv\{display:grid;grid-template-columns:140px minmax\(0,1fr\);gap:0;/);
  assert.match(app, /\n {2}\.kv dt\{padding-right:20px;color:var\(--text-3\)\}\n {2}\.kv dt:last-of-type,\.kv dd:last-of-type\{border-bottom:0\}/);
  assert.match(app, /\n {2}\.p-health \.kv\{grid-template-columns:108px minmax\(0,1fr\)\}\n {2}\.p-health \.kv dt\{padding-right:12px\}/, "narrow: the same, with less room");
  // (Health's rows: Overlays has a list of its own name without lines, which keeps its gap.)
  const health = app.slice(app.indexOf("\n.p-health {"), app.indexOf("/* ---- Enlarged preview"));
  assert.ok(health.includes(".kv dt,.kv dd{margin:0;padding:8px 0;border-bottom:1px solid var(--line);"));
  assert.doesNotMatch(health, /column-gap:[^0][^;}]*[;}][^{}]*\}\s*\.kv dt,|\.kv\{[^}]*column-gap/, "no gap of the grid cuts a row's line");
});

test("PIXD-191: a scene setting that is on or off is the frames' switch drawn on its checkbox; a scene without settings shows no Save", async () => {
  const [app, frames, form] = await Promise.all([web("app.css"), web("frames/frames.css"), web("js/components/settings-form.js")]);
  // The control stays a labelled checkbox (keyboard, screen reader, the form's own reading of it).
  assert.match(form, /control = `<label class="check"><input id="\$\{id\}" type="checkbox" data-key="\$\{esc\(key\)\}" aria-describedby="\$\{id\}-src"><span class="t2"><\/span><\/label>`;/);
  // The frames' switch: a 36 by 20 px track, a 16 px knob 2 px in, 16 px of travel, accent when on.
  assert.match(frames, /\.sw-t\{position:relative;width:36px;height:20px;flex:none;border-radius:10px;background:var\(--ctl-line\);/);
  assert.match(frames, /\.sw-t::after\{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var\(--surface\);/);
  assert.match(frames, /\.sw input:checked \+ \.sw-t\{background:var\(--accent\)\}\n\s*\.sw input:checked \+ \.sw-t::after\{transform:translateX\(16px\)\}/);
  const off = /\n {2}\.fr \.check input\{([^}]*)\}/.exec(app)?.[1] ?? "";
  assert.match(off, /^appearance:none;-webkit-appearance:none;flex:none;width:36px;height:20px;border-radius:10px;background:var\(--ctl-line\) radial-gradient\(circle at 10px 50%,var\(--surface\) 0 8px,transparent 8\.5px\) no-repeat;/, "the same track, the knob 8 px round its centre at 10 px");
  assert.match(app, /\n {2}\.fr \.check input:checked\{background-color:var\(--accent\);background-position:16px 0\}/);
  assert.match(app, /@media \(forced-colors:active\)\{\.fr \.check input\{appearance:auto;-webkit-appearance:auto;width:16px;height:16px;background:none\}\}/, "the system's own colours: the plain checkbox");
  // The plain checkbox elsewhere (a sentence to tick in the edit form) is left as it is.
  assert.match(app, /\n\.check input\{width:16px;height:16px;margin:0;accent-color:var\(--accent\)\}/);
  // No settings: no Save and no line under the heading, for the form's host wherever it stands.
  assert.ok(app.includes("\n.settings-host:not(:has(.fr)) .set-acts{display:none}\n.settings-host:not(:has(.fr)) .set-h{border-bottom:0;padding-bottom:0}"));
  assert.ok(pane.includes('<section class="adm-opts settings-host" aria-labelledby="h-settings"></section>'));
});

test("PIXD-191: the Display Admin's header is one anatomy for every display (name, hardware, status chips), holds at 980 px, and names what a display shows in the interface's face", async () => {
  const [admin, frames] = await Promise.all([web("admin.css"), web("frames/frames.css")]);
  // Status: chips for a pixel display as for a frame (it was a plain line), in the same slot with the same name.
  for (const [what, source] of Object.entries({ "the frames' pane": page, "the pixel pane": pane }))
    assert.equal(times(source, '<div class="p-frames adm-chips" role="group" aria-label="Status">'), 1, what);
  assert.match(pane, /<span class="chip\$\{status\.dot === "warn" \|\| status\.dot === "bad" \? ` \$\{status\.dot\}` : ""\}">\$\{dot\(status\.dot\)\}\$\{esc\(status\.label\)\}<\/span>\$\{mode\.value === "stop" \? `<span class="chip">\$\{icon\("stop"\)\}\$\{mode\.source === "times" \? `Dark until \$\{esc\(view\.screenTimes\?\.from \?\? ""\)\}` : "Stopped"\}<\/span>` : `<span class="chip">Shows<span class="chip-d">\$\{esc\(entry\.content\)\}<\/span><\/span>`\}/);
  assert.doesNotMatch(`${page}${pane}${admin}`, /adm-st\b/, "the plain status line and its rule are gone");
  for (const rule of [".chip{display:inline-flex;", ".chip > .chip-d{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}", ".chip.warn,.chip.warn .chip-d{color:var(--warn)}", ".chip.bad{background:var(--bad-tint)}"]) assert.ok(frames.includes(rule), rule);
  // Its glyph buttons are Mode's words now (PIXD-205); a frame's are the app's 32 px squares.
  assert.doesNotMatch(`${page}${pane}${admin}`, /adm-acts\b/);
  assert.match(frames, /\.fb-sq\{flex:none;width:32px;padding:0\}/);
  // The name stands beside the preview only while it has 240 px there; on a phone the column is as before.
  assert.match(admin, /\.adm-head\{display:flex;flex-wrap:wrap;align-items:flex-start;gap:20px 28px;padding-bottom:22px\}/);
  // The frames' rows stack by the width of their form, which has to say that it is measured (PIXD-205).
  assert.match(admin, /\.adm-pform\{[^}]*container-type:inline-size\}/);
  assert.match(frames, /@container \(width < 500px\)\{\n\s*\.fs-row\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(admin, /\.adm-ht\{flex:1 1 240px;display:grid;grid-template-columns:minmax\(0,1fr\);gap:6px;min-width:0;container:adm-ht\/inline-size\}/);
  assert.match(admin, /@media \(max-width: 899px\)\{[\s\S]*?\n {2}\.adm-head\{flex-direction:column;flex-wrap:nowrap;align-items:flex-start;gap:16px\}\n {2}\.adm-ht\{flex:none;width:100%\}/, "a column's flex-basis would be a height");
  // A scene's name is a name: the interface's face in the list of choices and in the sidebar.
  assert.match(admin, /\.adm-choice-t b\{font-size:14px;line-height:20px;font-weight:600\}/);
  assert.match(admin, /\.adm-row-c\{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);
  for (const [, selector, body] of admin.matchAll(/(\.adm-(?:choice|row)[^{}]*)\{([^}]*)\}/g)) assert.doesNotMatch(body, /--mono/, selector);
  // The sidebar's rows are one height: a charging frame's bolt stands beside its percent, and so does the battery
  // that says how full it is (PIXD-219; battery.js draws it: every frame's charge is in the list, an OpenPaper
  // frame's too, as pixdcon reckons it).
  assert.match(admin, /\.adm-row-b\{display:inline-flex;align-items:center;gap:2px\}/);
  assert.match(admin, /\.adm-row-b \.rb\{display:inline-flex;align-items:center;gap:4px;color:var\(--text-2\)\}/);
  // Low or almost empty, the colour is the battery's; the figure keeps the text's (it reads on a chosen row too).
  assert.match(admin, /\.adm-row-b \.rb:is\(\.warn,\.bad\)\{color:var\(--text\);font-weight:600\}\s*\.adm-row-b \.rb\.warn \.bat\{color:var\(--warn\)\}\s*\.adm-row-b \.rb\.bad \.bat\{color:var\(--bad\)\}/);
  assert.match(page, /setHtml\(\/\*\* @type \{HTMLElement\} \*\/ \(row\.querySelector\("\.adm-row-b"\)\), e\.kind === "frame" \? rowBatteryHtml\(e\) : ""\);/);
  const row = (/** @type {any} */ frame) => battery.rowBatteryHtml(model.frameEntry({ name: "f", capabilities: ["images"], ...frame }));
  assert.match(row({ power: { percent: 70, charging: false, level: "ok" } }), /^<span class="rb"><span class="vh">Battery<\/span><svg class="bat" [^>]*>.*<rect class="bat-f" x="3\.75" y="3\.5" width="11\.2" height="7" rx="1"\/><\/svg>70 %<\/span>$/);
  assert.match(row({ power: { percent: 61.6, charging: true, level: "ok" } }), /<\/svg><svg class="i sm" aria-hidden="true"><use href="#i-bolt"\/><\/svg>62 %<\/span>$/);
  assert.match(row({ power: { percent: 17, level: "low" } }), /^<span class="rb warn">/);
  assert.match(row({ power: { percent: 6, level: "critical" } }), /^<span class="rb bad">/);
  // No charge is known: nothing is made up. On USB a plug says why; a frame without a battery has nothing.
  assert.equal(row({ power: { percent: null, usb: false, level: "unknown", batteries: { kind: null } } }), "");
  assert.match(row({ power: { percent: null, usb: true, level: "unknown" } }), /^<svg class="i sm" aria-hidden="true"><use href="#i-plug"\/><\/svg><span class="vh">On USB<\/span>$/);
  assert.equal(row({ power: null, state: { battery: { pct: 50 } } }), "", "pixdcon says it knows no battery of it");
  // An answer without `power` (a pixdcon from before it): what the frame itself says, as the list did.
  assert.match(row({ state: { battery: { pct: 88, charging: false } } }), />88 %<\/span>$/);
  assert.equal(row({ type: "openpaper", state: { volts: 6.4 } }), "", "a voltage alone is no percentage");
  // The list of choices ends without a line; the options are in a tab of their own (PIXD-211).
  assert.match(admin, /\.adm-choices > li:last-child \.adm-choice\{border-bottom-color:transparent\}/);
  assert.match(admin, /\.adm-opts\{margin-top:16px\}/);
  // Four tabs on the smallest phone (PIXD-211).
  assert.match(admin, /\n@media \(max-width:400px\)\{\.adm-tab\{padding:6px 2px;font-size:13px\}\}/);
});

test("PIXD-219 (first PIXD-191): every frame's page holds from a phone to a wide window, by the room its card has: the frame's own column stays in sight beside the rest, or the frame stands beside its own lines, or all of it is one column", async () => {
  const [frames, admin] = await Promise.all([web("frames/frames.css"), web("admin.css")]);
  // By the card's width, not the window's: beside the sidebar the same window leaves less, and the card says how much.
  assert.ok(frames.includes(".p-frames .fx-card[data-open]{container:fxc/inline-size}"));
  assert.ok(frames.includes(".p-frames .fx-card[data-open] .fc-body{grid-template-columns:minmax(0,1fr);gap:22px 40px}"), "narrow: one column, in the document's order");
  assert.ok(frames.includes(".p-frames .fc-main{display:grid;grid-template-columns:minmax(0,1fr);gap:26px;min-width:0;align-content:start}"), "what stands beside the frame is one column of its own");
  // Between: the frame beside its own lines (what is on it, what waits for it, Try out); the rest across the card.
  const between = /@container fxc \(min-width:480px\) and \(max-width:759\.98px\)\{([\s\S]*?)\n\}/.exec(frames)?.[1] ?? "";
  for (const rule of [
    ".p-frames .fx-card[data-open] .fc-device{display:grid;grid-template-columns:minmax(0,200px) minmax(0,1fr);column-gap:24px;align-items:start;align-content:start}",
    ".p-frames .fx-card[data-open] .fc-device > .dv{grid-column:1;grid-row:1 / span 6;justify-self:center}",
    ".p-frames .fx-card[data-open] .fc-device > :not(.dv){grid-column:2}",
  ]) assert.ok(between.includes(rule), rule);
  // Wide: the frame's column (320 px, the drawing's own width) and the rest beside it; the frame stays in sight while
  // the rest scrolls, unless what is unfolded under it makes its column taller than a window.
  const wide = /@container fxc \(min-width:760px\)\{([\s\S]*?)\n\}/.exec(frames)?.[1] ?? "";
  assert.ok(wide.includes(".p-frames .fx-card[data-open] .fc-body{grid-template-columns:320px minmax(0,1fr)}"));
  assert.ok(wide.includes("@media (min-height:720px){.p-frames .fx-card[data-open] .fc-device:not(:has(.fp-try[open])){position:sticky;top:76px}}"));
  // Nothing is reordered and nothing is forced: where two things stand side by side, the first in the document is on the left.
  assert.doesNotMatch(`${between}${wide}`, /!important|\border\s*:/);
  assert.doesNotMatch(frames, /\border\s*:/);
  // The base rules the card had before stay for a card outside the Display Admin; the page's own are of more weight.
  assert.match(frames, /@media \(max-width:900px\)\{\s*\.fc-body\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(frames, /\.fc-body\{grid-area:body;display:grid;grid-template-columns:320px minmax\(0,1fr\);gap:28px 48px;/);
  // 320 px of drawing, 40 px between, the pane's 56 px, the sidebar's 344 px and the page's 64 px: two columns from a
  // window of 1224 px on; the column beside the frame then has 400 px, and 552 px in a window of 1376 px or more.
  assert.deepEqual([760 + 56 + 344 + 64, 760 - 320 - 40, 1376 - 64 - 344 - 56 - 320 - 40], [1224, 400, 552]);
  // What each tab shows: the frame with what is on it on every one; what comes next, what is done every day and the
  // battery on Content alone; the facts and the device's matters on Advanced.
  assert.ok(admin.includes('.adm-fslot:not([data-admin-tab="shows"]) .p-frames :is(.fp,.pw){display:none}'));
  assert.ok(admin.includes('.adm-fslot:not([data-admin-tab="advanced"]) .p-frames :is(.fc-facts,.fc-remove){display:none}'));
});

test("PIXD-191: small things said once: a title's sentence on its baseline, a link inside a sentence", async () => {
  const [app, config] = await Promise.all([web("app.css"), web("js/pages/config.js")]);
  // The sentence beside a page's title stands on the title's baseline with or without an icon before it.
  assert.match(app, /\n\.head\{display:flex;align-items:baseline;gap:16px;margin:0 0 20px;min-height:36px\}/);
  assert.match(app, /\n\.head \.sub\{[^}]*display:flex;align-items:baseline;gap:6px\}\n\.head \.sub > :is\(\.i,\.dot\)\{align-self:center\}/);
  // A link inside a sentence is a word of it; the two the pages write carry no size of their own, and the one in
  // a reserved slot (a flex row) is one item with its sentence, so its full stop follows it.
  assert.ok(app.includes(":is(.t3,.slot > span) > a.link{display:inline;height:auto;padding:0;font-size:inherit}"));
  assert.equal(times(config, '<a class="link" href="#/config/raw">raw config.json</a>.'), 2);
  assert.doesNotMatch(config, /class="link" style=/);
  assert.match(config, /`<span>Name, type and IP address, and removing the device: in the <a class="link" href="#\/config\/raw">raw config\.json<\/a>\.<\/span>`/);
  assert.match(config, /To remove a device or change its IP or type, use the <a class="link" href="#\/config\/raw">raw config\.json<\/a>\.<\/span><\/div>/);
});
