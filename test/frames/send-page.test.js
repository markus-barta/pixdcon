/** PIXD-174: the page's "Send a photo". The page's own code (send.js, the crop row of crops.js, api.js, and frames.js's
 * requests, run from its source) against the real in-process server, in a document just large enough for it. Not
 * tested here: what it looks like. Every picture is synthetic. */
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import sharp from "sharp";
import { MAX_SENT_BYTES } from "../../src/frames/sent-photos.js";
import { waitFor } from "../helpers/harness.js";
import { stack } from "../helpers/openpaper-stack.js";

/** @typedef {Awaited<ReturnType<typeof stack>>} Stack */

// --- the document --------------------------------------------------------------------------------------------

const VOID = new Set(["img", "input", "br"]);
const unescape = (/** @type {string} */ s) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");

/** An element with attributes, children, listeners (capture, target, bubble) and the selectors the dialog uses. */
class El {
  /** @param {string} tag */
  constructor(tag) {
    this.tag = tag;
    /** @type {Map<string, string>} */ this.attrs = new Map();
    /** @type {Array<El|string>} */ this.nodes = [];
    /** @type {El|null} */ this.parent = null;
    /** @type {Array<{type: string, run: (event: any) => unknown, capture: boolean}>} */ this.listeners = [];
    /** @type {any} */ this.files = [];
    this.open = false;
    this.focused = 0;
    /** @type {Record<string, string>} */
    this.style = {};
    this.dataset = new Proxy(/** @type {Record<string, string>} */ ({}), {
      get: (_, key) => this.attrs.get(`data-${String(key)}`),
      set: (_, key, value) => Boolean(this.attrs.set(`data-${String(key)}`, String(value))),
    });
    const names = () => (this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (/** @type {string} */ name) => names().includes(name),
      toggle: (/** @type {string} */ name, /** @type {boolean} */ on) =>
        this.attrs.set("class", [...names().filter((one) => one !== name), ...(on ? [name] : [])].join(" ")),
    };
    for (const name of ["hidden", "disabled"])
      Object.defineProperty(this, name, { get: () => this.attrs.has(name), set: (on) => { this.toggleAttribute(name, on); } });
    for (const [name, attr] of [["className", "class"], ["type", "type"], ["src", "src"], ["alt", "alt"]])
      Object.defineProperty(this, name, { get: () => this.attrs.get(attr) ?? "", set: (value) => { this.attrs.set(attr, String(value)); } });
    if (tag !== "select") this.value = "";
    else
      Object.defineProperty(this, "value", {
        get: () => (this.options.find((option) => option.attrs.has("selected")) ?? this.options[0])?.attrs.get("value"),
        set: (value) => { for (const option of this.options) option.toggleAttribute("selected", option.attrs.get("value") === value); },
      });
  }
  get options() { return this.querySelectorAll("option"); }
  get content() { return { firstElementChild: this.nodes.find((node) => node instanceof El) }; }
  get isConnected() { return this.parent !== null; }
  set innerHTML(/** @type {string} */ html) {
    this.nodes = [];
    /** @type {El} */ let at = this;
    for (const [, close, tag, attrs, self, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
      if (text !== undefined) at.nodes.push(unescape(text));
      else if (close) {
        assert.equal(at.tag, tag, `</${tag}> closes <${at.tag}>`);
        at = /** @type {El} */ (at.parent);
      } else {
        const child = new El(tag);
        for (const [, name, value] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) child.attrs.set(name, unescape(value ?? ""));
        at.append(child);
        if (!self && !VOID.has(tag)) at = child;
      }
    }
    assert.equal(at, this, `<${at.tag}> is closed`);
  }
  get textContent() { return this.nodes.map((/** @type {any} */ node) => node.textContent ?? node).join(""); }
  set textContent(text) { this.nodes = text ? [text] : []; }
  append(/** @type {El} */ child) { this.nodes.push(child); child.parent = this; }
  replaceChildren(/** @type {El[]} */ ...children) { this.nodes = []; children.forEach((child) => this.append(child)); }
  remove() { if (this.parent) this.parent.nodes = this.parent.nodes.filter((node) => node !== this); this.parent = null; }
  getAttribute(/** @type {string} */ name) { return this.attrs.get(name) ?? null; }
  hasAttribute(/** @type {string} */ name) { return this.attrs.has(name); }
  setAttribute(/** @type {string} */ name, /** @type {string} */ value) { this.attrs.set(name, value); }
  removeAttribute(/** @type {string} */ name) { this.attrs.delete(name); }
  toggleAttribute(/** @type {string} */ name, /** @type {boolean} */ on) { if (on) this.attrs.set(name, ""); else this.attrs.delete(name); }
  /** @param {string} selector one compound, e.g. button.btn[data-send="go"]:not([hidden]) @returns {boolean} */
  is(selector) {
    const [, not] = /:not\((.+)\)$/.exec(selector) ?? [];
    if (not && this.is(not)) return false;
    return [...selector.replace(/:not\(.+\)$/, "").matchAll(/^[a-z]+|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([all, cls, attr, value]) =>
      cls ? this.classList.contains(cls) : attr ? this.attrs.has(attr) && (value === undefined || this.attrs.get(attr) === value) : this.tag === all);
  }
  matches(/** @type {string} */ selector) {
    const compounds = selector.split(" ");
    if (!this.is(/** @type {string} */ (compounds.pop()))) return false;
    for (let up = this.parent; up && compounds.length; up = up.parent) if (up.is(/** @type {string} */ (compounds.at(-1)))) compounds.pop();
    return compounds.length === 0;
  }
  /** @returns {El|null} */
  closest(/** @type {string} */ selector) { return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null); }
  contains(/** @type {any} */ other) { for (let at = other; at; at = at.parent) if (at === this) return true; return false; }
  /** @returns {El[]} */
  querySelectorAll(/** @type {string} */ selector) {
    return this.nodes.flatMap((node) => (node instanceof El ? [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)] : []));
  }
  /** @returns {any} */
  querySelector(/** @type {string} */ selector) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(/** @type {string} */ type, /** @type {any} */ run, capture = false) { this.listeners.push({ type, run, capture }); }
  /** @param {string} type @param {object} [init] @param {boolean} [bubbles] settles when every listener has */
  async fire(type, init = {}, bubbles = true) {
    // As a browser: nothing in an inert part is pressed.
    if (type === "click" && this.closest("[inert]")) return { prevented: false };
    const event = { type, target: this, prevented: false, preventDefault() { event.prevented = true; }, ...init };
    /** @type {El[]} */
    const path = [];
    for (let at = /** @type {El|null} */ (this); at; at = at.parent) path.push(at);
    const runs = [];
    for (const el of [...path].reverse()) for (const one of el.listeners) if (one.type === type && one.capture) runs.push(one.run(event));
    for (const el of path) for (const one of el.listeners) if (one.type === type && !one.capture && (bubbles || el === this)) runs.push(one.run(event));
    await Promise.all(runs);
    return event;
  }
  focus() { this.focused++; }
  click() { this.clicked = true; }
  showModal() { this.open = true; }
  close() { if (this.open) { this.open = false; void this.fire("close", {}, false); } }
}
const of = (/** @type {string} */ tag) => class { static [Symbol.hasInstance](/** @type {any} */ v) { return v instanceof El && v.tag === tag; } };
Object.assign(globalThis, {
  document: { createElement: (/** @type {string} */ tag) => new El(tag) },
  Element: El, Node: El, HTMLInputElement: of("input"), HTMLSelectElement: of("select"),
});

/** @type {any} */ const { closeSend, MAX_SENT_MB, openSend, sendHtml, updateSend } = await import(new URL("../../web/frames/send.js", import.meta.url).href);
/** @type {any} */ const api = await import(new URL("../../web/frames/api.js", import.meta.url).href);
/** @type {any} */ const parts = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */ const renders = await import(new URL("../../web/frames/renders.js", import.meta.url).href);
/** @type {any} */ const paper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
const framesSource = await readFile(new URL("../../web/frames/frames.js", import.meta.url), "utf8");

