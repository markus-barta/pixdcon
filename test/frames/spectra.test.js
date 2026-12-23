import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  CALIBRATION,
  ditherSpectra,
  renderSpectra,
  renderSpectraCard,
  renderSpectraComparison,
  spectraPreview,
} from "../../src/frames/spectra.js";
import { detectFaces } from "../../src/frames/faces.js";
import { readOpenPaperBmp } from "../helpers/openpaper-frame.js";
// Browser modules follow the existing page tests' dynamic-import boundary.
/** @type {any} */
const { openPaperUrl } = await import(
  new URL("../../web/frames/openpaper.js", import.meta.url).href
);
/** @type {any} */
const { chipsHtml, factsHtml } = await import(
  new URL("../../web/frames/parts.js", import.meta.url).href
);
/** @type {any} */
const { formHtml } = await import(
  new URL("../../web/frames/settings.js", import.meta.url).href
);
/** @type {any} */
const { paperCaptionHtml } = await import(
  new URL("../../web/frames/renders.js", import.meta.url).href
);
/** @type {any} */
const battery = await import(
  new URL("../../web/frames/battery.js", import.meta.url).href
);
import { CLIENT_TYPES, defaultsOf } from "../../src/frames/schema.js";

test("Spectra: only bytes that do not decode are a broken photo; a file that cannot be read or a crop outside the photo has its own code (PIXD-178)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pixd178-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const noise = sharp({ create: { width: 60, height: 80, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } } });
  const jpeg = await noise.clone().jpeg().toBuffer();
  const png = await noise.clone().png().toBuffer();
  const file = join(dir, "photo.jpg");
  /** @param {Buffer|string} input @param {object} [options] */
  const code = (input, options = {}) => renderSpectra(input, options).then(() => "ok", (error) => error.code);
  await assert.rejects(renderSpectra(file), { code: "PHOTO_READ_FAILED", message: "Photo could not be read (ENOENT)" });
  await assert.rejects(renderSpectraComparison(file), { code: "PHOTO_READ_FAILED" });
  await assert.rejects(detectFaces(file), { code: "PHOTO_READ_FAILED" });
  assert.equal(await code(dir), "PHOTO_READ_FAILED", "any error of the file system (EISDIR)");
  for (const [name, bytes] of Object.entries({
    "half a JPEG": jpeg.subarray(0, jpeg.length / 2),
    "half a PNG": png.subarray(0, png.length / 2),
    "no picture": Buffer.from("no picture"),
    "an empty file": Buffer.alloc(0),
  })) {
    await writeFile(file, bytes);
    assert.equal(await code(file), "PHOTO_DECODE_FAILED", name);
    assert.equal(await code(bytes), "PHOTO_DECODE_FAILED", `${name}, from memory`);
    await assert.rejects(detectFaces(file), { code: "PHOTO_DECODE_FAILED" }, `${name}, face detection`);
  }
  await writeFile(file, jpeg);
  assert.equal(await code(file, { fit: "smart", crop: { left: 50, top: 0, width: 60, height: 80 } }), "PHOTO_PREPARE_FAILED", "a good photo, a crop outside it");
});

