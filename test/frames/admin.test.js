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

const page = await readFile(new URL("../../web/js/pages/displays.js", import.meta.url), "utf8");
const router = await readFile(new URL("../../web/js/router.js", import.meta.url), "utf8");
const frames = await readFile(new URL("../../web/frames/frames.js", import.meta.url), "utf8");

const pixoo = { name: "pixoo-159", type: "pixoo", displayName: "Pixoo Wohnzimmer (U)", room: "Wohnzimmer", size: { width: 64, height: 64 }, desired: { scene: { scene: "home3" } } };
const ulanzi = { name: "ulanzi-56", type: "ulanzi", displayName: "Ulanzi Badezimmer", room: " Badezimmer ", desired: { scene: { scene: "clock_with_homestats2" } } };
const ipad = { name: "ipad-mini", displayName: "", room: "", capabilities: ["commands"], state: { battery: { pct: 61.6, charging: true } } };
const ink = { name: "inkplate6", displayName: "inkplate6", room: "Ärztezimmer", capabilities: ["images"], state: { battery: { pct: 99 } } };
const name = (/** @type {any} */ key) => `scene:${key}`;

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
  assert.deepEqual(model.fitOf(null, "gone", ulanzi), { level: 1, text: "Not registered" });
  assert.deepEqual(model.fitOf(null, "", ulanzi), { level: 0, text: "" });
});

test("admin model: Shows lists every scene, made for this display first, the other size last, then the built-in modes and None (marked, never blocked)", () => {
  const state = { scenes: [{ key: "clock", deviceType: "ulanzi" }, { key: "home3", deviceType: "pixoo", pretty_name: "Home 3" }, { key: "any" }], builtins: { pixoo: [{ key: "builtin:clock", label: "Clock" }] } };
  const choices = model.showChoices(state, { type: "pixoo", desired: { scene: { scene: "gone" } } });
  assert.deepEqual(choices.items.map((/** @type {any} */ i) => `${i.kind}:${i.value}`), ["scene:home3", "scene:any", "scene:clock", "builtin:builtin:clock", "scene:gone", "none:"]);
  assert.equal(choices.items[0].label, "Home 3");
  assert.equal(choices.items[4].label, "gone (not registered)");
  assert.equal(choices.value, "gone");
});

test("admin model: tabs and addresses: Shows by default, a display's tab in its address", () => {
  assert.deepEqual(["settings", "advanced", "shows", undefined, "oops"].map(model.tabOf), ["settings", "advanced", "shows", "shows", "shows"]);
  assert.equal(model.displayHash("ipad-mini"), "#/displays/ipad-mini");
  assert.equal(model.displayHash("pixoo 1", "advanced"), "#/displays/pixoo%201/advanced");
  assert.equal(model.displayHash("pixoo-159", "shows"), "#/displays/pixoo-159");
  assert.equal(model.displayHash("~ipad-mini", "settings"), "#/displays/~ipad-mini/settings", "a frame's id stays readable");
});

test("admin: a frame's form has a Room row beside its name, and every group says which it is (the tabs show groups)", () => {
  const html = formHtml({ name: "ipad-mini", displayName: "", room: "Wohnzimmer", schema: { interval: { kind: "enum", values: [60, 120] }, night: { kind: "window", nullable: true }, fit: { kind: "enum", values: ["fit", "fill"] } }, settings: { interval: 60, night: null, fit: "fill" } }, "t");
  assert.equal(ROOM_KEY, "@room");
  assert.equal(labelOf(ROOM_KEY), "Room", "a failure of the room's change names the row (Codex round 2 on #76)");
  assert.match(html, /data-key="@room" data-kind="text"[\s\S]*?Room[\s\S]*?id="t-room"[^>]*maxlength="40"[^>]*value="Wohnzimmer"/);
  const groups = [...html.matchAll(/<fieldset class="fs-g" data-group="([a-z]+)"><legend>([^<]+)</g)].map(([, g, l]) => `${g}:${l}`);
  assert.deepEqual(groups, ["show:Slideshow", "night:Night", "picture:Picture", "frame:Frame"]);
});