/** @param {string} name @returns {string} the source of a top-level function of frames.js */
function functionSource(name) {
  const start = framesSource.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `function ${name}`);
  return framesSource.slice(start, framesSource.indexOf("\n}\n", start) + 2);
}

/** Whether the page has a function of that name (so that these tests run against a page before one was added, and
 * fail there on what that page does). @param {string} name */
const inPage = (name) => new RegExp(`^(?:async )?function ${name}\\(`, "m").test(framesSource);

const jpeg = (/** @type {string} */ background = "#d02020") => sharp({ create: { width: 90, height: 40, channels: 3, background } }).jpeg().toBuffer();
/** @param {Stack} s */
const view = async (s) => (await s.call("GET", "/api/v2/frames")).body;
/** @param {Stack} s */
const files = async (s) => {
  await Promise.all(s.frames().sent.deleting);
  return readdir(join(s.dir, "sent")).catch(() => []);
};

/**
 * The page on an OpenPaper frame that shows photo a: its requests go to the server, and are listed.
 *
 * @param {import("node:test").TestContext} t @param {Record<string, unknown>} [settings]
 * @param {Partial<import("../../src/frames/sent-photos.js").SentPolicy>} [policy]
 */
async function page(t, settings = {}, policy = {}) {
  const s = await stack(t, undefined, undefined, true, policy);
  await s.patch({ interval_min: 30, night: null, fit: "smart", ...settings });
  await s.device.wake();
  const real = globalThis.fetch;
  /** @type {Array<{line: string, type: string|null, bytes: number}>} */
  const requests = [];
  /** What a request waits for before it goes out. @type {(line: string) => Promise<void>|void} */
  let hold = () => {};
  /** What happens to its answer. @type {(line: string, response: Response) => Promise<void>|void} */
  let answered = () => {};
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (!String(url).startsWith("/")) return real(url, init);
    const line = `${init.method} ${url}`;
    requests.push({ line, type: init.headers["Content-Type"] ?? null, bytes: init.body?.size ?? 0 });
    await hold(line);
    const response = await real(s.base() + url, init);
    await answered(line, response);
    return response;
  });
  t.after(() => {
    closeSend();
    globalThis.fetch = real;
  });
  const overview = await view(s);
  /** @type {any} */
  const card = { frame: overview.clients[0], picking: false, removing: false, cmdNote: null, looks: new Map(), el: new El("article") };
  const context = {
    call: api.call, reason: api.reason, data: overview, cards: new Map([["paper", card]]), Date, Error,
    openSend, paintPicker() {}, say() {}, updates: 0, updateCard: () => context.updates++,
    lookOf: (/** @type {string} */ look) => ({ name: look }),
    // What refresh() counts and paints, and how soon it is asked again.
    asked: 0, answered: 0, told: 0, asking: 0, lastAskedAt: 0, lastAnswerAt: 0, loadError: "", setFrames() {},
    render: () => { card.frame = context.data.clients[0]; updateSend?.(card.frame); }, POLL_BUSY_MS: 5, setTimeout, Promise,
    /** @type {() => Promise<boolean>} the page's own */ refresh: async () => false,
  };
  const run = runInNewContext(["refresh", "sendPhotoLook", "savePhotoLook", "lookField", "openSendFor", "settle", "sendPhoto", "removeSent", "atPictureOf", "removeDrawn"].filter(inPage).map(functionSource).join("\n") + "\n({ openSendFor, removeDrawn })", context);
  const open = () => {
    run.openSendFor(card);
    return /** @type {El} */ (card.el.querySelector("dialog"));
  };
  const file = async (/** @type {string} */ background = "#d02020") => new Blob([new Uint8Array(await jpeg(background))]);
  return {
    s, card, context, requests, run, open, file,
    hold: (/** @type {typeof hold} */ next) => (hold = next),
    answered: (/** @type {typeof answered} */ next) => (answered = next),
    // Not the page's look at how everything stands.
    lines: () => requests.filter(({ line }) => line !== OVERVIEW).map(({ line }) => line.replace("/api/v2/frames/clients/paper", "").replace(/sent-[0-9a-f]{32}/g, "ID")),
    guid: () => s.frames().clients.get("paper").sent?.at(-1)?.guid ?? "",
  };
}
const OVERVIEW = "GET /api/v2/frames";
const status = (/** @type {El} */ dialog) => dialog.querySelector(".pp-pick").textContent;
const button = (/** @type {El} */ dialog, /** @type {string} */ act) => dialog.querySelector(`[data-send="${act}"]`);
const press = (/** @type {El} */ dialog, /** @type {string} */ act) => button(dialog, act).fire("click");
/** Pick a file with the file field. @param {El} dialog @param {Blob} blob */
const pick = (dialog, blob) => {
  const input = dialog.querySelector("input");
  input.files = [blob];
  return input.fire("change");
};
/** @param {El} dialog @param {string} type @param {Blob[]} dropped */
const drag = (dialog, type, dropped = []) => dialog.fire(type, { dataTransfer: { files: dropped }, relatedTarget: null });

// --- the dialog ----------------------------------------------------------------------------------------------

test("send a photo: Auto follows a turn while the dialog is open and ignores the earlier preview (PIXD-202)", async (t) => {
  const p = await page(t, { orientation: "auto" });
  const dialog = p.open();
  const device = dialog.querySelector(".dv");
  const picture = () => dialog.querySelector(".dv-screen img");
  await pick(dialog, await p.file());
  const crop = dialog.querySelector(".sp-crop");
  assert.equal(crop.querySelector("b").textContent, "Crop · 1600 × 1200");
  const earlier = picture();
  await earlier.fire("load", {}, false);
  assert.deepEqual([device.dataset.rot, device.dataset.state], ["90", "ready"]);
  await p.s.clock.advance(60_000);
  await p.s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } });
  const stale = await fetch(p.s.base() + earlier.src);
  assert.equal(stale.status, 409);
  assert.partialDeepStrictEqual(await stale.json(), { code: "turned" });
  await p.context.refresh();
  assert.deepEqual([device.dataset.rot, device.dataset.state], ["0", "loading"]);
  await waitFor(picture);
  assert.equal(crop.querySelector("b").textContent, "Crop · 1200 × 1600");
  const latest = picture();
  assert.notEqual(latest, earlier);
  assert.match(latest.src, /&h=0&r=2$/);
  await earlier.fire("load", {}, false);
  assert.equal(device.dataset.state, "loading");
  assert.equal((await fetch(p.s.base() + latest.src)).status, 200);
  await latest.fire("load", {}, false);
  await p.context.refresh();
  assert.equal(picture(), latest, "no new preview without another turn");
  assert.equal(device.dataset.state, "ready");
  await crop.querySelector('[data-crop="edit"]').fire("click");
  await crop.querySelector('[data-crop="save"]').fire("click");
  assert.ok(crop.querySelector('[data-crop="reset"]'), "the new shape saves without a conflict");
  await crop.querySelector('[data-crop="edit"]').fire("click");
  const editing = crop.querySelector(".sc-row.editing");
  assert.ok(editing);
  await p.s.clock.advance(60_000);
  await p.s.device.wake({ headers: { "X-OpenPaper-Orientation": "2" } });
  await p.context.refresh();
  assert.notEqual(device.dataset.rot, "0");
  assert.equal(crop.querySelector(".sc-row.editing"), editing);
  assert.match(picture().src, new RegExp(`&h=${device.dataset.rot}&`));
  await crop.querySelector('[data-crop="cancel"]').fire("click");
  await waitFor(picture);
  assert.equal(crop.querySelector("b").textContent, "Crop · 1600 × 1200");
});

