/**
 * OpenPaper's pixel captions (PIXD-194; src/frames/pixel-font.js and its
 * use in spectra.js): the two fonts, the three edges dot by dot on small
 * synthetic pictures, their place in a whole render at 90° and 180°, and
 * the Classic caption exactly as it was.
 *
 * Synthetic pictures and gradients only.
 *
 * Owner: frames worker.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { CAPTION_EDGES, CAPTION_FONTS, CHARACTERS, PIXEL_FONTS, drawPixelCaption, pixelText } from "../../src/frames/pixel-font.js";
import { HEIGHT, WIDTH, renderSpectra, spectraPreview } from "../../src/frames/spectra.js";
import { readOpenPaperBmp } from "../helpers/openpaper-frame.js";

/** The characters a caption needs (the date in German, the number, the comparison's labels). */
const NEEDED = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÜ0123456789./ ·-#"];
const FONTS = /** @type {const} */ (["tiny", "small"]);

/** A mask as rows of "#" and ".". @param {{mask: Uint8Array, width: number, height: number}} m */
const rows = ({ mask, width, height }) =>
  Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => (mask[y * width + x] ? "#" : ".")).join(""));

/** A picture as rows: "." the background, "W" white, "K" black, else the ink index. @param {Uint8Array} p @param {number} w @param {number} h @param {number} ground */
const art = (p, w, h, ground) =>
  Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => { const v = p[y * w + x]; return v === ground ? "." : v === 6 ? "W" : v === 0 ? "K" : String(v); }).join(""));

