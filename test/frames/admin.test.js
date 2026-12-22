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

test("PIXD-201: an e-paper frame's picture address says how the frame hangs, so a turn asks for a new picture even with the old key", () => {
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
  data.render.frames.ink.next = { guid: "G2", previewKey: "k2" };
  assert.deepEqual([frameThumb(eink(0)), frameThumb(eink(270))], [`${at}photo=G2&r=k2&h=0`, `${at}photo=G2&r=k2&h=270`]);
  const open = (/** @type {number} */ buffer, /** @type {string} */ key) => ({ name: "op", type: "openpaper", capabilities: ["images"], settings: { orientation: "auto" }, effectiveOrientation: { buffer }, key });
  assert.deepEqual([frameThumb(open(0, "k")), frameThumb(open(90, "k")), frameThumb(open(90, ""))], ["/op.png?r=k&h=0", "/op.png?r=k&h=90", ""]);
  // The iPad's photo is upright whichever way it hangs: one address.
  const pad = (/** @type {number} */ orientation) => ({ name: "pad", type: "ipad", capabilities: ["commands"], settings: { orientation }, state: { photo: { id: "A1" } } });
  assert.deepEqual([frameThumb(pad(0)), frameThumb(pad(90))], Array(2).fill("/api/v2/frames/photos/A1.jpg?r=1"));
});