test("send a photo: a crop answer from before a turn cannot replace the new row (PIXD-202)", async (t) => {
  const p = await page(t, { orientation: "auto" });
  const dialog = p.open();
  const old = Promise.withResolvers();
  let held = false;
  p.answered((line) => {
    if (held || !line.includes("/crops/")) return;
    held = true;
    return old.promise;
  });
  const picking = pick(dialog, await p.file());
  await waitFor(() => held);
  await p.s.clock.advance(60_000);
  await p.s.device.wake({ headers: { "X-OpenPaper-Orientation": "1" } });
  await p.context.refresh();
  old.resolve(undefined);
  await picking;
  await waitFor(() => dialog.querySelector(".dv-screen img"));
  assert.equal(dialog.querySelector(".sp-crop b").textContent, "Crop · 1200 × 1600");
});

test("send a photo: a crop PUT held across a turn settles on success or 409 and Cancel (PIXD-198)", async (t) => {
  const p = await page(t, { orientation: "auto" });
  const dialog = p.open();
  await pick(dialog, await p.file());
  const crop = dialog.querySelector(".sp-crop");
  const act = (/** @type {string} */ name) => crop.querySelector(`[data-crop="${name}"]`).fire("click");
  const canSend = () => button(dialog, "go").getAttribute("aria-disabled");
  const stored = () => p.s.frames().clients.get("paper").crops;
  for (const { orientation, rotation, shape, reply } of [
    { orientation: "1", rotation: "0", shape: "1200 × 1600", reply: 200 },
    { orientation: "2", rotation: "90", shape: "1600 × 1200", reply: 409 },
  ]) {
    const release = Promise.withResolvers();
    let held = false;
    let received;
    const put = `PUT /api/v2/frames/clients/paper/crops/${p.guid()}`;
    p.hold((line) => {
      if (line !== put || reply !== 409) return;
      held = true;
      return release.promise;
    });
    p.answered((line, response) => {
      if (line !== put) return;
      received = response.status;
      if (reply !== 200) return;
      held = true;
      return release.promise;
    });
    const before = structuredClone(stored());
    await act("edit");
    const editing = crop.querySelector(".sc-row.editing");
    const saving = act("save");
    try {
      await waitFor(() => held, "crop PUT held across the turn");
      await p.s.clock.advance(60_000);
      await p.s.device.wake({ headers: { "X-OpenPaper-Orientation": orientation } });
      await p.context.refresh();
      assert.equal(crop.querySelector(".sc-row.editing"), editing);
      assert.equal(canSend(), "true");
      assert.match(dialog.querySelector(".dv-screen img").src, new RegExp(`&h=${rotation}&`));
    } finally {
      release.resolve(undefined);
    }
    await saving;
    assert.equal(received, reply);
    if (reply === 409) {
      assert.deepEqual(stored(), before);
      assert.equal(crop.querySelector(".sc-row.editing"), editing);
      assert.equal(canSend(), "true");
      assert.match(status(dialog), /^The crop was not saved: Photo or frame shape changed/);
      await act("cancel");
    } else {
      assert.equal(Object.keys(stored() ?? {}).length, 1, "the old shape's crop was saved");
    }
    await waitFor(() => crop.querySelector("b")?.textContent === `Crop · ${shape}`, "crop row for the current turn");
    assert.deepEqual([canSend(), status(dialog), crop.querySelector(".sc-row.editing")], [null, "", null]);
    assert.equal(Boolean(crop.querySelector('[data-crop="reset"]')), reply === 409, "only the landscape crop is manual");
  }
  assert.deepEqual(p.lines().filter((line) => line.startsWith("PUT")), ["PUT /crops/ID", "PUT /crops/ID"]);
});

test("send a photo: pick, crop, look, preview, Send; the frame gets it at its next fetch and the page says so as for any choice", async (t) => {
  const p = await page(t);
  const dialog = p.open();
  assert.equal(dialog.open, true);
  assert.deepEqual([dialog.querySelector(".sp-pick").hidden, dialog.querySelector(".sp-edit").hidden, button(dialog, "other").hidden], [false, true, true]);
  assert.equal(button(dialog, "go").getAttribute("aria-disabled"), "true", "nothing to send yet");
  assert.equal(dialog.querySelector(".sp-look-s").disabled, true);
  assert.equal(dialog.querySelector(".sp-last"), null, "nothing was sent before");
  await press(dialog, "go");
  assert.deepEqual(p.lines(), []);

  // The file goes as its bytes alone; then its crop, and after that its preview (one address each).
  const blob = await p.file();
  await pick(dialog, blob);
  assert.deepEqual(p.lines(), ["POST /photos", "GET /crops/ID"]);
  assert.deepEqual([p.requests[0].type, p.requests[0].bytes], ["application/octet-stream", blob.size]);
  const guid = p.guid();
  const crop = dialog.querySelector(".sp-crop");
  assert.match(crop.querySelector("b").textContent, /^Crop · 1200 × 1600$/);
  assert.match(crop.querySelector("img").src, new RegExp(`^/api/v2/frames/photos/${guid}\\.jpg\\?`));
  const img = dialog.querySelector(".dv-screen img");
  assert.equal(img.src, `/api/v2/frames/clients/paper/preview.png?photo=${guid}&h=0&r=1`);
  assert.deepEqual([dialog.querySelector(".dv").dataset.state, dialog.querySelector(".dv-empty").textContent], ["loading", "Rendering the preview…"]);
  const png = await fetch(p.s.base() + img.src);
  assert.deepEqual([png.status, png.headers.get("content-type")], [200, "image/png"]);
  await img.fire("load", {}, false);
  assert.equal(dialog.querySelector(".dv").dataset.state, "ready");
  assert.deepEqual([dialog.querySelector(".sp-pick").hidden, dialog.querySelector(".sp-edit").hidden, button(dialog, "go").getAttribute("aria-disabled")], [true, false, null]);

  // A crop that is not saved holds Send back; saved, it brings a new preview.
  await crop.querySelector('[data-crop="edit"]').fire("click");
  await press(dialog, "go");
  assert.equal(status(dialog), "Save the crop or cancel it first");
  await crop.querySelector('[data-crop="save"]').fire("click");
  assert.deepEqual(Object.keys(p.s.frames().clients.get("paper").crops ?? {}).map((slot) => slot.split("/")[0]), [guid], "saved for this photo on this frame");
  assert.match(dialog.querySelector(".dv-screen img").src, /&r=2$/);

  // Its own look, with the chooser's request; the field says what the frame's is.
  const look = dialog.querySelector(".sp-look-s");
  assert.deepEqual([look.disabled, look.options[0].textContent], [false, `As the frame: ${p.card.frame.settings.look}`]);
  const other = look.options.map((/** @type {El} */ option) => option.getAttribute("value")).find((/** @type {string} */ value) => value && value !== p.card.frame.settings.look);
  look.value = other;
  await look.fire("change");
  assert.equal(p.s.frames().clients.get("paper").photoLooks?.[guid], other);
  assert.equal(p.card.frame.photoLooks[guid], other);
  assert.match(dialog.querySelector(".dv-screen img").src, /&r=3$/);
  // An earlier preview that comes late says nothing about the one in the page.
  await img.fire("error", {}, false);
  assert.equal(dialog.querySelector(".dv").dataset.state, "loading");
  assert.equal(p.s.current()?.guid, "a", "the frame has nothing of it yet");
  assert.deepEqual((await view(p.s)).clients[0].pictureActions.filter((/** @type {any} */ one) => one.status === "pending"), []);

  await press(dialog, "go");
  assert.deepEqual([dialog.open, dialog.isConnected, p.card.picking], [false, false, false]);
  assert.equal(p.lines().some((line) => line.startsWith("DELETE")), false, "what was sent is no draft to delete");
  assert.equal(p.context.data.render.frames.paper.next.guid, guid);
  assert.ok(p.context.updates > 0);
  const looks = p.context.data.types.openpaper.looks;
  const caption = () => renders.paperCaptionHtml(p.card.frame, p.context.data.render.frames.paper, { looks, total: 2, now: p.s.clock.now() });
  const upNext = () => renders.paperNext(p.card.frame, p.context.data.render.frames.paper, { looks, total: 2, now: p.s.clock.now() });
  // It is what comes next, said beside the frame's picture as for any photo chosen to come (PIXD-219); under the
  // picture is still what the frame has. Remove stands on the line that names the photo, not where the words about
  // its look may leave no room for it.
  assert.match(upNext().html, new RegExp(`^<span class="cap-act"><span><b>Chosen photo</b> · sent photo</span><button class="link" type="button" data-act="sent-remove" data-name="paper" data-guid="${guid}">Remove</button></span><span class="cap-act">`));
  assert.deepEqual([upNext().at, upNext().photo?.guid], ["fetch", guid]);
  assert.doesNotMatch(caption(), /sent photo|sent-remove/);
  assert.match(paper.openPaperStatusHtml(p.card.frame, p.s.clock.now()), /Sent photo/);
  const action = () => p.card.frame.pictureActions.find((/** @type {any} */ one) => one.kind === "Sent photo").status;
  assert.equal(action(), "pending");
  await p.s.device.wake({ wake: "button" });
  await p.context.refresh();
  assert.equal(p.s.current()?.guid, guid);
  assert.equal(action(), "sent");
  // The frame fetched it: it was sent to the frame (PIXD-219 r2: "on the frame now" once the frame has confirmed
  // it, which it does by naming it at a later fetch).
  assert.deepEqual([p.card.frame.handed.guid, p.card.frame.handed.sent, p.card.frame.handed.confirmedAt], [guid, true, null]);
  assert.match(caption(), /^<span class="cap-act"><span><b>Sent to the frame<\/b> · sent photo<\/span><button [^>]*data-act="sent-remove"[^>]*>Remove<\/button><\/span><span/);
  assert.equal(caption().match(/data-act="sent-remove"/g)?.length, 1);
  assert.doesNotMatch(upNext().html, /sent-remove/, "said once: the frame has it now, it is no longer to come");
});

