import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  CALIBRATION,
  ditherSpectra,
  renderSpectra,
  renderSpectraCard,
  spectraPreview,
} from "../../src/frames/spectra.js";
import { readOpenPaperBmp } from "../helpers/openpaper-frame.js";
// Browser modules follow the existing page tests' dynamic-import boundary.
/** @type {any} */
const { openPaperUrl, photoPickerHtml } = await import(
  new URL("../../web/frames/openpaper.js", import.meta.url).href
);
/** @type {any} */
const { chipsHtml, factsHtml, captionHtml } = await import(
  new URL("../../web/frames/parts.js", import.meta.url).href
);
/** @type {any} */
const { formHtml } = await import(
  new URL("../../web/frames/settings.js", import.meta.url).href
);
import { CLIENT_TYPES, defaultsOf } from "../../src/frames/schema.js";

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
    test(`Spectra golden: ${card ? "test card" : "synthetic photo"}, orientation ${orientation}`, async () => {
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
      assert.ok(
        performance.now() - start < 3000,
        "render under 3 seconds on this Mac",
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
  ])
    assert.ok(form.includes(`data-key="${key}"`), key);
  assert.doesNotMatch(form, /data-key="gamma"/);
  assert.match(
    captionHtml(frame, { offered: true, taken: "2026-01-01" }, Date.now()),
    /Offered to the frame/,
  );
  assert.match(
    photoPickerHtml([{ guid: "a", taken: "<synthetic>" }], "paper"),
    /&lt;synthetic&gt;/,
  );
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