async function synthetic() {
  const width = 90;
  const height = 120;
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 3;
      rgb[p] = Math.round((x / (width - 1)) * 255);
      rgb[p + 1] = Math.round((y / (height - 1)) * 255);
      rgb[p + 2] = x < 30 && y < 50 ? 220 : 70;
    }
  return sharp(rgb, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

for (const orientation of /** @type {const} */ ([0, 90, 180, 270])) {
  for (const card of [false, true])
    test(`Spectra golden: ${card ? "test card" : "synthetic photo"}, orientation ${orientation}`, async (t) => {
      const options = {
        orientation,
        date: /** @type {const} */ ("day"),
        taken: "2026-05-17",
        number: "2/4",
        caption_inset: 36,
      };
      const start = performance.now();
      const bmp = card
        ? await renderSpectraCard(options)
        : await renderSpectra(await synthetic(), options);
      t.diagnostic(
        `render: ${Math.round(performance.now() - start)} ms (local target: 3000 ms)`,
      );
      const pixels = readOpenPaperBmp(bmp);
      const png = await spectraPreview(bmp);
      const golden = join(
        import.meta.dirname,
        "frames",
        `spectra-${card ? "card" : "photo"}-${orientation}.png`,
      );
      if (process.env.UPDATE_OPENPAPER_GOLDEN === "1")
        await writeFile(golden, png);
      const expected = await sharp(await readFile(golden))
        .raw()
        .toBuffer();
      const decoded = await sharp(png).raw().toBuffer();
      assert.deepEqual(decoded, expected);
      const colours = new Map(
        CALIBRATION.inks.map((ink) => [ink.index, ink.rgb]),
      );
      for (let i = 0; i < pixels.length; i++) {
        const rgb = colours.get(pixels[i]);
        assert.ok(rgb);
        assert.equal(decoded[i * 3], rgb[0]);
        assert.equal(decoded[i * 3 + 1], rgb[1]);
        assert.equal(decoded[i * 3 + 2], rgb[2]);
      }
      if (card) {
        for (let x = 0; x < 1200; x++) {
          assert.equal(pixels[x], 0);
          assert.equal(pixels[1599 * 1200 + x], 0);
        }
        for (let y = 0; y < 1600; y++) {
          assert.equal(pixels[y * 1200], 0);
          assert.equal(pixels[y * 1200 + 1199], 0);
        }
        assert.deepEqual([...new Set(pixels)].sort(), [0, 1, 2, 3, 5, 6]);
      }
    });
}

test("Spectra: deterministic, measured black/white range, captions binary and inside mat inset, shared EXIF and face crop", async () => {
  assert.deepEqual(
    [...ditherSpectra(Buffer.from([0, 0, 0, 255, 255, 255]), 2, 1)],
    [0, 6],
  );
  const source = await synthetic();
  const plain = await renderSpectra(source);
  assert.deepEqual(await renderSpectra(source), plain);
  const marked = await renderSpectra(source, {
    date: "day",
    taken: "2026-05-17",
    number: "2/4",
    caption_inset: 70,
  });
  const a = readOpenPaperBmp(plain);
  const b = readOpenPaperBmp(marked);
  let changes = 0;
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i]) {
      changes++;
      assert.ok(b[i] === 0 || b[i] === 6);
      const x = i % 1200;
      const y = Math.floor(i / 1200);
      assert.ok(x >= 70 && x < 1130 && y >= 70 && y < 1530);
    }
  assert.ok(changes > 500);
  const exif = await sharp(source)
    .withMetadata({ orientation: 6 })
    .png()
    .toBuffer();
  const upright = await sharp(exif).autoOrient().png().toBuffer();
  const focus = { x: 0.7, y: 0.1, w: 0.2, h: 0.2 };
  assert.deepEqual(
    await renderSpectra(exif, { fit: "fill", focus }),
    await renderSpectra(upright, { fit: "fill", focus }),
  );
  assert.notDeepEqual(
    await renderSpectra(source, { fit: "fit", orientation: 90 }),
    await renderSpectra(source, { fit: "fill", focus, orientation: 90 }),
  );
});

