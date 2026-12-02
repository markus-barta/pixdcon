/**
 * The e-ink renderer of the photo frames (src/frames/eink.js, PIXD-136).
 *
 * Inputs are made here with sharp (gradients, flat grey, markers); no photo
 * of anybody is part of the repository. Two golden pictures under
 * test/frames/frames/ are for looking at: the calibration wedge and a
 * synthetic scene, compared on their decoded pixels.
 *
 *   UPDATE_GOLDEN=1 node test/helpers/run.js "test/frames/*.test.js"   rewrite them
 */

import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { capHeight, hasGlyph, measure } from "../../src/frames/caption-font.js";
import {
  CAPTION,
  LEVELS,
  captionText,
  ditherTo8,
  fillCrop,
  renderEink,
  renderWedge,
} from "../../src/frames/eink.js";

const here = dirname(fileURLToPath(import.meta.url));
const FRAMES_DIR = resolve(here, "frames");
const OUT_DIR = resolve(here, "../.out");

/**
 * The grey values of a rendered PNG.
 * @param {Buffer} png
 * @returns {Promise<{width: number, height: number, grey: Uint8Array}>}
 */
async function decode(png) {
  const { data, info } = await sharp(png)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const grey = new Uint8Array(info.width * info.height);
  for (let i = 0; i < grey.length; i++) grey[i] = data[i * info.channels];
  return { width: info.width, height: info.height, grey };
}

/**
 * The chunks of a PNG, by type.
 * @param {Buffer} png
 * @returns {Map<string, Buffer>}
 */
function chunks(png) {
  /** @type {Map<string, Buffer>} */
  const found = new Map();
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    found.set(type, png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  return found;
}

/**
 * Mean grey of a rectangle.
 * @param {{width: number, grey: Uint8Array}} image
 * @param {number} x0 @param {number} y0 @param {number} x1 @param {number} y1 exclusive
 */
function mean(image, x0, y0, x1, y1) {
  let sum = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) sum += image.grey[y * image.width + x];
  }
  return sum / ((x1 - x0) * (y1 - y0));
}

/**
 * A greyscale JPEG: `paint(x, y)` gives each pixel's value.
 * @param {number} width @param {number} height @param {(x: number, y: number) => number} paint
 */
function greyJpeg(width, height, paint) {
  const raw = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw[y * width + x] = paint(x, y);
  }
  return sharp(raw, { raw: { width, height, channels: 1 } })
    .jpeg({ quality: 95 })
    .toBuffer();
}

/**
 * White with a black square `size` at (mx, my).
 * @param {number} width @param {number} height @param {number} mx @param {number} my @param {number} [size]
 */
function marked(width, height, mx, my, size = 100) {
  return greyJpeg(width, height, (x, y) =>
    x >= mx && x < mx + size && y >= my && y < my + size ? 0 : 255,
  );
}

/**
 * A colourful synthetic scene, lossless, `width` × `height`: gradients, a
 * disc, bars and fine stripes.
 * @param {number} width @param {number} height
 */
function scene(width, height) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 3;
      let r = (x * 255) / (width - 1);
      let g = (y * 255) / (height - 1);
      let b = 255 - r / 2;
      const dx = x - width * 0.35;
      const dy = y - height * 0.45;
      if (dx * dx + dy * dy < (height * 0.22) ** 2) {
        const shade = 60 + (120 * (dy + height * 0.22)) / (height * 0.44);
        r = shade;
        g = shade * 0.8;
        b = shade * 0.6;
      }
      if (
        x > width * 0.62 &&
        x < width * 0.92 &&
        y > height * 0.2 &&
        y < height * 0.8
      ) {
        const bar = Math.floor(((x - width * 0.62) / (width * 0.3)) * 8);
        r = g = b = (bar * 255) / 7;
      }
      if (y > height * 0.86 && x % 6 < 3) r = g = b = 20;
      raw[p] = Math.round(r);
      raw[p + 1] = Math.round(g);
      raw[p + 2] = Math.round(b);
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