test("send a photo: dropped anywhere on the dialog; not two at once, nothing too large, and why pixdcon refused one", async (t) => {
  const p = await page(t);
  const dialog = p.open();
  assert.equal(MAX_SENT_MB * 1024 ** 2, MAX_SENT_BYTES, "the page's limit is the server's");
  const over = await drag(dialog, "dragover");
  assert.deepEqual([over.prevented, dialog.hasAttribute("data-drop")], [true, true]);
  await dialog.fire("dragleave", { relatedTarget: dialog.querySelector(".sp-drop") });
  assert.equal(dialog.hasAttribute("data-drop"), true, "still over the dialog");
  await drag(dialog, "dragleave");
  assert.equal(dialog.hasAttribute("data-drop"), false);
  await drag(dialog, "drop", [await p.file(), await p.file()]);
  assert.equal(status(dialog), "One photo at a time");
  await drag(dialog, "drop", [/** @type {any} */ ({ size: MAX_SENT_BYTES + 1 })]);
  assert.equal(status(dialog), "The photo is larger than 32 MB");
  await drag(dialog, "drop");
  assert.deepEqual(p.lines(), [], "none of these was sent anywhere");
  const wrong = await drag(dialog, "drop", [new Blob(["not a picture"])]);
  assert.equal(wrong.prevented, true, "the browser does not open the file");
  assert.equal(status(dialog), "Not uploaded: Send a JPEG, PNG or WebP photo.");
  assert.equal(dialog.querySelector(".pp-pick").classList.contains("bad"), true);
  assert.equal(dialog.querySelector(".sp-pick").hidden, false, "another can be picked");
  // A good one, then another in its place: the dialog lets go of the one before.
  await drag(dialog, "drop", [await p.file()]);
  const first = p.guid();
  assert.equal(dialog.querySelector(".sp-edit").hidden, false);
  await press(dialog, "other");
  assert.equal(dialog.querySelector("input").clicked, true);
  await pick(dialog, await p.file("#20d040"));
  assert.notEqual(p.guid(), first);
  assert.match(dialog.querySelector(".dv-screen img").src, new RegExp(p.guid()));
  await waitFor(() => p.s.frames().clients.get("paper").sent?.length === 1);
  assert.notEqual(p.guid(), first);
  assert.deepEqual(await files(p.s), [`${p.guid()}.jpg`]);
});

test("send a photo: closed without Send the draft is deleted, also when its upload ends later; nothing else is taken while one runs", async (t) => {
  const p = await page(t);
  let dialog = p.open();
  await pick(dialog, await p.file());
  assert.equal((await files(p.s)).length, 1);
  await press(dialog, "close");
  await waitFor(() => !p.s.frames().clients.get("paper").sent?.length, "the draft is gone");
  assert.deepEqual([await files(p.s), dialog.isConnected], [[], false]);
  assert.equal((await view(p.s)).render.frames.paper.next, null);

  // Closed while the bytes are on their way: the upload stops.
  dialog = p.open();
  /** @type {() => void} */ let go = () => {};
  p.hold((line) => (line.startsWith("POST") && line.endsWith("/photos") ? new Promise((done) => (go = done)) : undefined));
  const blob = await p.file();
  const running = pick(dialog, blob);
  assert.equal(status(dialog), "Uploading…");
  assert.equal(dialog.querySelector("input").disabled, true);
  const before = p.requests.length;
  await drag(dialog, "drop", [blob]);
  assert.equal(p.requests.length, before, "one at a time");
  closeSend(); // as when the page is left
  go();
  await running;
  assert.deepEqual([await files(p.s), p.s.frames().clients.get("paper").sent ?? []], [[], []]);
  assert.equal(p.requests.length, before, "nothing was kept, so nothing is deleted");

  // Send runs when the dialog is closed (Escape): the photo is the frame's, and stays.
  p.hold(() => {});
  dialog = p.open();
  await pick(dialog, blob);
  p.hold((line) => (line.endsWith("/next") ? new Promise((done) => (go = done)) : undefined));
  const sending = press(dialog, "go");
  assert.equal(status(dialog), "Sending…");
  dialog.close();
  go();
  await sending;
  assert.equal(p.context.data.render.frames.paper.next.guid, p.guid());
  assert.equal((await files(p.s)).length, 1);
  assert.equal(p.lines().filter((line) => line.startsWith("DELETE")).length, 1, "only the first draft was deleted");
});

