#!/usr/bin/env node
/**
 * Writes vendor/fonts/caption/caption.json, the glyph outlines the e-ink
 * renderer (src/frames/eink.js, src/frames/caption-font.js) draws its captions
 * with, from the font next to it: Cormorant Garamond Italic, the face the
 * iPad frame sets its date in (omarchy-picture-frame, tablet/fonts), here
 * the SemiBold (600) instance so its hairlines hold on the 8 grey levels of
 * e-paper. SIL OFL 1.1, see OFL.txt next to it.
 *
 *   node dev/caption-font.js                      write the file
 *   node dev/caption-font.js --check              exit 1 when the file is not what the font gives
 *   node dev/caption-font.js --font F --out J     another font, for trying one
 *
 * The controller reads only the JSON: no font library at runtime, no
 * fontconfig, and the same pixels on every platform. opentype.js is a
 * devDependency for this script alone.
 *
 * Per character: the advance and the outline in font units, y down, the pen
 * at the origin on the baseline (opentype.js 2.0's toPathData flips y unless
 * told not to, so flipY: false keeps getPath's y-down outline; M, L, Q and Z:
 * the font must have TrueType outlines, the rasteriser takes no cubic
 * curves). Kerning: the pairs of the character set
 * whose kerned advance differs from the sum of the two, ligatures off, so a
 * caption is always one glyph per character.
 */

import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// opentype.js ships no types; this script uses parse, glyph paths and names.
/** @type {any} */
const opentype = createRequire(import.meta.url)("opentype.js");

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "vendor", "fonts", "caption");
/** @param {string} flag */
const arg = (flag) => {
  const at = process.argv.indexOf(flag);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const FONT = arg("--font") ?? join(dir, "CormorantGaramond-SemiBoldItalic.ttf");
const OUT = arg("--out") ?? join(dir, "caption.json");

/** Printable ASCII and the German letters; a caption holds nothing else. */
const CHARS = [
  ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)),
  ..."äöüÄÖÜß–",
];

/**
 * The horizontal kerning of the GPOS "kern" feature, read from the font's
 * bytes: opentype.js 2.0 skips Extension lookups (type 9), and fonts built
 * with fontmake keep their pair adjustments (type 2, formats 1 and 2) inside them. Subtables are
 * tried in order: a format 1 subtable applies when it lists the pair, a
 * format 2 subtable whenever it covers the left glyph (as shapers do).
 * @param {Buffer} bytes
 * @returns {(left: number, right: number) => number} XAdvance of the first glyph, font units
 */
function gposKerning(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (/** @type {number} */ at) => view.getUint16(at);
  const i16 = (/** @type {number} */ at) => view.getInt16(at);
  let gpos = -1;
  for (let i = 0, n = u16(4); i < n; i++) {
    const record = 12 + i * 16;
    if (bytes.toString("latin1", record, record + 4) === "GPOS") gpos = view.getUint32(record + 8);
  }
  if (gpos < 0) return () => 0;
  const featureList = gpos + u16(gpos + 6);
  const lookupList = gpos + u16(gpos + 8);
  /** @type {Set<number>} */
  const lookups = new Set();
  for (let i = 0, n = u16(featureList); i < n; i++) {
    const record = featureList + 2 + i * 6;
    if (bytes.toString("latin1", record, record + 4) !== "kern") continue;
    const feature = featureList + u16(record + 4);
    for (let j = 0, m = u16(feature + 2); j < m; j++) lookups.add(u16(feature + 4 + j * 2));
  }
  /** @param {number} table @param {number} glyph */
  const coverage = (table, glyph) => {
    if (u16(table) === 1) {
      for (let i = 0, n = u16(table + 2); i < n; i++) if (u16(table + 4 + i * 2) === glyph) return i;
      return -1;
    }
    for (let i = 0, n = u16(table + 2); i < n; i++) {
      const range = table + 4 + i * 6;
      if (glyph >= u16(range) && glyph <= u16(range + 2)) return u16(range + 4) + glyph - u16(range);
    }
    return -1;
  };
  /** @param {number} table @param {number} glyph */
  const classOf = (table, glyph) => {
    if (u16(table) === 1) {
      const start = u16(table + 2);
      return glyph >= start && glyph < start + u16(table + 4) ? u16(table + 6 + (glyph - start) * 2) : 0;
    }
    for (let i = 0, n = u16(table + 2); i < n; i++) {
      const range = table + 4 + i * 6;
      if (glyph >= u16(range) && glyph <= u16(range + 2)) return u16(range + 4);
    }
    return 0;
  };
  const size = (/** @type {number} */ format) => {
    let bits = 0;
    for (let f = format; f; f >>= 1) bits += f & 1;
    return bits * 2;
  };
  /** XAdvance of a value record, 0 when the format has none. */
  const xAdvance = (/** @type {number} */ at, /** @type {number} */ format) => {
    if (!(format & 4)) return 0;
    return i16(at + size(format & 3));
  };
  /** @type {number[]} pair adjustment subtables, Extension lookups unwrapped */
  const subtables = [];
  for (const index of [...lookups].sort((a, b) => a - b)) {
    const lookup = lookupList + u16(lookupList + 2 + index * 2);
    const type = u16(lookup);
    for (let i = 0, n = u16(lookup + 4); i < n; i++) {
      const sub = lookup + u16(lookup + 6 + i * 2);
      if (type === 2) subtables.push(sub);
      else if (type === 9 && u16(sub + 2) === 2) subtables.push(sub + view.getUint32(sub + 4));
    }
  }
  return (left, right) => {
    for (const sub of subtables) {
      const format = u16(sub);
      const covered = coverage(sub + u16(sub + 2), left);
      if (covered < 0) continue;
      const vf1 = u16(sub + 4);
      const vf2 = u16(sub + 6);
      if (format === 1) {
        const set = sub + u16(sub + 10 + covered * 2);
        const record = 2 + size(vf1) + size(vf2);
        for (let i = 0, n = u16(set); i < n; i++) {
          const at = set + 2 + i * record;
          if (u16(at) === right) return xAdvance(at + 2, vf1);
        }
        continue;
      }
      const class1 = classOf(sub + u16(sub + 8), left);
      const class2 = classOf(sub + u16(sub + 10), right);
      const class2Count = u16(sub + 14);
      const record = size(vf1) + size(vf2);
      return xAdvance(sub + 16 + (class1 * class2Count + class2) * record, vf1);
    }
    return 0;
  };
}