test("OpenPaper page: URL from opened address and 128-character limit; volts/low only, telemetry, controls and honest offered-picture wording", () => {
  const path = "/api/v2/clients/paper/current.bmp";
  assert.equal(
    openPaperUrl(path, "http://127.0.0.1:8080"),
    "http://127.0.0.1:8080" + path,
  );
  assert.throws(
    () => openPaperUrl(path, "http://" + "x".repeat(110) + ".test"),
    /128/,
  );
  const frame = {
    name: "paper",
    type: "openpaper",
    ...CLIENT_TYPES.openpaper,
    schema: CLIENT_TYPES.openpaper.settings,
    settings: defaultsOf(CLIENT_TYPES.openpaper.settings),
    state: {
      volts: 4.2,
      usb: true,
      charging: false,
      rssi: -65,
      orientation: 2,
      wakeup: "motion",
    },
  };
  const chips = chipsHtml(frame, {}, Date.now());
  assert.match(chips, /4\.20 V/);
  assert.match(chips, /low/);
  assert.match(chips, /USB/);
  assert.doesNotMatch(chips, /%|left/);
  assert.match(factsHtml(frame), /-65 dBm/);
  const form = formHtml(frame, "op");
  assert.match(form, /Sierra 2/);
  for (const key of [
    "interval_min",
    "night",
    "order",
    "fit",
    "orientation",
    "date",
    "number",
    "saturation",
    "contrast",
    "caption_inset",
    "dither",
    "serpentine",
  ])
    assert.ok(form.includes(`data-key="${key}"`), key);
  assert.doesNotMatch(form, /data-key="gamma"/);
  // What it was handed last is all pixdcon knows to be on it (PIXD-219 r2): sent to the frame until the frame
  // named it at a later fetch, and on the frame now from then. pixdcon cannot see the panel.
  const handed = { kind: "photo", guid: "A", taken: "2026-01-01", key: "k".repeat(64), look: null, mixing: null, confirmedAt: null };
  const shown = { showing: { guid: "A", taken: "2026-01-01", offered: true, confirmedAt: null } };
  assert.match(paperCaptionHtml({ ...frame, handed }, shown), /^<span><b>Sent to the frame<\/b> · taken 1 Jan 2026<\/span>/);
  assert.match(paperCaptionHtml({ ...frame, handed: { ...handed, confirmedAt: Date.now() } }, shown), /^<span><b>On the frame now<\/b> · taken 1 Jan 2026<\/span>/);
  assert.doesNotMatch(paperCaptionHtml({ ...frame, handed: null }, shown), /On the frame now|Sent to the frame/, "the photo pixdcon points at was not handed to it");
  // An answer without `power` (a pixdcon from before PIXD-218): the voltage alone, as the page said it, and no
  // percentage is made up from it.
  const { powerChipHtml, powerOf } = battery;
  const onBattery = { ...frame, state: { ...frame.state, usb: false } };
  assert.match(powerChipHtml(powerOf(onBattery), Date.now(), "#"), /<span class="num">4\.20 V<\/span><span class="chip-d">low<\/span><\/a>$/);
  assert.match(powerChipHtml(powerOf(frame), Date.now(), "#"), /<span>On USB<\/span><\/a>$/, "plugged in, its voltage says nothing of its batteries");
  for (const one of [frame, onBattery]) assert.doesNotMatch(powerChipHtml(powerOf(one), Date.now(), "#"), /%/);
});

test("OpenPaper connection sheet: copies all three fields, works without clipboard, and dismissal removes the values", async () => {
  /** Minimal DOM boundary for the connection sheet, no browser or external I/O. */
  class Node {
    /** @param {string} tag */
    constructor(tag) {
      this.tag = tag;
      this.children = /** @type {Node[]} */ ([]);
      this.value = "";
      this.textContent = "";
      this.selected = false;
      this.listeners = /** @type {Record<string, Function>} */ ({});
    }
    /** @param {string} markup */
    set innerHTML(markup) {
      this.children = [];
      if (markup.includes("<input")) this.children.push(new Node("input"));
      if (markup.includes("<button")) this.children.push(new Node("button"));
    }
    setAttribute() {}
    focus() {}
    select() {
      this.selected = true;
    }
    /** @param {Node[]} nodes */
    append(...nodes) {
      this.children.push(...nodes);
    }
    replaceChildren() {
      this.children = [];
    }
    /** @param {string} tag @returns {Node|undefined} */
    querySelector(tag) {
      for (const child of this.children) {
        if (child.tag === tag) return child;
        const found = child.querySelector(tag);
        if (found) return found;
      }
    }
    /** @param {string} event @param {Function} fn */
    addEventListener(event, fn) {
      this.listeners[event] = fn;
    }
  }
  const global = /** @type {any} */ (globalThis);
  const savedDocument = global.document;
  const savedNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  /** @type {string[]} */ const copied = [];
  global.document = {
    createElement: (/** @type {string} */ tag) => new Node(tag),
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (/** @type {string} */ value) => copied.push(value),
      },
    },
  });
  try {
    const { showOpenPaperCredentials } = await import(
      new URL("../../web/frames/openpaper.js", import.meta.url).href
    );
    const host = new Node("div");
    showOpenPaperCredentials(
      host,
      {
        path: "/api/v2/clients/paper/current.bmp",
        user: "paper",
        password: "synthetic-password",
      },
      "http://127.0.0.1:8080",
    );
    const sheet = host.children[0];
    const rows = sheet.children.filter((n) => n.tag === "label");
    for (const row of rows)
      await row.querySelector("button")?.listeners.click();
    assert.deepEqual(copied, [
      "http://127.0.0.1:8080/api/v2/clients/paper/current.bmp",
      "paper",
      "synthetic-password",
    ]);
    global.navigator.clipboard = undefined;
    await rows[2].querySelector("button")?.listeners.click();
    assert.equal(rows[2].querySelector("input")?.selected, true);
    sheet.children.at(-1)?.listeners.click();
    assert.equal(host.children.length, 0);
  } finally {
    if (savedDocument === undefined) delete global.document;
    else global.document = savedDocument;
    if (savedNavigator)
      Object.defineProperty(globalThis, "navigator", savedNavigator);
  }
});