test("send a photo: the last one can be used again or removed; Remove under the picture; one request about the picture at a time", async (t) => {
  const p = await page(t);
  let dialog = p.open();
  await pick(dialog, await p.file());
  await press(dialog, "go");
  const guid = p.guid();
  await p.s.call("PATCH", `/api/v2/frames/clients/paper/photos/${guid}/look`, { look: "vivid" });
  await p.context.refresh();
  dialog = p.open();
  assert.match(dialog.querySelector(".sp-last").textContent, /^Last sent photo · .+ ago/);
  await press(dialog, "again");
  // A draft of its own, with the look it was sent with: what is changed here is not changed on the frame's photo.
  const copy = p.guid();
  assert.notEqual(copy, guid);
  assert.match(dialog.querySelector(".dv-screen img").src, new RegExp(copy));
  assert.equal(dialog.querySelector(".sp-look-s").value, "vivid");
  const actions = (await view(p.s)).clients[0].pictureActions;
  dialog.querySelector(".sp-look-s").value = "natural";
  await dialog.querySelector(".sp-look-s").fire("change");
  assert.deepEqual((await view(p.s)).clients[0].photoLooks, { [guid]: "vivid", [copy]: "natural" });
  assert.deepEqual((await view(p.s)).clients[0].pictureActions, actions);
  // Another choice about this frame's picture runs: this one is not sent, says so, and can be sent after it.
  p.card.picking = true;
  await press(dialog, "go");
  assert.equal(status(dialog), "Not sent: another request about this frame's picture is still running");
  await p.run.removeDrawn(p.card, guid);
  assert.equal(p.s.frames().clients.get("paper").sent?.length, 2);
  p.card.picking = false;
  dialog.close();
  await waitFor(() => p.s.frames().clients.get("paper").sent?.length === 1, "the draft is gone");
  assert.equal(p.guid(), guid, "and the one that was sent is there");

  dialog = p.open();
  await press(dialog, "remove");
  assert.deepEqual([dialog.querySelector(".sp-last"), status(dialog), dialog.open], [null, "", true]);
  assert.deepEqual([await files(p.s), p.context.data.render.frames.paper.next], [[], null]);
  await pick(dialog, await p.file());
  await press(dialog, "go");
  await p.run.removeDrawn(p.card, p.guid());
  assert.deepEqual([await files(p.s), p.card.cmdNote.text, p.context.data.render.frames.paper.next], [[], "Sent photo removed", null]);
  assert.equal(Object.hasOwn(p.card.cmdNote, "at"), false, "asked for beside \"Up next\": said in the Picture group, on the same tab");
  // Gone already (removed on another page): it is not there, which is what was wanted.
  p.card.cmdNote = null;
  await p.run.removeDrawn(p.card, guid);
  assert.deepEqual([p.card.cmdNote.text, p.card.cmdNote.tone], ["Sent photo removed", "ok"]);
  // PIXD-219 r3 (4): Remove under the frame's own picture (the caption's, which every tab shows): how it went is
  // said under that picture, whether it went through, was refused, or left something to say.
  const underPicture = { closest: (/** @type {string} */ selector) => (selector === ".fc-device" ? {} : null) };
  p.card.cmdNote = null;
  await p.run.removeDrawn(p.card, guid, underPicture);
  assert.deepEqual([p.card.cmdNote.text, p.card.cmdNote.tone, p.card.cmdNote.at], ["Sent photo removed", "ok", "picture"]);
  p.card.picking = true;
  p.card.cmdNote = null;
  await p.run.removeDrawn(p.card, guid, underPicture);
  assert.equal(p.card.cmdNote, null, "one request about the picture at a time: this one is not sent");
  p.card.picking = false;
  dialog = p.open();
  await pick(dialog, await p.file());
  await press(dialog, "go");
  dialog.close();
  const store = p.s.frames().clients;
  const save = store.save.bind(store);
  store.save = async () => { throw new Error("synthetic full disk"); };
  t.after(() => void (store.save = save));
  await p.run.removeDrawn(p.card, p.guid(), underPicture);
  store.save = save;
  assert.deepEqual([p.card.cmdNote.tone, p.card.cmdNote.at], ["bad", "picture"]);
  assert.match(p.card.cmdNote.text, /could not write it to disk yet/, "what is left to say is said there too");
});

test("send a photo: Send waits until the look and the crop are saved; one that was not is said until it is", async (t) => {
  const p = await page(t);
  const dialog = p.open();
  await pick(dialog, await p.file());
  const guid = p.guid();
  const go = () => button(dialog, "go").getAttribute("aria-disabled");
  const look = dialog.querySelector(".sp-look-s");
  const stored = () => p.s.frames().clients.get("paper").photoLooks?.[guid];
  const choose = (/** @type {string} */ value) => {
    look.value = value;
    return look.fire("change");
  };
  /** @type {() => void} */ let release = () => {};
  const until = (/** @type {string} */ method, fail = false) => p.hold(async (line) => {
    if (!line.startsWith(method)) return;
    await new Promise((done) => (release = () => done(undefined)));
    if (fail) throw new Error("synthetic failure");
  });
  assert.equal(go(), null);

  // The look: while it is saved, when it was not, and after that.
  until("PATCH", true);
  let saving = choose("vivid");
  assert.equal(go(), "true", "being saved");
  await press(dialog, "go");
  assert.equal(p.lines().some((line) => line.endsWith("/next")), false);
  release();
  await saving;
  assert.equal(go(), "true", "not saved");
  assert.match(status(dialog), /^The look was not saved: synthetic failure/);
  assert.deepEqual([look.value, stored()], ["vivid", undefined], "the field shows what was asked for");
  await drag(dialog, "drop", [await p.file(), await p.file()]);
  assert.match(status(dialog), /One photo at a time.*The look was not saved/, "whatever else there is to say");
  await press(dialog, "go");
  assert.equal(p.lines().some((line) => line.endsWith("/next")), false);
  p.hold(() => {});
  await press(dialog, "look");
  assert.deepEqual([go(), status(dialog), look.value, stored()], [null, "", "vivid", "vivid"]);
  // A choice made while one is saved: the newest counts, and Send waits for it.
  until("PATCH");
  saving = choose("natural");
  await waitFor(() => p.lines().filter((line) => line.startsWith("PATCH")).length === 3);
  const second = choose("vivid");
  release();
  await waitFor(() => p.lines().filter((line) => line.startsWith("PATCH")).length === 4);
  assert.equal(go(), "true");
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([saving, second]);
  assert.deepEqual([go(), look.value, stored()], [null, "vivid", "vivid"]);
  // One that failed can be given up: the frame's own look is another choice.
  until("PATCH", true);
  saving = choose("natural");
  release();
  await saving;
  p.hold(() => {});
  await choose("vivid");
  assert.deepEqual([go(), status(dialog)], [null, ""]);

  // The crop, with the row's own buttons.
  const crop = dialog.querySelector(".sp-crop");
  const act = (/** @type {string} */ name) => crop.querySelector(`[data-crop="${name}"]`).fire("click");
  const crops = () => Object.keys(p.s.frames().clients.get("paper").crops ?? {}).length;
  await act("edit");
  until("PUT", true);
  saving = act("save");
  assert.equal(go(), "true", "being saved");
  release();
  await saving;
  assert.deepEqual([go(), status(dialog), crops()], ["true", "The crop was not saved: synthetic failure", 0]);
  await act("cancel");
  assert.deepEqual([go(), status(dialog)], [null, ""], "given up");
  await act("edit");
  p.hold(() => {});
  await act("save");
  assert.deepEqual([go(), status(dialog), crops()], [null, "", 1]);
  until("PUT", true);
  saving = act("reset");
  release();
  await saving;
  assert.deepEqual([go(), crops()], ["true", 1]);
  // Another photo has nothing of it.
  p.hold(() => {});
  await pick(dialog, await p.file("#20d040"));
  assert.deepEqual([go(), status(dialog)], [null, ""]);
  await press(dialog, "go");
  assert.equal(dialog.open, false);
});