/**
 * An outline as compact path data, whole font units. opentype.js's
 * `toPathData` sets no space before a negative number (its sign parts it
 * from the number before) and decides so before it rounds: a coordinate
 * from -0.5 to just below 0 was written as "0" with no space, and "59" and
 * "-0.5" became "590". The rasteriser then read one number too few and drew
 * nothing of any text with that glyph in it ("d" and "$" of this font;
 * PIXD-190). Such a coordinate is set to zero before the path is written;
 * every other one is left as the font has it, so every other glyph's data
 * stays what it was.
 *
 * @param {{commands: Array<Record<string, any>>, toPathData: (options: object) => string}} path
 * @returns {string}
 */
function pathData(path) {
  for (const command of path.commands)
    for (const key of ["x", "y", "x1", "y1"])
      if (typeof command[key] === "number" && command[key] < 0 && Math.round(command[key]) === 0) command[key] = 0;
  return path.toPathData({ decimalPlaces: 0, flipY: false });
}

/** @param {Buffer} bytes */
function build(bytes) {
  const font = opentype.parse(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
  const upm = font.unitsPerEm;
  /** @type {Record<string, {a: number, d: string}>} */
  const glyphs = {};
  for (const char of CHARS) {
    const glyph = font.charToGlyph(char);
    if (glyph.index === 0) throw new Error(`no glyph for ${JSON.stringify(char)}`);
    const path = glyph.getPath(0, 0, upm);
    for (const command of path.commands) {
      if (command.type === "C") throw new Error(`${char}: cubic outline`);
    }
    glyphs[char] = { a: Math.round(glyph.advanceWidth ?? 0), d: pathData(path) };
  }
  const pairKerning = gposKerning(bytes);
  /** @type {Record<string, number>} */
  const kerning = {};
  for (const left of CHARS) {
    for (const right of CHARS) {
      const k = pairKerning(font.charToGlyphIndex(left), font.charToGlyphIndex(right));
      if (k !== 0) kerning[left + right] = k;
    }
  }
  const os2 = font.tables.os2;
  /** @param {string} key */
  const nameOf = (key) =>
    font.names[key]?.en ?? font.names.windows?.[key]?.en ?? font.names.macintosh?.[key]?.en ?? "";
  return {
    "//": "Generated by dev/caption-font.js from the TTF next to it (SIL OFL 1.1, OFL.txt). Do not edit.",
    font: ["fontFamily", "fontSubfamily", "version"].map(nameOf).join(" ").replace(/\s+/g, " ").trim(),
    unitsPerEm: upm,
    capHeight: os2.sCapHeight,
    xHeight: os2.sxHeight,
    ascender: font.ascender,
    descender: font.descender,
    glyphs,
    kerning,
  };
}

const text = `${JSON.stringify(build(await readFile(FONT)), null, 1)}\n`;
if (process.argv.includes("--check")) {
  const stored = await readFile(OUT, "utf8").catch(() => "");
  if (stored !== text) {
    console.error(`${OUT} is out of date: node dev/caption-font.js`);
    process.exit(1);
  }
  console.log("caption.json is current");
} else {
  await writeFile(OUT, text);
  console.log(`wrote ${OUT}`);
}