test("Spectra comparison: four labelled quarters share exactly one crop, JJN/Sierra 2 at saturation 1/1.3, all orientations", async () => {
  const source = await synthetic();
  const { preparePhoto, intoBuffer } =
    await import("../../src/frames/photo-layout.js");
  for (const orientation of /** @type {const} */ ([0, 90, 180, 270])) {
    const w = orientation === 90 || orientation === 270 ? 1600 : 1200,
      h = w === 1600 ? 1200 : 1600;
    const qw = w / 2,
      qh = h / 2;
    const focus = { x: 0.65, y: 0.1, w: 0.25, h: 0.3 };
    const { pipeline, width, height } = await preparePhoto(source, qw, qh, {
      fit: "fill",
      focus,
    });
    const rgb = await pipeline
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer();
    const pixels = readOpenPaperBmp(
      await renderSpectraComparison(source, {
        orientation,
        focus,
        serpentine: false,
      }),
    );
    const expected = new Uint8Array(w * h);
    for (let q = 0; q < 4; q++) {
      const part = ditherSpectra(rgb, width, height, {
        mixing: {
          method: q < 2 ? "jarvis-judice-ninke" : "sierra-2",
          serpentine: false,
        },
        tone: { saturation: q % 2 ? 1.3 : 1 },
      });
      for (let y = 0; y < qh; y++)
        expected.set(
          part.subarray(y * qw, (y + 1) * qw),
          (y + Math.floor(q / 2) * qh) * w + (q % 2) * qw,
        );
    }
    const turned = intoBuffer(expected, w, h, orientation, 1200, 1600);
    let labels = 0;
    for (let i = 0; i < pixels.length; i++)
      if (pixels[i] !== turned[i]) {
        labels++;
        assert.ok(pixels[i] === 0 || pixels[i] === 6);
      }
    assert.ok(
      labels > 1000,
      "binary labels in the comparison, no crop changes",
    );
    assert.ok(
      labels < 40000,
      "only labels differ from the four expected crops",
    );
  }
});