test("send a photo: an answer that got lost, a second page and a dialog closed too early never delete a photo that was sent", async (t) => {
  const p = await page(t);
  const sent = () => (p.s.frames().clients.get("paper").sent ?? []).map((/** @type {any} */ photo) => [photo.guid, photo.sentAt !== null]);
  // The request came through, its answer did not: pixdcon says that the photo was chosen.
  let dialog = p.open();
  await pick(dialog, await p.file());
  const first = p.guid();
  p.answered((line) => { if (line.endsWith("/next")) throw new Error("synthetic loss"); });
  await press(dialog, "go");
  assert.deepEqual([dialog.open, sent()], [false, [[first, true]]]);
  assert.equal(p.context.data.render.frames.paper.next.guid, first);
  p.answered(() => {});

  // Chosen on another page while this dialog is open: it closes without it.
  dialog = p.open();
  await pick(dialog, await p.file());
  const second = p.guid();
  assert.equal((await p.s.call("POST", "/api/v2/frames/clients/paper/next", { photo: second })).status, 200);
  let answers = 0;
  p.answered((line) => { if (line.startsWith("DELETE")) answers++; });
  dialog.close();
  await waitFor(() => answers === 1);
  assert.deepEqual(sent(), [[second, true]]);
  assert.equal(p.s.frames().clients.get("paper").playlist.next, second);

  // Closed while Send runs, and Send fails: only then is it let go of.
  dialog = p.open();
  await pick(dialog, await p.file());
  /** @type {() => void} */ let go = () => {};
  p.hold((line) => (line.endsWith("/next") ? new Promise((_, fail) => (go = () => fail(new Error("synthetic failure")))) : undefined));
  const sending = press(dialog, "go");
  dialog.close();
  assert.equal(sent().length, 2);
  go();
  await sending;
  await waitFor(() => answers === 2);
  assert.deepEqual(sent(), [[second, true]]);

  // A draft that is gone (a day old): said as what it is.
  p.hold(() => {});
  dialog = p.open();
  await pick(dialog, await p.file());
  await p.s.frames().sent.discardDraft("paper", p.guid());
  await press(dialog, "go");
  assert.equal(status(dialog), "Not sent: pixdcon no longer has this photo. Choose it on your device again.");
});

test("send a photo: with every answer lost after Send nothing can be changed until pixdcon says whether it has the photo (PIXD-197)", async (t) => {
  const p = await page(t);
  const sent = () => (p.s.frames().clients.get("paper").sent ?? []).map((/** @type {any} */ photo) => [photo.guid, photo.sentAt !== null]);
  const overviews = () => p.requests.filter(({ line }) => line === OVERVIEW).length;
  const lost = (/** @type {string} */ line) => { if (line.endsWith("/next") || line === OVERVIEW) throw new Error("synthetic loss"); };
  /** Press Send, and wait until pixdcon was asked in vain a few times. @param {El} dialog */
  const unsure = async (dialog) => {
    const before = overviews();
    const sending = press(dialog, "go");
    await waitFor(() => overviews() >= before + 3, "it goes on asking");
    assert.equal(status(dialog), "pixdcon does not answer. Checking whether the photo was sent…");
    assert.equal(dialog.querySelector(".pp-pick").classList.contains("bad"), false, "not known to have failed");
    assert.equal(dialog.open, true);
    return { sending };
  };
  /** Whatever could change the photo. @param {El} dialog */
  const locked = async (dialog) => {
    for (const each of dialog.querySelectorAll("[data-send]"))
      assert.equal(each.getAttribute("aria-disabled"), each.getAttribute("data-send") === "close" ? null : "true", each.textContent);
    assert.deepEqual([dialog.querySelector("input").disabled, dialog.querySelector(".sp-look-s").disabled, dialog.querySelector(".sp-edit").hasAttribute("inert")], [true, true, true]);
    const before = p.lines().length;
    for (const act of ["go", "other", "again", "remove"]) await button(dialog, act)?.fire("click");
    await dialog.querySelector('.sp-crop [data-crop="edit"]').fire("click");
    await drag(dialog, "drop", [await p.file()]);
    assert.equal(dialog.querySelector(".sc-row.editing"), null);
    assert.equal(p.lines().length, before, "nothing was asked for");
  };

  // It has it: only its answers were lost.
  let dialog = p.open();
  await pick(dialog, await p.file());
  const first = p.guid();
  p.answered(lost);
  let { sending } = await unsure(dialog);
  await locked(dialog);
  assert.deepEqual(sent(), [[first, true]]);
  p.answered(() => {});
  await sending;
  assert.deepEqual([dialog.open, sent()], [false, [[first, true]]]);
  assert.equal(p.context.data.render.frames.paper.next.guid, first);

  // It never got the request: once it says so, the photo can be changed and sent.
  dialog = p.open();
  await pick(dialog, await p.file());
  const second = p.guid();
  p.hold(lost);
  ({ sending } = await unsure(dialog));
  await locked(dialog);
  p.hold(() => {});
  await sending;
  assert.deepEqual([status(dialog), dialog.open], ["Not sent: synthetic loss", true]);
  assert.deepEqual([dialog.querySelector(".sp-edit").hasAttribute("inert"), button(dialog, "go").getAttribute("aria-disabled"), dialog.querySelector(".sp-look-s").disabled], [false, null, false]);
  assert.deepEqual(sent().at(-1), [second, false]);
  await press(dialog, "go");
  assert.deepEqual([dialog.open, sent()], [false, [[second, true]]]);

  // Closed before it is known: pixdcon decides whether the photo was a draft.
  let answers = 0;
  for (const taken of [true, false]) {
    dialog = p.open();
    await pick(dialog, await p.file());
    const guid = p.guid();
    const deleted = answers + 1;
    if (taken) p.answered(lost);
    else p.hold(lost);
    ({ sending } = await unsure(dialog));
    p.answered((line) => { if (line.startsWith("DELETE")) answers++; else lost(line); });
    dialog.close();
    await sending;
    await waitFor(() => answers === deleted);
    const asked = overviews();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(overviews(), asked, "nobody asks any more");
    p.hold(() => {});
    p.answered((line) => { if (line.startsWith("DELETE")) answers++; });
    assert.equal(sent().some(([one, was]) => one === guid && was), taken);
    assert.equal((await files(p.s)).some((name) => name === `${guid}.jpg`), taken);
  }
});

test("send a photo: a crop whose answer got lost is cancelled to the crop pixdcon has, never to the old one, and Send waits for that (PIXD-197)", async (t) => {
  const p = await page(t);
  const dialog = p.open();
  await pick(dialog, await p.file());
  const crop = dialog.querySelector(".sp-crop");
  const act = (/** @type {string} */ name) => crop.querySelector(`[data-crop="${name}"]`).fire("click");
  const buttons = () => crop.querySelectorAll("[data-crop]").map((/** @type {El} */ each) => each.getAttribute("data-crop"));
  const go = () => button(dialog, "go").getAttribute("aria-disabled");
  const views = () => Number(/r=(\d+)$/.exec(dialog.querySelector(".dv-screen img").src)?.[1]);
  const shown = () => /** @type {string} */ (crop.querySelector(".sc-window").getAttribute("style"));
  const stored = () => Object.values(p.s.frames().clients.get("paper").crops ?? {})[0]?.crop;
  const lose = (/** @type {string} */ method) => (/** @type {string} */ line) => { if (line.startsWith(method) && line.includes("/crops/")) throw new Error("synthetic loss"); };
  const automatic = shown();

  // Moved and saved: pixdcon has it, the page does not know.
  await act("edit");
  for (let i = 0; i < 5; i++) await crop.querySelector(".sc-stage").fire("keydown", { key: "ArrowRight", shiftKey: false });
  p.answered(lose("PUT"));
  await act("save");
  assert.deepEqual([go(), status(dialog)], ["true", "The crop was not saved: synthetic loss"]);
  assert.ok(stored());
  // Cancel asks which crop it has. Without an answer it is not through, and nothing goes to the frame.
  p.answered(lose("GET"));
  await act("cancel");
  assert.deepEqual([go(), status(dialog), buttons()], ["true", "The crop was not saved: synthetic loss", ["save", "cancel"]]);
  await press(dialog, "go");
  assert.equal(p.lines().some((line) => line.endsWith("/next")), false);
  p.answered(() => {});
  const before = views();
  await act("cancel");
  assert.deepEqual([go(), status(dialog), buttons()], [null, "", ["edit", "reset"]], "the manual crop is the current one");
  assert.notEqual(shown(), automatic);
  assert.ok(shown().includes(`left:${(100 * Number(stored()?.left)) / 90}%`), `${shown()} is ${JSON.stringify(stored())}`);
  assert.equal(views(), before + 1, "and the preview is of it");

  // The same for a reset, which has nothing that is dragged: there is a Cancel for it.
  p.answered(lose("PUT"));
  await act("reset");
  assert.deepEqual([go(), stored(), buttons()], ["true", undefined, ["cancel", "reset"]]);
  p.answered(() => {});
  await act("cancel");
  assert.deepEqual([go(), status(dialog), buttons(), shown()], [null, "", ["edit"], automatic]);
  // One that never arrived: the crop from before is what it has, and it said so.
  await act("edit");
  p.hold(lose("PUT"));
  await act("save");
  p.hold(() => {});
  const asked = p.lines().filter((line) => line.startsWith("GET /crops/")).length;
  await act("cancel");
  assert.deepEqual([go(), shown(), stored()], [null, automatic, undefined]);
  assert.equal(p.lines().filter((line) => line.startsWith("GET /crops/")).length, asked + 1);
  // Cancelled without a change: nothing to ask.
  await act("edit");
  await act("cancel");
  assert.equal(p.lines().filter((line) => line.startsWith("GET /crops/")).length, asked + 1);
});