test("admin page: pixel displays act through the Devices page's requests and the operation slots of the device's life", () => {
  for (const [what, pattern] of [
    ["scene", /deviceSlot\("scene", view\)[\s\S]*?request\("PUT", `\/api\/v2\/devices\/\$\{encodeURIComponent\(name\)\}\/scene`/],
    ["mode", /deviceSlot\("mode", view\)[\s\S]*?\/mode`/],
    ["brightness", /deviceSlot\("brightness", view\)[\s\S]*?\/brightness`/],
    ["name, room, note", /deviceSlot\(field, view\)[\s\S]*?request\("PATCH", `\/api\/v2\/devices\/\$\{encodeURIComponent\(name\)\}`/],
    ["return to your choice (PIXD-141)", /deviceSlot\("restore", view\)[\s\S]*?\/scene-overlay`/],
    ["add a display (PIXD-145), in the slot the other pages' Add device share", /"add-device",[\s\S]*?request\("POST", "\/api\/v2\/devices"/],
  ])
    assert.match(page, /** @type {RegExp} */ (pattern), /** @type {string} */ (what));
  assert.equal((page.match(/\bstart\(/g) ?? []).length, 6, "every action is a start() of ops.js: ignored while its slot is busy");
  assert.equal((page.match(/applyAnswer\(/g) ?? []).length, 6, "every answer goes through the store's fence");
});

test("admin page: it listens on its own root and to the store only; it leaves the frames part its slot and asks nothing about frames", () => {
  const listeners = [...page.matchAll(/root\.addEventListener\("([a-z]+)"/g)].map(([, kind]) => kind);
  assert.deepEqual(listeners, ["click", "change", "input", "keydown", "submit"]);
  assert.equal((page.match(/\bsubscribe\(/g) ?? []).length, 1);
  assert.match(page, /class="adm-fslot" data-wall-frames data-admin-frames/);
  assert.doesNotMatch(page, /\/api\/v2\/frames"|call\(/, "the frames' answer comes from frames/shared.js");
  assert.match(frames, /setFrames\(answer\)/);
  assert.match(frames, /card\.open \|\| card\.el\.closest\("\[data-admin-frames\]"\)/);
});

test("Photos (PIXD-148): the album and the left-out photos are a page of their own, not a row of the Displays sidebar", async () => {
  const photos = await readFile(new URL("../../web/js/pages/photos.js", import.meta.url), "utf8");
  const index = await readFile(new URL("../../web/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(page, /_house|HOUSE|paintHouse|data-admin-house/, "no House row or pane in the admin");
  // The page is a slot for the frames part, which shows its album card opened there.
  assert.match(photos, /<div class="ph-slot" data-wall-frames data-album-page><\/div>/);
  assert.match(frames, /Boolean\(root\?\.closest\("\[data-album-page\]"\)\)/, "the album card is open on the Photos page");
  assert.match(frames, /else if \(act === "show-again"\) await showAgain\(button\);/);
  // The route, the old House address, and the nav entry beside Displays.
  assert.match(router, /if \(first === "photos" \|\| \(first === "displays" && second === "_house"\)\) return \{ route: "photos", params: \{\}, nav: "photos" \};/);
  assert.match(index, /<a href="#\/displays" data-nav="displays">Displays<\/a\s*><a href="#\/photos" data-nav="photos">Photos<\/a/);
});

test("admin frames (Codex on #84): the frames part marks the admin's chosen card itself, after it draws its cards, so Photos → Displays shows the right frame's controls at once", () => {
  const render = frames.slice(frames.indexOf("function render() {"), frames.indexOf("\n}\n", frames.indexOf("function render() {")));
  assert.match(render, /paintCards\(now\);\s*tickText\(now\);[\s\S]*?const chosen = root\.closest\("\[data-admin-frame\]"\)\?\.getAttribute\("data-admin-frame"\) \?\? null;[\s\S]*?"data-admin-on", el\.getAttribute\("data-frame"\) === chosen \? "" : null\)/);
});

test("admin page: the router opens #/displays, and another display or tab updates the page in place", () => {
  assert.match(router, /if \(first === "displays"\) return \{ route: "displays"/);
  assert.match(router, /if \(current\.route === route && mounted\?\.update\) \{/);
  assert.match(page, /update\(params\) \{/);
});

test("admin page (PIXD-141): a pixel display's Shows carries its content's options (the control page's form) and says when an automation overrides the choice", () => {
  // The options: the control page's settings form, in its own host under the choices (the tab panel is redrawn).
  assert.match(page, /import \{ createSettingsForm, failedEnds, retryEnd \} from "\.\.\/components\/settings-form\.js";/);
  // A preview whose end failed is said in the pane, with Retry (Codex P2 on #79).
  assert.match(page, /else if \(act === "end-retry"\) retryEnd\(view, String\(target\.getAttribute\("data-scene"\) \?\? ""\), getSession\(\)\);/);
  assert.match(page, /<section class="adm-opts settings-host" aria-label="Options of what it shows" hidden><\/section>/);
  assert.match(page, /createSettingsForm\(host, \{ device: view\.name, session: getSession \}\)/);
  assert.match(page, /opts\.form\.setScene\(scene \|\| null,/);
  // Leaving ends what it previewed: another tab, display or life, a frame or House, the page.
  // Taken first, then ended: the render its end causes may close again (Codex P1 on #79).
  assert.match(page, /function closeOpts\(\) \{\s*if \(!opts\) return;[\s\S]*?const closing = opts;\s*opts = null;\s*void closing\.form\.end\(\);\s*closing\.form\.destroy\(\);/);
  assert.match(page, /if \(route\.tab !== "shows" \|\| \(opts && opts\.sig !== sig\)\) closeOpts\(\);/);
  assert.match(page, /if \(entry\?\.kind !== "pixel"\) closeOpts\(\);/);
  assert.match(page, /unmount\(\) \{\s*openings \+= 1;[\s\S]*?unsubscribe\?\.\(\);\s*unsubscribe = null;\s*closeOpts\(\);/);
  // PIXD-151: the router mounts the next page into the same root, so the admin's own listeners leave with it.
  for (const type of ["click", "change", "input", "keydown", "submit"])
    assert.match(page, new RegExp(`root\\?\\.removeEventListener\\("${type}", on[A-Z][a-z]+\\);`), `${type} is removed on unmount`);
  assert.doesNotMatch(page, /The options of a scene \(colours, times, sensors\) are on/, "no pointer to the control page for them any more");
  // The override: Return to your choice clears the scene overlay in the control page's restore slot.
  assert.match(page, /const key = deviceSlot\("restore", view\);[\s\S]*?request\("DELETE", `\/api\/v2\/devices\/\$\{encodeURIComponent\(name\)\}\/scene-overlay`/);
  assert.match(page, /else if \(act === "return"\) returnToChoice\(name\);/);
  assert.match(page, /\$\{nowHtml\(view, state\)\}<ul class="adm-choices"/);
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
  /** @type {any} */
  const img = { isImg: true, dataset: {}, hidden: true, parentElement: slot, ...attrs(own), get src() { return own.get("src") ?? ""; }, set src(value) { own.set("src", value); } };
  const setAttr = (/** @type {any} */ element, /** @type {string} */ name, /** @type {string|null} */ value) => (value === null ? element.removeAttribute(name) : element.setAttribute(name, value));
  const { paintThumb, onThumb } = runInNewContext(`${page.slice(start, end).replace("export function", "function")}\n({ paintThumb, onThumb })`, { HTMLImageElement: Img, Date: FakeDate, setAttr });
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
  // The frame went (or has no picture any more): no address, no image.
  paintThumb(img, "", world.now);
  assert.deepEqual(shown(), [true, "none", null]);
  // The list's rows use it, each picture says its own load and error, and the drawn frame has its rule.
  assert.match(page, /if \(img\) paintThumb\(img, frame \? frameThumb\(frame\) : "", Date\.now\(\)\);/);
  assert.match(page, /for \(const img of host\.querySelectorAll\("\.adm-thumb img"\)\) \{\s*img\.addEventListener\("load", onThumb\);\s*img\.addEventListener\("error", onThumb\);\s*\}/);
  assert.doesNotMatch(page, /img\.hidden = !src/);
  const css = await readFile(new URL("../../web/admin.css", import.meta.url), "utf8");
  assert.match(css, /\.adm-thumb\[data-pic="none"\]::before\{content:"";display:block;box-sizing:border-box;width:60px;height:44px;/);
  assert.match(css, /\.adm-thumb\[data-look="paper"\]\[data-pic="none"\]::before\{width:58px;border:4px solid #1c1c1e;border-radius:4px\}/);
});