test("PIXD-201: a device is drawn once, in devices.css, for the sidebar and the card; the OpenPaper L is black wood, a white passe-partout and its panel, to scale", async () => {
  const [index, admin, card, devices] = await Promise.all([web("index.html"), web("admin.css"), web("frames/frames.css"), web("frames/devices.css")]);
  const at = (/** @type {string} */ href) => index.indexOf(`href="${href}"`);
  assert.ok(at("/frames/frames.css") > 0 && at("/frames/frames.css") < at("/frames/devices.css") && at("/frames/devices.css") < at("/admin.css"));
  // The chooser greys a hidden photo (PIXD-200): a photo, not a device.
  for (const [name, css] of Object.entries({ admin, card: card.replace(/^\.pp-tile\[data-hidden\].*$/m, "") })) assert.doesNotMatch(css, /\.dv-(?:body|screen)\{(?!border-radius)|\.dv-body::|grayscale/, `${name}: no second drawing`);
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
  // The markup: a pixel display's Brightness choice is the frames' segmented control, like every enum beside it.
  assert.match(page, /<div class="ch fs-seg" role="radiogroup" aria-labelledby="\$\{id\}-bri-l">/);
  assert.doesNotMatch(page, /<div class="ch" role="radiogroup"/);
  for (const act of ["bri-auto", "bri-fixed"]) assert.match(page, new RegExp(`<label class="ch-o"><input class="vh" type="radio" name="\\$\\{id\\}-bri" id="\\$\\{id\\}-${act}" value="\\w+" data-act="${act}"`), `${act} keeps its radio and its action`);
});

test("PIXD-191: the card pages share one rule each for the way back, a section's card and its heading line; a group's label and a row's label are the frames'", async () => {
  const [app, frames] = await Promise.all([web("app.css"), web("frames/frames.css")]);
  // Written once (they were written per page, and the heading note's alignment had begun to differ).
  for (const [rule, selector] of /** @type {const} */ ([
    [".crumb{display:inline-flex;", ":is(.p-device,.p-config,.p-raw) .crumb{"],
    [".sec{margin-top:16px;padding:20px 24px 22px;", ":is(.p-device,.p-config,.p-health) .sec{"],
    [".sec-h{display:flex;align-items:baseline;gap:16px;padding-bottom:10px;border-bottom:1px solid var(--line)}", ":is(.p-device,.p-config,.p-health) .sec-h{"],
    [".sec-h .t3{font-size:12px;margin-left:auto;text-align:right}", ":is(.p-device,.p-config,.p-health) .sec-h .t3{"],
  ])) {
    assert.equal(times(app, rule), 1, `${rule} is written once`);
    assert.ok(app.includes(selector), selector);
  }
  // … before the page blocks, so a page's own rule of equal weight still wins, and before Overlays, whose sections are no cards.
  const shared = app.indexOf(":is(.p-device,.p-config,.p-health) .sec{");
  for (const block of ["/* ---- Device (pixd-device-*) ---- */", "\n.p-overlays {", "\n.p-config {", "\n.p-health {"]) assert.ok(shared < app.indexOf(block) && app.includes(block), block);
  assert.match(app, /\.p-overlays \{[\s\S]*?\n {2}\.sec\{margin-top:28px\}/, "Overlays keeps its own sections");
  // A group's label: the frames' 12 px, strong, grey, for the scene settings' groups and the Control page's blocks.
  const label = "font-size:12px;line-height:18px;font-weight:600;color:var(--text-3)";
  assert.ok(app.includes(`:is(.p-device,.adm-opts) :is(.grp h3,.blk h3,.og-h){${label}}`));
  assert.match(frames, /\.fs-g legend\{padding:0;margin-bottom:2px;font-size:12px;line-height:18px;font-weight:600;color:var\(--text-3\)\}/);
  assert.match(frames, /\.fp-h\{font-size:12px;line-height:18px;font-weight:600;color:var\(--text-3\)\}/);
  assert.match(app, /\n {2}\.og-h\{margin:0 0 4px 12px\}/, "the Control page's group head keeps only its place");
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

test("PIXD-191: a scene setting that is on or off is the frames' switch drawn on its checkbox; a scene without settings shows no Save in either host of the form", async () => {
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
  // No settings: no Save and no line under the heading, on the Control page and under Shows alike.
  assert.ok(app.includes("\n.settings-host:not(:has(.fr)) .set-acts{display:none}\n.settings-host:not(:has(.fr)) .set-h{border-bottom:0;padding-bottom:0}"));
  assert.doesNotMatch(app, /\.p-device \.settings-host:not/);
  assert.match(page, /<section class="adm-opts settings-host" aria-label="Options of what it shows" hidden><\/section>/);
});

test("PIXD-191: the Display Admin's header is one anatomy for every display (name, hardware, status chips), holds at 980 px, and names what a display shows in the interface's face", async () => {
  const [admin, frames] = await Promise.all([web("admin.css"), web("frames/frames.css")]);
  // Status: chips for a pixel display as for a frame (it was a plain line), in the same slot with the same name.
  assert.equal(times(page, '<div class="p-frames adm-chips" role="group" aria-label="Status">'), 2, "the pixel pane and the frames' pane");
  assert.match(page, /<span class="chip\$\{status\.dot === "warn" \|\| status\.dot === "bad" \? ` \$\{status\.dot\}` : ""\}">\$\{dot\(status\.dot\)\}\$\{esc\(status\.label\)\}<\/span><span class="chip">Shows<span class="chip-d">\$\{esc\(entry\.content\)\}<\/span><\/span>/);
  assert.doesNotMatch(`${page}${admin}`, /adm-st\b/, "the plain status line and its rule are gone");
  for (const rule of [".chip{display:inline-flex;", ".chip > .chip-d{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}", ".chip.warn,.chip.warn .chip-d{color:var(--warn)}", ".chip.bad{background:var(--bad-tint)}"]) assert.ok(frames.includes(rule), rule);
  // Its glyph buttons are the app's 32 px squares.
  assert.match(admin, /\.adm-acts \.ib\{width:32px;padding:0\}/);
  assert.match(frames, /\.fb-sq\{flex:none;width:32px;padding:0\}/);
  // The name stands beside the preview only while it has 240 px there; on a phone the column is as before.
  assert.match(admin, /\.adm-head\{display:flex;flex-wrap:wrap;align-items:center;gap:20px 28px;padding-bottom:22px\}/);
  assert.match(admin, /\.adm-ht\{flex:1 1 240px;display:grid;gap:6px;min-width:0\}/);
  assert.match(admin, /@media \(max-width: 899px\)\{[\s\S]*?\n {2}\.adm-head\{flex-direction:column;flex-wrap:nowrap;align-items:flex-start;gap:16px\}\n {2}\.adm-ht\{flex:none\}/, "a column's flex-basis would be a height");
  // A scene's name is a name: the interface's face in the list of choices and in the sidebar, as on the Control page.
  assert.match(admin, /\.adm-choice-t b\{font-size:14px;line-height:20px;font-weight:600\}/);
  assert.match(admin, /\.adm-row-c\{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);
  for (const [, selector, body] of admin.matchAll(/(\.adm-(?:choice|row)[^{}]*)\{([^}]*)\}/g)) assert.doesNotMatch(body, /--mono/, selector);
  // The sidebar's rows are one height: a charging frame's bolt stands beside its percent.
  assert.match(admin, /\.adm-row-b\{display:inline-flex;align-items:center;gap:2px\}/);
  assert.match(page, /\$\{e\.charging \? icon\("bolt"\) : ""\}\$\{e\.battery\} %/);
  // The list of choices ends where the options' section begins with its own line.
  assert.match(admin, /\.adm-choices > li:last-child \.adm-choice\{border-bottom-color:transparent\}/);
  assert.match(admin, /\.adm-opts\{margin-top:22px;padding-top:16px;border-top:1px solid var\(--line\)\}/);
});

test("PIXD-191: every frame's pane holds between a phone and a wide window: the frame beside its panel, its caption under it, the settings across the pane", async () => {
  const frames = await web("frames/frames.css");
  const columns = "display:grid;grid-template-columns:184px minmax(0,360px);";
  // OpenPaper's arrangement (PIXD-190) now keeps the caption under the drawing: the row under it takes the panel's extra height.
  const paper = /@media \(min-width:901px\) and \(max-width:1320px\)\{([\s\S]*?)\n\}/.exec(frames)?.[1] ?? "";
  assert.ok(paper.includes(`.fx-card:has(.dv[data-kind="openpaper"]) .fc-device{${columns}column-gap:32px;justify-content:start;align-items:start;grid-template-rows:auto 1fr}`));
  // The other frames take the same arrangement where their settings column would be under about 370 px.
  const others = /@media \(min-width:901px\) and \(max-width:1199px\)\{([\s\S]*?)\n\}/.exec(frames)?.[1] ?? "";
  const card = '.adm-fslot .p-frames .fx-card:not(:has(.dv[data-kind="openpaper"]))';
  const item = '.adm-fslot .p-frames .fc-device > .dv:not([data-kind="openpaper"])';
  for (const rule of [
    `${card} .fc-body{grid-template-columns:minmax(0,1fr)}`,
    `${card} .fc-device{${columns}grid-template-rows:auto 1fr;column-gap:32px;justify-content:start;align-items:start}`,
    `${item}{grid-column:1;grid-row:1}`,
    `${item} ~ .dv-cap{grid-column:1;grid-row:2}`,
    `${item} ~ .fp{grid-column:2;grid-row:1 / span 2;margin-top:0}`,
    `${item} ~ :is(.fc-facts,.fp-admin){grid-column:1 / -1}`,
  ]) assert.ok(others.includes(rule), rule);
  // The two ranges meet the phone's rule below and leave the two-column pane above; neither forces anything.
  assert.match(frames, /@media \(max-width:900px\)\{\s*\.fc-body\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(frames, /\.fc-body\{grid-area:body;display:grid;grid-template-columns:320px minmax\(0,1fr\);gap:28px 48px;/);
  assert.doesNotMatch(`${paper}${others}`, /!important|\border\s*:/);
  // 320 px of drawing, 48 px between, the pane's 56 px, the sidebar's 344 px and the page's 64 px leave the settings
  // the window less 832 px: 368 px at the first width that keeps two columns, 148 px at 980 px before this rule.
  assert.deepEqual([1200 - 832, 980 - 832], [368, 148]);
});

test("PIXD-191: small things said once: a title's sentence on its baseline, a link inside a sentence, Photos without room for a button it hides", async () => {
  const [app, admin, config] = await Promise.all([web("app.css"), web("admin.css"), web("js/pages/config.js")]);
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
  // Photos hides the album's Details button, so nothing is kept free for it there.
  assert.match(admin, /\.ph-slot\[data-album-page\] \.p-frames \.fa-toggle\{display:none\}/);
  assert.ok(admin.includes(".ph-slot[data-album-page] .p-frames .fx-album[data-open] :is(.fa-top,.fa-side-h){padding-right:0}"));
  // … and it comes after the frames' stylesheet, whose strongest rule for that room weighs the same.
  const index = await web("index.html");
  assert.ok(index.indexOf('href="/frames/frames.css"') < index.indexOf('href="/admin.css"'));
});