/**
 * Compare a rendered PNG with a stored golden picture (decoded pixels), or
 * store it with UPDATE_GOLDEN=1.
 * @param {string} name @param {Buffer} png
 */
async function expectGolden(name, png) {
  const file = join(FRAMES_DIR, `${name}.png`);
  if (process.env.UPDATE_GOLDEN === "1") {
    await mkdir(FRAMES_DIR, { recursive: true });
    await writeFile(file, png);
    return;
  }
  let stored;
  try {
    stored = await readFile(file);
  } catch {
    assert.fail(
      `no golden picture ${name}.png yet; create it with UPDATE_GOLDEN=1 and look at it`,
    );
  }
  const expected = await decode(stored);
  const actual = await decode(png);
  assert.equal(actual.width, expected.width);
  assert.equal(actual.height, expected.height);
  let differing = 0;
  for (let i = 0; i < actual.grey.length; i++) {
    if (actual.grey[i] !== expected.grey[i]) differing++;
  }
  if (differing > 0) {
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(join(OUT_DIR, `frames-${name}.png`), png);
  }
  assert.equal(
    differing,
    0,
    `${name}: ${differing} pixels differ (rendered picture in test/.out/)`,
  );
}

const allowed = new Set(LEVELS);

test("LEVELS are the panel's 8 grey levels", () => {
  assert.deepEqual([...LEVELS], [0, 36, 73, 109, 146, 182, 219, 255]);
});

test("a photo becomes an 800×600 PNG with a 4-bit palette of exactly the 8 levels", async () => {
  const png = await renderEink(await scene(1200, 900), {});
  const meta = await sharp(png).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 800);
  assert.equal(meta.height, 600);
  assert.equal(meta.isPalette, true);
  assert.equal(meta.bitsPerSample, 4);
  const parts = chunks(png);
  const header = /** @type {Buffer} */ (parts.get("IHDR"));
  assert.equal(header[8], 4, "bit depth 4");
  assert.equal(header[9], 3, "colour type palette");
  assert.deepEqual(
    [.../** @type {Buffer} */ (parts.get("PLTE"))],
    LEVELS.flatMap((v) => [v, v, v]),
    "palette index i is LEVELS[i]",
  );
  const { grey } = await decode(png);
  const seen = new Set(grey);
  for (const value of seen)
    assert.ok(allowed.has(value), `grey ${value} is not a level`);
  assert.equal(seen.size, 8, "a varied scene uses all 8 levels");
  assert.ok(png.length < 120_000, `size ${png.length}`);
});

test("ditherTo8 gives only the 8 levels and keeps the mean (gamma 1)", () => {
  const width = 256;
  const height = 64;
  const ramp = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) ramp[y * width + x] = x;
  }
  const out = ditherTo8(ramp, width, height, 1);
  assert.equal(out.length, ramp.length);
  for (const value of out) assert.ok(allowed.has(value));
  const inMean = ramp.reduce((a, b) => a + b, 0) / ramp.length;
  const outMean = out.reduce((a, b) => a + b, 0) / out.length;
  assert.ok(Math.abs(inMean - outMean) < 1, `mean ${inMean} → ${outMean}`);
  // The input is not changed, and levels pass unchanged.
  assert.equal(ramp[255], 255);
  for (const level of LEVELS) {
    const flat = new Uint8Array(32 * 8).fill(level);
    assert.ok(
      ditherTo8(flat, 32, 8, 1).every((v) => v === level),
      `level ${level}`,
    );
  }
  assert.ok(ditherTo8(new Uint8Array(64).fill(0), 8, 8).every((v) => v === 0));
  assert.ok(
    ditherTo8(new Uint8Array(64).fill(255), 8, 8).every((v) => v === 255),
  );
  assert.throws(() => ditherTo8(ramp, 10, 10, 1), RangeError);
});