test("OpenPaper page: list/card preview identity is the render the frame was handed; what comes is drawn beside it; password cancellation never writes", async () => {
  const { openPaperPreview, openPaperNextPreview, renewOpenPaperPassword } = await import(
    new URL("../../web/frames/openpaper.js", import.meta.url).href
  );
  const frame = { name: "paper", type: "openpaper", settingsRev: 1 };
  /** The frame with what it was handed (PIXD-219 r2). @param {string} key @param {Record<string, unknown>} [more] */
  const has = (key, more = {}) => ({ ...frame, handed: { kind: "photo", guid: "A", key, look: "natural", mixing: null, confirmedAt: null, ...more } });
  const a = openPaperPreview(has("a"));
  const b = openPaperPreview(has("b"));
  assert.notEqual(a.src, b.src);
  assert.equal(a.src, "/api/v2/frames/renders/a.webp?turn=0", "one render by its key: it is that picture even if the pointer changes before the GET");
  // Today's render of its photo (the pointer's `previewKey`) is not what the frame has: it does not move the picture.
  assert.equal(openPaperPreview({ ...has("a"), settingsRev: 2 }).src, a.src);
  // A card: once the frame fetched it, by the key of that render. A card that is only asked for is not on it.
  assert.equal(openPaperPreview(has("card-render", { kind: "card", guid: null })).key, "card-render");
  assert.equal(openPaperPreview({ ...frame, testCard: true, cardKey: "card" }), null, "asked for before the frame's first fetch: nothing is on it");
  assert.equal(openPaperPreview({ ...has("a"), testCard: true, cardKey: "comparison" }).key, "a");
  // A photo chosen to come is not on the frame (PIXD-219): the list and the frame's drawing stay with what it has,
  // and the chosen one is drawn beside it, by its own identity. What comes is pixdcon's word of the frame's next
  // wake (`upcoming`, round 3): its photo, in the render it gets.
  /** @param {string|null} guid @param {string} key @param {Record<string, unknown>} [more] */
  const coming = (guid, key, more = {}) => ({ kind: "photo", guid, key, chosen: false, change: true, why: "step", ...more });
  assert.equal(openPaperPreview(frame), null, "nothing is on it yet");
  assert.equal(openPaperPreview(has("a")).key, "a");
  assert.match(openPaperNextPreview({ ...frame, upcoming: coming("next", "next-key", { chosen: true, why: "choice" }) }).src, /photo=next&r=next-key$/);
  // The next photo, the chosen one, or the photo it has in other settings. The same render: nothing new.
  assert.match(openPaperNextPreview({ ...has("a"), upcoming: coming("B", "r2") }).src, /photo=B&r=r2$/);
  assert.equal(openPaperNextPreview({ ...has("r2", { guid: "B" }), upcoming: coming("B", "r2", { change: false, why: "same" }) }), null);
  assert.match(openPaperNextPreview({ ...has("a"), upcoming: coming("A", "a2", { why: "anew" }) }).src, /photo=A&r=a2$/, "the same photo, rendered anew");
  // The render job pixdcon reports (`render`) and the playlist's photo are not what comes: without pixdcon's word
  // of the next wake, or with its word that nothing new comes, nothing is drawn beside the frame (round 3, 1 and 2).
  const job = { render: { id: "r2", guid: "B", state: "ready" } };
  assert.equal(openPaperNextPreview({ ...has("a"), ...job }), null);
  assert.equal(openPaperNextPreview({ ...has("a"), ...job, upcoming: coming("A", "a", { change: false, why: "test" }) }), null);
  assert.equal(openPaperNextPreview({ ...has("a"), ...job, upcoming: { kind: null, guid: null, key: null, chosen: false, change: false, why: "none" } }), null);
  const card = { kind: "card", guid: null, key: "card-render", chosen: false, change: true, why: "card" };
  const waiting = { ...has("a"), testCard: true, cardKey: "card", upcoming: card };
  assert.deepEqual([openPaperNextPreview(waiting)?.key, openPaperPreview(waiting)?.key], ["card", "a"], "a card on its way is what comes; the frame still has its photo");
  const there = { ...waiting, handed: { kind: "card", guid: null, key: "card-render", look: null, mixing: null, confirmedAt: null }, upcoming: { ...card, change: false, why: "same" } };
  assert.deepEqual([openPaperNextPreview(there), openPaperPreview(there)?.key], [null, "card-render"], "once the frame fetched it the card is on the frame");
  // The drawing's address names the crop it was handed in, when pixdcon says it (round 3, 5).
  assert.deepEqual(openPaperPreview(has("a", { geometry: "g1" })), { key: "a&g=g1", src: "/api/v2/frames/renders/a.webp?turn=0&g=g1" });
  assert.notEqual(openPaperPreview(has("a", { geometry: "g1" })).key, openPaperPreview(has("a", { geometry: "g2" })).key);
  const global = /** @type {any} */ (globalThis);
  const savedFetch = global.fetch;
  let requests = 0,
    questions = 0;
  global.fetch = async () => {
    requests++;
    throw new Error("request should not happen");
  };
  try {
    await renewOpenPaperPassword(
      {},
      "paper",
      "http://127.0.0.1",
      (/** @type {string} */ message) => {
        questions++;
        assert.match(message, /stops connecting/);
        return false;
      },
    );
    assert.equal(questions, 1);
    assert.equal(requests, 0);
    await assert.rejects(
      renewOpenPaperPassword({}, "paper", "http://127.0.0.1", () => true),
      /request should not happen/,
    );
    assert.equal(requests, 1, "confirmed replacement reaches the request");
  } finally {
    global.fetch = savedFetch;
  }
});

test("OpenPaper page wiring: actual sidebar follows the render the frame was handed", async () => {
  const { turnOf } = await import(
    new URL("../../web/js/view/displays-model.js", import.meta.url).href
  );
  const { openPaperPreview } = await import(
    new URL("../../web/frames/openpaper.js", import.meta.url).href
  );
  const page = await readFile(
    new URL("../../web/js/pages/displays.js", import.meta.url),
    "utf8",
  );
  const thumbSource = page.match(
    /function frameThumb\(frame\) \{[\s\S]*?\n\}/,
  )?.[0];
  assert.ok(thumbSource);
  let key = "first";
  const thumb = new Function(
    "framesData",
    "openPaperPreview",
    "turnOf",
    `return (${thumbSource});`,
  )(
    () => ({ render: { frames: { paper: { showing: { previewKey: key } } } } }),
    openPaperPreview,
    turnOf,
  );
  const frame = (/** @type {string} */ handed) => ({
    name: "paper",
    type: "openpaper",
    capabilities: ["images"],
    settingsRev: 1,
    handed: { kind: "photo", guid: "A", key: handed, look: "natural", mixing: null, confirmedAt: null },
  });
  const first = thumb(frame("one"));
  assert.equal(first, "/api/v2/frames/renders/one.webp?turn=0");
  // The pointer's render of today changes (a setting, a look): the frame has what it had, and so has the sidebar.
  key = "second";
  assert.equal(thumb(frame("one")), first, "not before the frame fetched");
  assert.notEqual(thumb(frame("two")), first, "sidebar refreshes as the frame gets another picture");
  assert.equal(thumb({ ...frame("one"), handed: null }), "", "nothing yet");
});