test("send a photo: the dialog and the caption say what the owner decided (PIXD-197)", async (t) => {
  for (const [policy, text] of /** @type {const} */ ([
    [{}, "Shown until the next regular change. Not added to the album."],
    [{ keepLast: false }, "Shown until the next regular change, then deleted. Not added to the album."],
    [{ stay: "until-removed" }, "Shown until you remove it or choose another picture. Not added to the album."],
    [{ stay: "until-removed", keepLast: false }, "Shown until you remove it or choose another picture, then deleted. Not added to the album."],
  ])) {
    const p = await page(t, {}, policy);
    const dialog = p.open();
    assert.equal(dialog.querySelector(".pp-why").textContent, text);
    await pick(dialog, await p.file());
    await press(dialog, "go");
    await p.s.device.wake();
    await p.context.refresh();
    // The frame has it (sent; "on the frame now" once it confirmed it). Whether another picture follows it is "Up
    // next"'s: a photo that is to stay says so in the place of the time, and one that goes with the next regular
    // change has the next photo there, with the fetch that brings it.
    const view = { looks: p.context.data.types.openpaper.looks, total: 2, now: p.s.clock.now() };
    assert.match(renders.paperCaptionHtml(p.card.frame, p.context.data.render.frames.paper, view), /<b>Sent to the frame<\/b> · sent photo<\/span>/);
    const next = renders.paperNext(p.card.frame, p.context.data.render.frames.paper, view);
    if ("stay" in policy) {
      assert.deepEqual([next.at, next.word], ["", "Stays"]);
      assert.match(next.html, /^<span>The sent photo stays until you remove it<\/span>/);
    } else {
      assert.deepEqual([next.at, next.photo?.guid], ["fetch", "a"], "the album's photo follows, with the frame's next fetch");
      assert.doesNotMatch(`${next.word}${next.html}`, /Stays|stays until/);
    }
    closeSend();
  }
  // With a day to draw it is still named as what it is.
  const showing = { guid: `sent-${"0".repeat(32)}`, taken: "2024-05-17", sent: true };
  const has = { kind: "photo", guid: showing.guid, sent: true, taken: "2024-05-17", key: "k".repeat(64), look: null, mixing: null, confirmedAt: 1 };
  assert.match(renders.paperCaptionHtml({ name: "paper", settings: {}, handed: has }, { showing }), /<b>On the frame now<\/b> · sent photo<\/span>/);
  assert.doesNotMatch(renders.paperCaptionHtml({ name: "paper", settings: {}, handed: has }, { showing }), /taken|2024/);
});

test("send a photo: the dialog is as tall as what is in it, but on a phone the whole screen; a caption's words and its links share a line (PIXD-197)", async () => {
  const css = await readFile(new URL("../../web/frames/frames.css", import.meta.url), "utf8");
  // "auto" is not that: a modal dialog is held at the top and at the bottom, so it would take all the height it may.
  assert.match(css, /@media \(min-width:561px\)\{\.sp\{height:fit-content;max-height:90dvh\}\}/);
  assert.doesNotMatch(css, /\.sp\{[^}]*height:auto/);
  assert.match(css, /@media \(max-width:560px\)\{\s*\.pp\{width:100vw;max-width:none;height:100dvh;max-height:none/);
  assert.match(css, /\.dv-cap > \.cap-act\{[^}]*align-items:baseline/);
});

test("send a photo: a file that could not be deleted is said where Remove was pressed; a photo that cannot be read is said on the card and not offered again", async (t) => {
  const p = await page(t);
  let dialog = p.open();
  await pick(dialog, await p.file());
  await press(dialog, "go");
  const file = join(p.s.dir, "sent", `${p.guid()}.jpg`);
  await unlink(file);
  await mkdir(file);
  dialog = p.open();
  await press(dialog, "remove");
  assert.match(status(dialog), /no longer shown, but pixdcon could not delete its file yet/);
  assert.equal(dialog.querySelector(".pp-pick").classList.contains("bad"), true);
  assert.equal(dialog.querySelector(".sp-last"), null);
  assert.equal(p.card.cmdNote.tone, "bad");

  const guid = `sent-${"0".repeat(32)}`;
  const frame = { ...p.card.frame, render: null, sent: [{ guid, at: 1, sentAt: 2, width: 9, height: 9, state: "broken" }] };
  const alert = renders.renderAlertHtml(frame, {});
  assert.match(alert, /The sent photo could not be read\..*Send it again from your device/);
  assert.match(alert, new RegExp(`data-act="sent-remove" data-name="paper" data-guid="${guid}">Remove</button>`));
  assert.equal(renders.renderAlertHtml({ ...frame, sent: [{ ...frame.sent[0], state: "past" }] }, {}), "");
  const html = sendHtml(frame);
  assert.match(html, /Last sent photo<\/b> · could not be read\./);
  assert.match(html, /data-send="remove"/);
  assert.doesNotMatch(html, /data-send="again"/);
});

test("send a photo: without Smart fill there is no crop to choose and the page says where it is; a preview that fails can be asked for again", async (t) => {
  const p = await page(t, { fit: "fill" });
  const dialog = p.open();
  await pick(dialog, await p.file());
  assert.deepEqual(p.lines(), ["POST /photos"], "no crop is asked for");
  assert.equal(dialog.querySelector(".sp-off").textContent, "Select Smart fill in Fit to choose a crop.");
  await dialog.querySelector(".dv-screen img").fire("error", {}, false);
  assert.deepEqual([dialog.querySelector(".dv").dataset.state, dialog.querySelector(".dv-empty").textContent], ["failed", "No previewTry again"]);
  await press(dialog, "retry");
  assert.match(dialog.querySelector(".dv-screen img").src, /&r=2$/);
  assert.equal(dialog.querySelector(".dv").dataset.state, "loading");
  // The case hangs as the frame does: the preview is the panel's buffer (frames.css .dv).
  for (const [buffer, rot] of [[90, "90"], [0, "0"], [undefined, "270"]])
    assert.match(sendHtml({ ...p.card.frame, settings: { orientation: 270 }, effectiveOrientation: { buffer } }), new RegExp(`data-rot="${rot}"`));
});

test("send a photo: its upload has a deadline and stops with its dialog", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ ((/** @type {string} */ _url, /** @type {RequestInit} */ init) =>
    new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))));
  try {
    const late = await api.upload("/x", new Blob(["x"]), new AbortController().signal, 20).catch((/** @type {unknown} */ error) => error);
    assert.equal(api.timedOut(late), true);
    const stop = new AbortController();
    const stopped = api.upload("/x", new Blob(["x"]), stop.signal).catch((/** @type {unknown} */ error) => error);
    stop.abort();
    assert.equal((await stopped).name, "AbortError");
    assert.ok(api.UPLOAD_TIMEOUT_MS >= 60_000);
  } finally {
    globalThis.fetch = real;
  }
});