test("gamma 0.65 lifts the shadows: a dark ramp spreads over more levels than with 1.0", () => {
  const width = 320;
  const height = 40;
  const dark = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++)
      dark[y * width + x] = Math.floor((x * 64) / width);
  }
  const linear = ditherTo8(dark, width, height, 1);
  const lifted = ditherTo8(dark, width, height, 0.65);
  const levelsLinear = new Set(linear).size;
  const levelsLifted = new Set(lifted).size;
  assert.ok(
    levelsLifted > levelsLinear,
    `${levelsLifted} levels vs ${levelsLinear}`,
  );
  const meanOf = (/** @type {Uint8Array} */ a) =>
    a.reduce((s, v) => s + v, 0) / a.length;
  assert.ok(
    meanOf(lifted) > meanOf(linear) + 20,
    `${meanOf(lifted)} vs ${meanOf(linear)}`,
  );
  // Black stays black.
  assert.equal(lifted[0], 0);
});

test("fill keeps the focus region inside the crop", async () => {
  // Wide photo, marker near the right edge: a centred crop loses it.
  const wide = await marked(1600, 600, 1350, 250);
  const focus = { x: 1350 / 1600, y: 250 / 600, w: 100 / 1600, h: 100 / 600 };
  const centred = await decode(await renderEink(wide, { fit: "fill" }));
  assert.ok(
    centred.grey.every((v) => v === 255),
    "without focus the marker is cut away",
  );
  const kept = await decode(await renderEink(wide, { fit: "fill", focus }));
  // Crop 800…1600 of the photo: the marker lies at 550…650 × 250…350.
  assert.ok(mean(kept, 560, 260, 640, 340) < 30, "marker kept");
  assert.ok(mean(kept, 0, 0, 400, 600) > 250, "the rest is white");

  // Tall photo, marker near the bottom.
  const tall = await marked(600, 1600, 250, 1400);
  const tallFocus = {
    x: 250 / 600,
    y: 1400 / 1600,
    w: 100 / 600,
    h: 100 / 1600,
  };
  const lost = await decode(await renderEink(tall, { fit: "fill" }));
  assert.ok(lost.grey.every((v) => v === 255));
  const found = await decode(
    await renderEink(tall, { fit: "fill", focus: tallFocus }),
  );
  // Crop 0…600 × 1150…1600, scaled by 4/3: the marker at 333…467 × 333…467.
  assert.ok(mean(found, 345, 345, 455, 455) < 30, "marker kept");
});

test("fillCrop: centred across, 30 % of a tall photo's excess cut at the top, focus moved only as far as the edges demand", () => {
  assert.deepEqual(fillCrop(1600, 600, 800, 600), {
    left: 400,
    top: 0,
    width: 800,
    height: 600,
  });
  assert.deepEqual(fillCrop(600, 1600, 800, 600), {
    left: 0,
    top: 345,
    width: 600,
    height: 450,
  });
  assert.deepEqual(fillCrop(800, 600, 800, 600), {
    left: 0,
    top: 0,
    width: 800,
    height: 600,
  });
  // Focus near the right edge: the crop goes to the edge.
  assert.deepEqual(
    fillCrop(1600, 600, 800, 600, { x: 0.9, y: 0.4, w: 0.05, h: 0.2 }),
    { left: 800, top: 0, width: 800, height: 600 },
  );
  // Focus in the middle third: centred on it.
  assert.deepEqual(
    fillCrop(3000, 600, 800, 600, { x: 0.4, y: 0.2, w: 0.1, h: 0.5 }),
    { left: 950, top: 0, width: 800, height: 600 },
  );
  // A focus larger than the crop: centred on it.
  const big = fillCrop(1600, 600, 800, 600, { x: 0.25, y: 0, w: 0.75, h: 1 });
  assert.equal(big.left, 600);
  // A focus that fits always ends up inside the crop.
  for (const fx of [0, 0.1, 0.33, 0.5, 0.71, 0.9, 0.95]) {
    const f = { x: fx, y: 0.6, w: 0.05, h: 0.3 };
    const c = fillCrop(2000, 1500, 600, 800, f);
    assert.ok(
      c.left <= f.x * 2000 && c.left + c.width >= (f.x + f.w) * 2000,
      `x ${fx}`,
    );
    assert.ok(
      c.top <= f.y * 1500 && c.top + c.height >= (f.y + f.h) * 1500,
      `y ${fx}`,
    );
  }
});