// The password action's wiring is driven in test/frames/page.test.js ("frame
// panel: New password asks in the page first…", PIXD-186): the page asks in
// place now, so there is no browser confirm to stand in for here.

test("OpenPaper update notes: back up clients.json and explain that rollback drops OpenPaper entries", async () => {
  const readme = await readFile(
    new URL("../../README.md", import.meta.url),
    "utf8",
  );
  const section =
    readme.split("### OpenPaper L")[1]?.split("## MQTT topics")[0] ?? "";
  assert.match(section, /Before updating, back up `clients\.json`/);
  assert.match(section, /back up `clients\.json`, `faces\.json` and the album together/);
  assert.match(section, /stop the controller and copy the current\s+`clients\.json` aside first/);
  assert.match(section, /1e27b08` or later, keep the current store/);
  assert.match(section, /Restore the pre-pin snapshot only when rolling back to a version before PIXD-194/);
  assert.match(section, /rollback[\s\S]*drops unknown OpenPaper entries/);
});

test("OpenPaper page: Auto and named overrides, fit and matching switch, effective orientation and empty-match notice", () => {
  const schema = CLIENT_TYPES.openpaper.settings;
  assert.equal(schema.orientation.default, "auto");
  assert.equal(schema.match_orientation.default, false);
  const frame = {
    name: "paper",
    type: "openpaper",
    capabilities: ["images"],
    schema,
    settings: defaultsOf(schema),
    state: { orientation: 2 },
    effectiveOrientation: { label: "Landscape (auto, sensor 2)" },
    orientationFallback: true,
  };
  const html = formHtml(frame, "paper");
  for (const label of [
    "Auto",
    "Portrait",
    "Portrait 180",
    "Landscape",
    "Landscape 180",
    "Whole photo",
    "Matching photos only",
  ])
    assert.ok(html.includes(label), label);
  assert.match(html, /data-key="match_orientation" data-kind="bool"/);
  const facts = factsHtml(frame);
  assert.match(facts, /Picture orientation[\s\S]*Landscape \(auto, sensor 2\)/);
  assert.doesNotMatch(html, /Clockwise/);
  assert.match(html, /Sensor 0 also means flat or unclear and selects landscape/);
  assert.match(facts, /No matching photos; showing all available photos/);
  assert.doesNotMatch(
    factsHtml({ ...frame, orientationFallback: false }),
    /No matching photos/,
  );
});

test("Spectra direction card: binary upward arrow, readable orientation text, marks rotate with the entire card", async () => {
  const a = readOpenPaperBmp(
    await renderSpectraCard({ orientation_label: "Portrait" }),
  );
  const top = 800 - 130;
  assert.equal(a[(top + 8) * 1200 + 600], 0, "arrow points up");
  assert.equal(a[(top + 8) * 1200 + 630], 6, "outside arrow head");
  assert.equal(a[(top + 40) * 1200 + 630], 0, "triangular arrow head");
  assert.equal(a[(top + 100) * 1200 + 600], 0, "stem");
  assert.equal(a[(top + 100) * 1200 + 630], 6);
  for (const start of [124, 184]) {
    let black = 0;
    for (let y = top + start; y < top + start + 60; y++)
      for (let x = 280; x < 920; x++) {
        const pixel = a[y * 1200 + x];
        assert.ok(pixel === 0 || pixel === 6);
        if (pixel === 0) black++;
      }
    assert.ok(black > 200, "text line has visible ink");
  }
  const b = readOpenPaperBmp(
    await renderSpectraCard({
      orientation: 180,
      orientation_label: "Portrait",
    }),
  );
  for (let i = 0; i < a.length; i++) assert.equal(a[i], b[b.length - 1 - i]);
});