test("pixel fonts: every character a caption needs, in both fonts; rows of one width, only dots and gaps, as tall as the font or one row taller for an umlaut", () => {
  assert.deepEqual(CAPTION_FONTS, ["classic", "tiny", "small"]);
  assert.deepEqual(CAPTION_EDGES, ["none", "shadow", "ring"]);
  assert.deepEqual([...CHARACTERS, " "].sort(), [...NEEDED].sort(), "the module's list is the caption's");
  for (const name of FONTS) {
    const font = PIXEL_FONTS[name];
    assert.deepEqual(Object.keys(font.glyphs).sort(), [...NEEDED].sort(), `${name}: no glyph more, none missing`);
    for (const [char, glyph] of Object.entries(font.glyphs)) {
      const umlaut = "ÄÖÜ".includes(char);
      assert.equal(glyph.length, font.height + (umlaut ? 1 : 0), `${name} ${char}: rows`);
      assert.ok(glyph.every((line) => line.length === glyph[0].length && /^[#.]+$/.test(line)), `${name} ${char}: one width, # and . only`);
      if (char !== " ") assert.ok(glyph.some((line) => line.includes("#")), `${name} ${char}: has dots`);
      else assert.ok(glyph.every((line) => !line.includes("#")), `${name}: the space is empty`);
      // The bottom row is the baseline: every letter and digit stands on it (the signs may not, "·" and "-").
      if (/[A-Z0-9ÄÖÜ#]/.test(char)) assert.ok(glyph.at(-1)?.includes("#"), `${name} ${char}: on the baseline`);
    }
    // An umlaut: two dots on its top row, then a free row, then its letter, one row shorter than the capitals.
    for (const char of "ÄÖÜ") {
      const glyph = font.glyphs[char];
      assert.equal((glyph[0].match(/#/g) ?? []).length, 2, `${name} ${char}: two dots`);
      assert.ok(!glyph[1].includes("#"), `${name} ${char}: a gap under the dots`);
    }
  }
  // The 3×5 shapes as the panel renders showed them (make2.mjs F35); M, N and W wider so they read.
  const tiny = PIXEL_FONTS.tiny.glyphs;
  assert.deepEqual([tiny.A, tiny.E, tiny.R, tiny.Z, tiny[2], tiny[7]], [[".#.", "#.#", "###", "#.#", "#.#"], ["###", "#..", "##.", "#..", "###"], ["##.", "#.#", "##.", "#.#", "#.#"], ["###", "..#", ".#.", "#..", "###"], ["###", "..#", "###", "#..", "###"], ["###", "..#", ".#.", ".#.", ".#."]]);
  assert.deepEqual([tiny.M[0].length, tiny.N[0].length, tiny.W[0].length, tiny[" "][0].length, tiny["."][0].length], [5, 4, 5, 2, 1]);
});

test("pixel fonts: width is the glyphs' widths plus one dot between letters; upper-cased; an umlaut adds a row above and keeps the baseline; an unknown character is a space and never throws", () => {
  const width = (/** @type {string} */ text, /** @type {"tiny"|"small"} */ name) => {
    const glyphs = [...text.toUpperCase()].map((c) => PIXEL_FONTS[name].glyphs[c] ?? PIXEL_FONTS[name].glyphs[" "]);
    return glyphs.reduce((sum, g) => sum + g[0].length, 0) + Math.max(0, glyphs.length - 1);
  };
  // "17. MÄRZ 2026" in tiny: 1 7 . ␠ M Ä R Z ␠ 2 0 2 6 → 3+3+1+2+5+3+3+3+2+3+3+3+3 = 37 dots of glyphs, 12 gaps.
  assert.equal(pixelText("17. März 2026", "tiny").width, 49);
  assert.equal(pixelText("17. März 2026", "tiny").width, width("17. MÄRZ 2026", "tiny"));
  assert.equal(pixelText("15/196", "tiny").width, 6 * 3 + 5);
  assert.equal(pixelText("15/196", "small").width, width("15/196", "small"));
  assert.equal(pixelText("Jänner 2026", "small").width, width("JÄNNER 2026", "small"));
  assert.deepEqual(pixelText("A", "tiny").width, 3);
  assert.equal(pixelText("", "tiny").width, 0);
  assert.equal(pixelText("", "tiny").height, 0);
  // Upper-cased first: the same dots.
  assert.deepEqual(rows(pixelText("märz", "tiny")), rows(pixelText("MÄRZ", "tiny")));
  // Without an umlaut the text is as tall as the font; with one, a row taller, and the rest is the same on the baseline.
  for (const name of FONTS) {
    const h = PIXEL_FONTS[name].height;
    assert.equal(pixelText("MAI 2026", name).height, h);
    const plain = rows(pixelText("MARZ", name));
    const umlaut = rows(pixelText("MÄRZ", name));
    assert.equal(umlaut.length, h + 1);
    const a = PIXEL_FONTS[name].glyphs.A[0].length;
    const m = PIXEL_FONTS[name].glyphs.M[0].length;
    // M stands where it stood, on the same rows; Ä's own column holds its glyph, bottom-aligned.
    for (let y = 0; y < h; y++) assert.equal(umlaut[y + 1].slice(0, m), plain[y].slice(0, m), `${name}: M on row ${y}`);
    assert.equal(umlaut.slice(1).map((line) => line.slice(m + a + 1)).join("|"), plain.map((line) => line.slice(m + a + 1)).join("|"), `${name}: RZ unchanged`);
    assert.deepEqual(umlaut.map((line) => line.slice(m + 1, m + 1 + a)), [...PIXEL_FONTS[name].glyphs["Ä"]]);
    assert.ok(!umlaut[0].slice(0, m).includes("#"), `${name}: the row above is the umlaut's alone`);
    // The en dash of a comparison label is the hyphen.
    assert.deepEqual(rows(pixelText("A–B", name)), rows(pixelText("A-B", name)));
  }
  // Unknown characters: as wide as a space, and empty.
  for (const odd of ["€", "@", "📷", "\u0000", "\t", "é", "?"])
    for (const name of FONTS) {
      assert.doesNotThrow(() => pixelText(`1${odd}2`, name), JSON.stringify(odd));
      assert.deepEqual(rows(pixelText(`1${odd}2`, name)), rows(pixelText("1 2", name)), `${name} ${JSON.stringify(odd)} draws as a space`);
    }
  const picture = new Uint8Array(40 * 20).fill(3);
  assert.doesNotThrow(() => drawPixelCaption(picture, 40, 20, "€@📷", { font: "tiny", edge: "ring", inset: 2, right: false }));
  assert.ok(picture.every((v) => v === 3), "only unknown characters: nothing is drawn");
});

test("pixel caption edges, dot by dot: white letters; a shadow one dot right and down where the letters are not; a ring on their eight neighbours, never over them; all inside the inset", () => {
  const w = 9;
  const h = 10;
  const ground = 3;
  /** @param {"none"|"shadow"|"ring"} edge @param {boolean} [right] */
  const draw = (edge, right = false) => {
    const picture = new Uint8Array(w * h).fill(ground);
    drawPixelCaption(picture, w, h, "1", { font: "tiny", edge, inset: 1, right });
    return art(picture, w, h, ground);
  };
  // "1" of the 3×5 font, its box one dot wider all round, the box's bottom left on the inset (1, 8).
  assert.deepEqual(draw("none"), [
    ".........",
    ".........",
    ".........",
    "...W.....",
    "..WW.....",
    "...W.....",
    "...W.....",
    "..WWW....",
    ".........",
    ".........",
  ]);
  assert.deepEqual(draw("shadow"), [
    ".........",
    ".........",
    ".........",
    "...W.....",
    "..WWK....",
    "...WK....",
    "...WK....",
    "..WWW....",
    "...KKK...",
    ".........",
  ]);
  assert.deepEqual(draw("ring"), [
    ".........",
    ".........",
    "..KKK....",
    ".KKWK....",
    ".KWWK....",
    ".KKWK....",
    ".KKWKK...",
    ".KWWWK...",
    ".KKKKK...",
    ".........",
  ]);
  // Bottom right (the number): the box's right edge on the inset, x = 7.
  assert.deepEqual(draw("ring", true), [
    ".........",
    ".........",
    "....KKK..",
    "...KKWK..",
    "...KWWK..",
    "...KKWK..",
    "...KKWKK.",
    "...KWWWK.",
    "...KKKKK.",
    ".........",
  ]);

  // The same rules on longer texts with umlauts in both fonts, against their masks: every letter dot is white, every
  // edge dot is black and off the letters, a shadow dot is exactly one under-right of a letter dot, a ring dot touches
  // one; nothing else changes.
  for (const name of FONTS)
    for (const edge of /** @type {const} */ (["none", "shadow", "ring"]))
      for (const right of [false, true]) {
        const W = 160;
        const H = 30;
        const inset = 4;
        const text = "Jänner · Über 15/196 – Öl #3";
        const picture = new Uint8Array(W * H).fill(ground);
        drawPixelCaption(picture, W, H, text, { font: name, edge, inset, right });
        const { mask, width, height } = pixelText(text, name);
        const x0 = right ? W - inset - 1 - width : inset + 1;
        const y0 = H - inset - 1 - height;
        const on = (/** @type {number} */ x, /** @type {number} */ y) => {
          const mx = x - x0;
          const my = y - y0;
          return mx >= 0 && my >= 0 && mx < width && my < height && mask[my * width + mx] === 1;
        };
        const inside = (/** @type {number} */ x, /** @type {number} */ y) => x >= inset && y >= inset && x < W - inset && y < H - inset;
        let white = 0;
        let black = 0;
        for (let y = 0; y < H; y++)
          for (let x = 0; x < W; x++) {
            const v = picture[y * W + x];
            const label = `${name} ${edge} ${right ? "right" : "left"} (${x}, ${y})`;
            if (on(x, y) && inside(x, y)) {
              assert.equal(v, 6, label);
              white++;
              continue;
            }
            const near = [-1, 0, 1].some((dy) => [-1, 0, 1].some((dx) => (dx || dy) && on(x + dx, y + dy)));
            const expected = !inside(x, y) || on(x, y) ? ground : edge === "shadow" ? (on(x - 1, y - 1) ? 0 : ground) : edge === "ring" ? (near ? 0 : ground) : ground;
            assert.equal(v, expected, label);
            if (v === 0) black++;
          }
        assert.equal(white, mask.reduce((sum, v) => sum + v, 0), `${name} ${edge}: every letter dot is in the picture`);
        assert.equal(black > 0, edge !== "none", `${name} ${edge}: an edge or none`);
      }
});

test("pixel captions stay out of the inset and inside the picture: a text wider than the picture is cut, never wrapped to another row", () => {
  for (const name of FONTS)
    for (const edge of /** @type {const} */ (["none", "shadow", "ring"]))
      for (const inset of [0, 3])
        for (const right of [false, true]) {
          const w = 21;
          const h = 14;
          const picture = new Uint8Array(w * h).fill(2);
          drawPixelCaption(picture, w, h, "17. MÄRZ 2026 · 155/196", { font: name, edge, inset, right });
          let changed = 0;
          for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) {
              if (picture[y * w + x] === 2) continue;
              changed++;
              assert.ok(x >= inset && y >= inset && x < w - inset && y < h - inset, `${name} ${edge} inset ${inset}: (${x}, ${y})`);
              // Only the rows of the caption's box: one dot round the letters, at the bottom.
              assert.ok(y >= h - inset - 2 - pixelText("Ä", name).height, `${name} ${edge}: row ${y} is the caption's`);
            }
          assert.ok(changed > 0);
        }
  // An inset as wide as the picture leaves no room: nothing is drawn, nothing throws.
  const full = new Uint8Array(10 * 10).fill(2);
  drawPixelCaption(full, 10, 10, "2026", { font: "small", edge: "ring", inset: 5, right: false });
  assert.ok(full.every((v) => v === 2));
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
  return sharp(rgb, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

test("Spectra caption: Classic named explicitly is the picture before PIXD-194, byte for byte (the golden of main), whatever edge is stored; a pixel font is a different picture", async () => {
  const source = await synthetic();
  // The options of the Spectra golden (spectra.test.js), whose PNG main wrote.
  const options = { orientation: /** @type {const} */ (0), date: /** @type {const} */ ("day"), taken: "2026-05-17", number: "2/4", caption_inset: 36 };
  const classic = await renderSpectra(source, { ...options, caption_font: "classic", caption_edge: "none" });
  const golden = await sharp(await readFile(join(import.meta.dirname, "frames", "spectra-photo-0.png"))).raw().toBuffer();
  assert.deepEqual(await sharp(await spectraPreview(classic)).raw().toBuffer(), golden, "the golden's pixels");
  // Full file, including the header. Generated with renderSpectra at 784366f.
  assert.equal(classic.length, 118 + (WIDTH * HEIGHT) / 2);
  assert.equal(createHash("sha256").update(classic).digest("hex"), "24e7536dba39ee23587cf72d45029e6c2c14b7abbc086f4c8912288385c0536b");
  // Unnamed is Classic too, the renderer's own: the Spectra golden test renders these options against the same file.
  const tiny = readOpenPaperBmp(await renderSpectra(source, { ...options, caption_font: "tiny", caption_edge: "ring" }));
  const before = readOpenPaperBmp(classic);
  let differ = 0;
  for (let i = 0; i < before.length; i++) if (before[i] !== tiny[i]) differ++;
  assert.ok(differ > 0);
  await assert.rejects(renderSpectra(source, { ...options, caption_font: /** @type {any} */ ("huge") }), RangeError);
  await assert.rejects(renderSpectra(source, { ...options, caption_font: "tiny", caption_edge: /** @type {any} */ ("glow") }), RangeError);
});

for (const [orientation, font, edge] of /** @type {const} */ ([[90, "tiny", "ring"], [180, "small", "shadow"]]))
  test(`Spectra caption, orientation ${orientation}: ${font} with ${edge} stands upright at the bottom of the turned picture, date left and number right, inside the inset`, async () => {
    const inset = 40;
    const bmp = await renderSpectra(await synthetic(), {
      orientation, date: "day", taken: "2026-03-17", number: "15/196", caption_inset: inset, caption_font: font, caption_edge: edge,
    });
    const buffer = readOpenPaperBmp(bmp);
    // The upright picture is landscape at 90 (1600×1200), portrait at 180; the buffer is always 1200×1600 portrait.
    const pw = orientation === 90 ? HEIGHT : WIDTH;
    const ph = orientation === 90 ? WIDTH : HEIGHT;
    /** The buffer's ink at an upright (x, y): 90 turns counter-clockwise into the buffer, 180 turns it round. */
    const at = (/** @type {number} */ x, /** @type {number} */ y) =>
      orientation === 90 ? buffer[(pw - 1 - x) * WIDTH + y] : buffer[(ph - 1 - y) * WIDTH + (pw - 1 - x)];
    for (const [text, right] of /** @type {const} */ ([["17. MÄRZ 2026", false], ["15/196", true]])) {
      const { mask, width, height } = pixelText(text, font);
      const x0 = right ? pw - inset - 1 - width : inset + 1;
      const y0 = ph - inset - 1 - height;
      const dot = (/** @type {number} */ x, /** @type {number} */ y) => x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 1;
      let edged = 0;
      for (let y = -1; y <= height; y++)
        for (let x = -1; x <= width; x++) {
          const near = edge === "shadow" ? dot(x - 1, y - 1) : [-1, 0, 1].some((dy) => [-1, 0, 1].some((dx) => (dx || dy) && dot(x + dx, y + dy)));
          if (dot(x, y)) assert.equal(at(x0 + x, y0 + y), 6, `${text}: letter (${x}, ${y})`);
          else if (near) {
            assert.equal(at(x0 + x, y0 + y), 0, `${text}: ${edge} (${x}, ${y})`);
            edged++;
          }
        }
      assert.ok(edged > 0);
      // The box sits on the inset: its bottom row is the last one inside it.
      assert.equal(y0 + height, ph - inset - 1);
    }
  });