test("fit shows the whole photo on paper white", async () => {
  const grey = await greyJpeg(1600, 600, () => 128);
  const png = await renderEink(grey, { fit: "fit" });
  const image = await decode(png);
  // 800×300 photo, centred: white above 150 and from 450 on.
  assert.ok(
    image.grey.subarray(0, 150 * 800).every((v) => v === 255),
    "top band white",
  );
  assert.ok(
    image.grey.subarray(450 * 800).every((v) => v === 255),
    "bottom band white",
  );
  const photoMean = mean(image, 0, 150, 800, 450);
  const expected = 255 * Math.pow(128 / 255, 0.65);
  assert.ok(
    Math.abs(photoMean - expected) < 3,
    `photo mean ${photoMean}, expected ${expected}`,
  );
});

for (const [orientation, corner] of /** @type {const} */ ([
  [0, "top-left"],
  [90, "bottom-left"],
  [180, "bottom-right"],
  [270, "top-right"],
])) {
  test(`orientation ${orientation}: the picture's top-left corner lands ${corner} in the buffer`, async () => {
    const portrait = orientation === 90 || orientation === 270;
    const input = await marked(
      portrait ? 600 : 800,
      portrait ? 800 : 600,
      0,
      0,
    );
    const image = await decode(await renderEink(input, { orientation }));
    assert.equal(image.width, 800);
    assert.equal(image.height, 600);
    const corners = {
      "top-left": mean(image, 0, 0, 60, 60),
      "top-right": mean(image, 740, 0, 800, 60),
      "bottom-left": mean(image, 0, 540, 60, 600),
      "bottom-right": mean(image, 740, 540, 800, 600),
    };
    for (const [name, value] of Object.entries(corners)) {
      if (name === corner) assert.ok(value < 30, `${name} dark (${value})`);
      else assert.ok(value > 240, `${name} white (${value})`);
    }
  });
}

test("the photo is turned upright by its EXIF orientation first", async () => {
  const upright = await marked(800, 600, 0, 0);
  // Stored turned 90° counter-clockwise, tagged 6 (show turned 90° clockwise).
  const stored = await sharp(upright)
    .rotate(270)
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 95 })
    .toBuffer();
  const meta = await sharp(stored).metadata();
  assert.equal(meta.orientation, 6);
  assert.equal(meta.width, 600);
  const image = await decode(await renderEink(stored, {}));
  assert.ok(mean(image, 0, 0, 60, 60) < 30, "marker top-left");
  assert.ok(mean(image, 740, 0, 800, 60) > 240);
});

test("captionText: year, German month, day", () => {
  assert.equal(captionText("off", "2026-05-17"), "");
  assert.equal(captionText("year", "2026-05-17"), "2026");
  assert.equal(captionText("month", "2026-05-17"), "Mai 2026");
  assert.equal(captionText("day", "2026-05-17"), "17. Mai 2026");
  assert.equal(captionText("day", "2026-03-07"), "7. März 2026");
  assert.equal(captionText("month", "2027-01-09"), "Jänner 2027", "Austrian, as the iPad frame writes it");
  assert.equal(captionText("day", "2026-05-17T09:30:00"), "17. Mai 2026");
  assert.equal(captionText("day", "2026-05"), "Mai 2026");
  assert.equal(captionText("month", "2026"), "2026");
  assert.equal(captionText("day", "2026-13-01"), "2026");
  assert.equal(captionText("day", "17.05.2026"), "");
  assert.equal(captionText("day", ""), "");
});

test("every character a caption can have is in the font", () => {
  const months = [
    "Jänner",
    "Februar",
    "März",
    "April",
    "Mai",
    "Juni",
    "Juli",
    "August",
    "September",
    "Oktober",
    "November",
    "Dezember",
  ];
  for (const char of new Set([..."0123456789. gamma", ...months.join("")])) {
    assert.ok(hasGlyph(char), `glyph ${char}`);
  }
});