test("send a photo: a sent photo is named as one wherever a photo's day would stand", () => {
  const guid = `sent-${"0".repeat(32)}`;
  assert.equal(renders.renderTitle({ kind: "photo", guid, taken: "" }), "Sent photo");
  assert.equal(renders.renderTitle({ kind: "photo", guid: "x", taken: "" }), "A photo no longer in the album");
  assert.equal(renders.renderTitle({ kind: "comparison", guid }), "Comparison card");
  assert.equal(paper.pictureActionLabel("Sent photo"), "Sent photo");
  // A frame without an album that has a sent photo: its picture, not that there is no album. While the photo is
  // still to come (PIXD-219: it is drawn beside the frame, "Up next") the frame itself has nothing yet, and how its
  // render stands is said there, as for every picture that comes (PIXD-219 r2, 15: queued, not "rendered first").
  // (That it comes, and that it was chosen, is pixdcon's word of the frame's next wake: `upcoming`, PIXD-219 round 3.)
  const frame = { name: "paper", type: "openpaper", capabilities: ["images"], settings: {}, render: { id: "q".repeat(64), guid, state: "queued" }, upcoming: { kind: "photo", guid, sent: true, key: "q".repeat(64), chosen: true, change: true, why: "choice" } };
  const none = { set: false, photos: 0 };
  assert.match(parts.deviceEmptyHtml(frame, none, "empty", { next: { guid } }), /<b>Nothing on it yet<\/b>/);
  const coming = renders.paperNext({ ...frame, sent: [{ guid, state: "waiting" }] }, { showing: null, next: { guid, sent: true } }, { now: 0 });
  assert.match(coming.html, /<b>Chosen photo<\/b> · sent photo<\/span>/);
  assert.match(coming.html, /<b>Next picture<\/b><span>queued<\/span><\/span>$/);
  assert.doesNotMatch(coming.html, /<span><\/span>/, "no empty item where the look is not known");
  const has = { kind: "photo", guid, sent: true, key: "k".repeat(64), look: "natural", mixing: null, confirmedAt: null };
  for (const state of ["loading", "failed"]) assert.doesNotMatch(parts.deviceEmptyHtml({ ...frame, handed: has }, none, state, { showing: { guid } }), /No album yet|Queued/, state);
  assert.match(parts.deviceEmptyHtml({ ...frame, handed: has }, none, "loading", { showing: { guid } }), /Loading the picture…/);
  assert.match(parts.deviceEmptyHtml({ ...frame, render: null }, none, "empty", {}), /<b>No album yet<\/b>/);
});

test("send a photo: Use again shows the look and the crop pixdcon gave the copy, also when it cannot say how the frame stands (PIXD-197 round 2)", async (t) => {
  const p = await page(t);
  let dialog = p.open();
  await pick(dialog, await p.file());
  await dialog.querySelector('[data-crop="edit"]').fire("click");
  await dialog.querySelector('[data-crop="save"]').fire("click");
  await press(dialog, "go");
  const guid = p.guid();
  await p.s.call("PATCH", `/api/v2/frames/clients/paper/photos/${guid}/look`, { look: "vivid" });

  // Every overview from here on is lost, and so is the crop.
  p.answered((line) => { if (line === OVERVIEW || line.includes("/crops/")) throw new Error("synthetic loss"); });
  dialog = p.open();
  await press(dialog, "again");
  const copy = p.guid();
  assert.notEqual(copy, guid);
  assert.equal(p.card.frame.photoLooks?.[copy], undefined, "the page's overview is older than the copy");
  assert.deepEqual([dialog.querySelector(".sp-look-s").value, dialog.querySelector(".sp-look-s").disabled, status(dialog)], ["vivid", false, ""]);
  assert.equal(dialog.querySelector(".sp-crop").textContent, "synthetic loss. The crop saved for this photo is kept.");
  assert.equal(button(dialog, "go").getAttribute("aria-disabled"), null);
  // Changed here, it is that one.
  dialog.querySelector(".sp-look-s").value = "natural";
  await dialog.querySelector(".sp-look-s").fire("change");
  assert.equal(p.s.frames().clients.get("paper").photoLooks?.[copy], "natural");
  assert.equal(dialog.querySelector(".sp-look-s").value, "natural");
  // Another photo starts with the frame's look, and has no crop of its own.
  await pick(dialog, await p.file());
  assert.equal(dialog.querySelector(".sp-look-s").value, "");
  assert.equal(dialog.querySelector(".sp-crop").textContent, "synthetic loss");
});

test("send a photo: a Remove whose answer got lost is settled by what pixdcon has, in the dialog and under the picture (PIXD-197 round 2)", async (t) => {
  const p = await page(t);
  const overviews = () => p.requests.filter(({ line }) => line === OVERVIEW).length;
  const removal = (/** @type {string} */ line) => /^DELETE .*sent-[0-9a-f]{32}$/.test(line);
  const lost = (/** @type {string} */ line) => { if (removal(line) || line === OVERVIEW) throw new Error("synthetic loss"); };
  const send = async () => {
    const dialog = p.open();
    await pick(dialog, await p.file());
    await press(dialog, "go");
    return p.guid();
  };
  /** Wait until pixdcon was asked in vain a few times. */
  const unsure = async () => {
    const before = overviews();
    await waitFor(() => overviews() >= before + 3, "it goes on asking");
  };
  const CHECKING = "pixdcon does not answer. Checking whether the photo was removed…";

  // Removed, only the answer was lost: the dialog has it no more.
  await send();
  p.answered((line) => { if (removal(line)) throw new Error("synthetic loss"); });
  let dialog = p.open();
  await press(dialog, "remove");
  assert.deepEqual([dialog.querySelector(".sp-last"), status(dialog), await files(p.s)], [null, "", []]);
  assert.deepEqual([p.card.cmdNote.text, p.card.cmdNote.tone], ["Sent photo removed", "ok"]);
  dialog.close();

  // pixdcon does not answer at all: nothing else is done with the photo until it does.
  p.answered(() => {});
  for (const arrives of [true, false]) {
    const guid = await send();
    dialog = p.open();
    if (arrives) p.answered(lost);
    else p.hold(lost);
    const removing = press(dialog, "remove");
    await unsure();
    assert.equal(status(dialog), CHECKING);
    assert.equal(dialog.querySelector(".pp-pick").classList.contains("bad"), false);
    for (const act of ["again", "remove"]) assert.equal(button(dialog, act).getAttribute("aria-disabled"), "true");
    p.answered(() => {});
    p.hold(() => {});
    await removing;
    assert.deepEqual([dialog.querySelector(".sp-last") === null, status(dialog)], arrives ? [true, ""] : [false, "Not removed: synthetic loss"]);
    assert.deepEqual(await files(p.s), arrives ? [] : [`${guid}.jpg`]);
    dialog.close();
  }

  // The same under the picture; closed or not, nobody asks on once it is known.
  const guid = p.guid();
  p.answered(lost);
  const removing = p.run.removeDrawn(p.card, guid);
  await unsure();
  assert.deepEqual([p.card.cmdNote.text, p.card.picking], [CHECKING, false]);
  p.answered(() => {});
  await removing;
  assert.deepEqual([p.card.cmdNote.text, p.card.cmdNote.tone, await files(p.s)], ["Sent photo removed", "ok", []]);
  // The dialog closed while it is unknown: nobody asks any more.
  await send();
  dialog = p.open();
  p.answered(lost);
  const given = press(dialog, "remove");
  await unsure();
  dialog.close();
  await given;
  const asked = overviews();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(overviews(), asked);
});