test("the caption font file is what dev/caption-font.js makes of the TTF", async () => {
  const script = resolve(here, "../../dev/caption-font.js");
  const { stdout } = await promisify(execFile)(process.execPath, [script, "--check"], { timeout: 15000 });
  assert.match(stdout, /current/);
});

test("caption metrics: Cormorant Garamond SemiBold Italic at 32 px, kerned", () => {
  assert.ok(Math.abs(capHeight(32) - 20) < 0.05, `cap ${capHeight(32)}`);
  // Kerning pulls "AV" together.
  assert.ok(measure("AV", 28) < measure("A", 28) + measure("V", 28) - 2);
  // A character the font lacks takes the space's advance.
  assert.equal(measure("\u{1F600}", 28), measure(" ", 28));
});

test("the date caption on a plate: bottom left, anti-aliased, leaves the corners and the WAKE tab alone", async () => {
  const white = await greyJpeg(800, 600, () => 255);
  const plain = await decode(
    await renderEink(white, { date: "off", taken: "2026-05-17", overlay: "plate" }),
  );
  const dated = await decode(
    await renderEink(white, { date: "day", taken: "2026-05-17", overlay: "plate" }),
  );
  // Box: 12 px from the left and bottom edges, 38 px high (y 550…587).
  const { size, height, padX, margin } = CAPTION;
  const boxW = Math.ceil(measure("17. Mai 2026", size)) + 2 * padX;
  const box = { x0: margin, y0: 600 - margin - height, x1: margin + boxW, y1: 600 - margin };
  assert.equal(box.y0, 550, "the box starts below the firmware's WAKE tab (y 503…547)");
  let changed = 0;
  let black = 0;
  for (let y = 0; y < 600; y++) {
    for (let x = 0; x < 800; x++) {
      const i = y * 800 + x;
      if (plain.grey[i] === dated.grey[i]) continue;
      changed++;
      if (dated.grey[i] === 0) black++;
      assert.ok(
        x >= box.x0 + padX - 2 && x < box.x1 - padX + 2 && y >= box.y0 + 4 && y < box.y1 - 1,
        `pixel ${x},${y} changed outside the caption's text area`,
      );
      assert.ok(dated.grey[i] < 255, "text is darker than the paper");
    }
  }
  assert.ok(black > 300, `${black} black text pixels`);
  assert.ok(changed > black, "anti-aliased edges in grey");
  // Nothing above y 550 changes: the tab area and the photo stay as they were.
  for (let i = 0; i < 550 * 800; i++) assert.equal(dated.grey[i], plain.grey[i]);
  // Plate corners (top right and bottom right, 120×80) untouched.
  assert.equal(mean(dated, 680, 0, 800, 80), 255);
  assert.equal(mean(dated, 680, 520, 800, 600), 255);

  // On a photo the box is white around the text, and the photo goes on outside it.
  const grey = await greyJpeg(800, 600, () => 100);
  const photo = await decode(
    await renderEink(grey, { date: "day", taken: "2026-05-17", overlay: "plate" }),
  );
  for (let x = box.x0 + 8; x < box.x1 - 8; x++) {
    assert.equal(photo.grey[(box.y0 + 2) * 800 + x], 255, `paper at ${x},${box.y0 + 2}`);
  }
  let inked = 0;
  for (let y = box.y0; y < box.y1; y++) {
    for (let x = box.x0; x < box.x1; x++) if (photo.grey[y * 800 + x] === 0) inked++;
  }
  assert.ok(inked > 300);
  const outside = new Set(
    photo.grey.subarray(
      (box.y0 - 4) * 800 + box.x0,
      (box.y0 - 4) * 800 + box.x1,
    ),
  );
  assert.ok(outside.size > 1, "dithered photo above the box");
});

test("the subtle caption: no box, black text over a white shadow 1 and 2 px below, same place", async () => {
  const grey = await greyJpeg(800, 600, () => 60);
  const plain = await decode(await renderEink(grey, { date: "off", taken: "2026-05-17", overlay: "subtle" }));
  const dated = await decode(await renderEink(grey, { date: "day", taken: "2026-05-17", overlay: "subtle" }));
  const plate = await decode(await renderEink(grey, { date: "day", taken: "2026-05-17", overlay: "plate" }));
  const { size, height, padX, margin } = CAPTION;
  const boxW = Math.ceil(measure("17. Mai 2026", size)) + 2 * padX;
  const box = { x0: margin, y0: 600 - margin - height, x1: margin + boxW, y1: 600 - margin };
  let black = 0;
  let white = 0;
  for (let y = 0; y < 600; y++) {
    for (let x = 0; x < 800; x++) {
      const i = y * 800 + x;
      if (plain.grey[i] === dated.grey[i]) continue;
      assert.ok(
        x >= box.x0 + padX - 4 && x < box.x1 - padX + 4 && y >= box.y0 + 2 && y < box.y1 + 4,
        `pixel ${x},${y} changed outside the text and its shadow`,
      );
      if (dated.grey[i] === 0) black++;
      if (dated.grey[i] === 255) white++;
    }
  }
  assert.ok(black > 300, `${black} black text pixels`);
  assert.ok(white > 50, `${white} white shadow pixels`);
  // No plate: the dithered photo goes on in the box's top padding.
  const row = dated.grey.subarray((box.y0 + 2) * 800 + box.x0, (box.y0 + 2) * 800 + box.x1);
  assert.ok(new Set(row).size > 1 && !row.every((v) => v === 255), "no white box");
  // The text sits where the plate's text sits: same black pixels.
  for (let i = 0; i < dated.grey.length; i++) {
    if (plate.grey[i] === 0 && dated.grey[i] !== 0) {
      const x = i % 800;
      const y = Math.floor(i / 800);
      assert.fail(`plate text at ${x},${y} is not black in subtle`);
    }
  }
});

test("the number sits bottom right, smaller, on the date's baseline, in the overlay style", async () => {
  const grey = await greyJpeg(800, 600, () => 60);
  const plain = await decode(await renderEink(grey, {}));
  for (const overlay of /** @type {const} */ (["subtle", "plate"])) {
    const numbered = await decode(await renderEink(grey, { number: "15/196", overlay }));
    let changed = 0;
    let black = 0;
    for (let i = 0; i < numbered.grey.length; i++) {
      if (numbered.grey[i] === plain.grey[i]) continue;
      changed++;
      if (numbered.grey[i] === 0) black++;
      const x = i % 800;
      const y = Math.floor(i / 800);
      assert.ok(x >= 640 && x < 788 && y >= 550 && y < 592, `${overlay}: pixel ${x},${y} outside the bottom-right corner`);
    }
    assert.ok(black > 60, `${overlay}: ${black} black pixels`);
    if (overlay === "plate") assert.equal(numbered.grey[560 * 800 + 784], 255, "the plate is white at its right end");
    assert.ok(changed > black);
  }
});

test("the caption follows the picture: orientation 90 puts it along the buffer's right edge, at the bottom", async () => {
  const white = await greyJpeg(600, 800, () => 255);
  const image = await decode(
    await renderEink(white, {
      orientation: 90,
      date: "year",
      taken: "2026-05-17",
    }),
  );
  // Picture box x 12…, y 750…788 (600×800); in the buffer x = py, y = 599 - px.
  let black = 0;
  for (let i = 0; i < image.grey.length; i++) {
    if (image.grey[i] === 255) continue;
    const x = i % 800;
    const y = Math.floor(i / 800);
    assert.ok(x >= 750 && x < 788 && y > 500 && y < 588, `ink at ${x},${y}`);
    if (image.grey[i] === 0) black++;
  }
  assert.ok(black > 100);
});

test("the same input and options give the same bytes; a path works like a buffer", async () => {
  const input = await scene(1000, 750);
  const options = /** @type {const} */ ({
    fit: "fill",
    focus: { x: 0.2, y: 0.3, w: 0.2, h: 0.3 },
    date: "day",
    taken: "2026-05-17",
    orientation: 270,
  });
  const a = await renderEink(input, options);
  const b = await renderEink(input, options);
  assert.ok(a.equals(b));
  await mkdir(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, "frames-scene-input.png");
  await writeFile(file, input);
  assert.ok((await renderEink(file, options)).equals(a));
});

test("options out of range are refused", async () => {
  const input = await greyJpeg(80, 60, () => 128);
  await assert.rejects(
    renderEink(input, { orientation: /** @type {any} */ (45) }),
    RangeError,
  );
  await assert.rejects(
    renderEink(input, { fit: /** @type {any} */ ("stretch") }),
    RangeError,
  );
  await assert.rejects(renderEink(input, { gamma: 0 }), RangeError);
  await assert.rejects(
    renderEink(input, { date: /** @type {any} */ ("week") }),
    RangeError,
  );
  await assert.rejects(renderEink(input, { width: 10 }), RangeError);
  await assert.rejects(
    renderEink(input, { locale: /** @type {any} */ ("en") }),
    RangeError,
  );
  await assert.rejects(
    renderEink(input, { overlay: /** @type {any} */ ("box") }),
    RangeError,
  );
  await assert.rejects(renderEink(input, { number: "<script>" }), RangeError);
});

test("the calibration wedge: steps, ramp and the 8 levels, through the same gamma", async () => {
  const png = await renderWedge({});
  const meta = await sharp(png).metadata();
  assert.equal(meta.width, 800);
  assert.equal(meta.height, 600);
  assert.equal(meta.isPalette, true);
  assert.equal(meta.bitsPerSample, 4);
  const image = await decode(png);
  assert.equal(new Set(image.grey).size, 8);
  for (const v of image.grey) assert.ok(allowed.has(v));
  // The level patches (bottom band, 100 px each), undithered.
  for (let i = 0; i < 8; i++) {
    assert.equal(image.grey[475 * 800 + i * 100 + 50], LEVELS[i], `patch ${i}`);
  }
  // Step 3 (input 51): gamma 0.65 lifts it to about 90, gamma 1 leaves it at 51.
  const lifted = mean(image, 155, 10, 195, 260);
  const linear = mean(
    await decode(await renderWedge({ gamma: 1 })),
    155,
    10,
    195,
    260,
  );
  assert.ok(
    Math.abs(lifted - 255 * Math.pow(51 / 255, 0.65)) < 4,
    `lifted ${lifted}`,
  );
  assert.ok(Math.abs(linear - 51) < 4, `linear ${linear}`);
  // Portrait: still the 800×600 buffer.
  const portrait = await sharp(
    await renderWedge({ orientation: 90 }),
  ).metadata();
  assert.equal(portrait.width, 800);
  assert.equal(portrait.height, 600);
  await expectGolden("wedge-gamma-0.65", png);
});

test("golden: a synthetic scene, filled, with the date", async () => {
  // 800×600 lossless input: no resampling, so the picture is the same on every platform.
  const png = await renderEink(await scene(800, 600), {
    date: "day",
    taken: "2026-05-17",
  });
  await expectGolden("scene-fill-day", png);
});

test("png header: 800×600, palette (type 3), 4 bit, no interlace (the Inkplate refuses Adam7), CRCs valid", async () => {
  const { renderWedge } = await import("../../src/frames/eink.js");
  const { crc32 } = await import("node:zlib");
  const png = await renderWedge({ gamma: 0.65 });
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.toString("latin1", 12, 16), "IHDR");
  assert.deepEqual(
    [png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25], png[26], png[27], png[28]],
    [800, 600, 4, 3, 0, 0, 0],
    "width, height, bit depth, colour type, compression, filter, interlace",
  );
  // Every chunk's CRC matches.
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const body = png.subarray(at + 4, at + 8 + length);
    assert.equal(png.readUInt32BE(at + 8 + length), crc32(body) >>> 0, `CRC of ${body.toString("latin1", 0, 4)}`);
    at += 12 + length;
  }
});
