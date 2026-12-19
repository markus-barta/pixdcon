/**
 * Pixel captions of the OpenPaper frame (PIXD-194): the date and the photo
 * number as white bitmap letters, set dot by dot into the dithered picture,
 * with an optional black edge. Markus's choice of the panel renders: the
 * smallest letters the panel can show, barely readable on purpose.
 *
 *   tiny   3×5 dots (M, N and W wider, so they read as such)
 *   small  a classic 5×7 (I and 1 three dots wide; 0 without a slash, which
 *          only made "2026" busy)
 *
 * Edges, black (ink 0) only where the letters are not:
 *   none    the white dots alone
 *   shadow  one dot right and down
 *   ring    the eight neighbours of every dot
 *
 * Capitals, digits and a few signs; the text is upper-cased first. An
 * umlaut's dots sit one row above the capitals (its letter one row shorter),
 * on the same baseline. A character without a glyph is a space. One dot
 * between letters.
 *
 * Pure: no renderer, no I/O. Owner: frames worker.
 */

/** @typedef {"tiny"|"small"} PixelFontName */
/** @typedef {"none"|"shadow"|"ring"} CaptionEdge */
/** @typedef {{height: number, glyphs: Readonly<Record<string, readonly string[]>>}} PixelFont */

export const CAPTION_FONTS = Object.freeze(["classic", "tiny", "small"]);
export const CAPTION_EDGES = Object.freeze(["none", "shadow", "ring"]);

const WHITE = 6;
const BLACK = 0;
/** Dots between two letters. */
const SPACING = 1;
/** What the edge may take round the letters, on every side. */
const EDGE = 1;

/** The characters both fonts have (besides the space). */
export const CHARACTERS = Object.freeze([..."ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÜ0123456789./·-#"]);

/** Drawn as another character's glyph. */
const SAME = Object.freeze({ "–": "-", "—": "-", "‒": "-" });

/**
 * Rows top to bottom, "#" a dot; the last row sits on the baseline. A glyph
 * with one row more than the font's height reaches above the capitals.
 * @type {Readonly<Record<PixelFontName, PixelFont>>}
 */
export const PIXEL_FONTS = Object.freeze({
  tiny: {
    height: 5,
    glyphs: Object.freeze({
      " ": ["..", "..", "..", "..", ".."],
      A: [".#.", "#.#", "###", "#.#", "#.#"],
      B: ["##.", "#.#", "##.", "#.#", "##."],
      C: [".##", "#..", "#..", "#..", ".##"],
      D: ["##.", "#.#", "#.#", "#.#", "##."],
      E: ["###", "#..", "##.", "#..", "###"],
      F: ["###", "#..", "##.", "#..", "#.."],
      G: [".##", "#..", "#.#", "#.#", ".##"],
      H: ["#.#", "#.#", "###", "#.#", "#.#"],
      I: ["###", ".#.", ".#.", ".#.", "###"],
      J: ["..#", "..#", "..#", "#.#", ".#."],
      K: ["#.#", "#.#", "##.", "#.#", "#.#"],
      L: ["#..", "#..", "#..", "#..", "###"],
      M: ["#...#", "##.##", "#.#.#", "#...#", "#...#"],
      N: ["#..#", "##.#", "#.##", "#..#", "#..#"],
      O: [".#.", "#.#", "#.#", "#.#", ".#."],
      P: ["##.", "#.#", "##.", "#..", "#.."],
      Q: [".#.", "#.#", "#.#", "##.", ".##"],
      R: ["##.", "#.#", "##.", "#.#", "#.#"],
      S: [".##", "#..", ".#.", "..#", "##."],
      T: ["###", ".#.", ".#.", ".#.", ".#."],
      U: ["#.#", "#.#", "#.#", "#.#", "###"],
      V: ["#.#", "#.#", "#.#", "#.#", ".#."],
      W: ["#...#", "#...#", "#.#.#", "##.##", "#...#"],
      X: ["#.#", "#.#", ".#.", "#.#", "#.#"],
      Y: ["#.#", "#.#", ".#.", ".#.", ".#."],
      Z: ["###", "..#", ".#.", "#..", "###"],
      Ä: ["#.#", "...", ".#.", "#.#", "###", "#.#"],
      Ö: ["#.#", "...", ".#.", "#.#", "#.#", ".#."],
      Ü: ["#.#", "...", "#.#", "#.#", "#.#", "###"],
      0: ["###", "#.#", "#.#", "#.#", "###"],
      1: [".#.", "##.", ".#.", ".#.", "###"],
      2: ["###", "..#", "###", "#..", "###"],
      3: ["###", "..#", "###", "..#", "###"],
      4: ["#.#", "#.#", "###", "..#", "..#"],
      5: ["###", "#..", "###", "..#", "###"],
      6: ["###", "#..", "###", "#.#", "###"],
      7: ["###", "..#", ".#.", ".#.", ".#."],
      8: ["###", "#.#", "###", "#.#", "###"],
      9: ["###", "#.#", "###", "..#", "###"],
      ".": [".", ".", ".", ".", "#"],
      "/": ["..#", "..#", ".#.", "#..", "#.."],
      "·": [".", ".", "#", ".", "."],
      "-": ["...", "...", "###", "...", "..."],
      "#": ["#.#", "###", "#.#", "###", "#.#"],
    }),
  },
  small: {
    height: 7,
    glyphs: Object.freeze({
      " ": ["...", "...", "...", "...", "...", "...", "..."],
      A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
      B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
      C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
      D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
      E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
      F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
      G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"],
      H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
      I: ["###", ".#.", ".#.", ".#.", ".#.", ".#.", "###"],
      J: ["....#", "....#", "....#", "....#", "....#", "#...#", ".###."],
      K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
      L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
      M: ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
      N: ["#...#", "#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#"],
      O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
      P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
      Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
      R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
      S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
      T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
      U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
      V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
      W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "#.#.#", ".#.#."],
      X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
      Y: ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
      Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
      Ä: [".#.#.", ".....", ".###.", "#...#", "#...#", "#####", "#...#", "#...#"],
      Ö: [".#.#.", ".....", ".###.", "#...#", "#...#", "#...#", "#...#", ".###."],
      Ü: [".#.#.", ".....", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
      0: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
      1: [".#.", "##.", ".#.", ".#.", ".#.", ".#.", "###"],
      2: [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
      3: [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
      4: ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
      5: ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
      6: ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
      7: ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
      8: [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
      9: [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
      ".": ["..", "..", "..", "..", "..", "##", "##"],
      "/": ["....#", "....#", "...#.", "..#..", ".#...", "#....", "#...."],
      "·": ["..", "..", "##", "##", "..", "..", ".."],
      "-": ["....", "....", "....", "####", "....", "....", "...."],
      "#": [".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."],
    }),
  },
});

/** @param {unknown} name @returns {name is PixelFontName} */
export function isPixelFont(name) {
  return name === "tiny" || name === "small";
}

/** @param {PixelFont} font @param {string} char @returns {readonly string[]} */
function glyphOf(font, char) {
  const own = Object.hasOwn(SAME, char) ? SAME[/** @type {keyof typeof SAME} */ (char)] : char;
  return Object.hasOwn(font.glyphs, own) ? font.glyphs[own] : font.glyphs[" "];
}

/**
 * The dots of a text, upper-cased: a mask with 1 where a dot is white.
 * Glyphs stand on one baseline, the mask's last row; it is as tall as the
 * tallest glyph of the text.
 *
 * @param {string} text @param {PixelFontName} name
 * @returns {{mask: Uint8Array, width: number, height: number}}
 */
export function pixelText(text, name) {
  const font = PIXEL_FONTS[name];
  const glyphs = [...text.toUpperCase()].map((char) => glyphOf(font, char));
  const width = glyphs.reduce((sum, rows, k) => sum + rows[0].length + (k ? SPACING : 0), 0);
  const height = glyphs.reduce((tallest, rows) => Math.max(tallest, rows.length), glyphs.length ? font.height : 0);
  const mask = new Uint8Array(width * height);
  let pen = 0;
  for (const rows of glyphs) {
    const top = height - rows.length;
    rows.forEach((line, y) => {
      for (let x = 0; x < line.length; x++) if (line[x] === "#") mask[(top + y) * width + pen + x] = 1;
    });
    pen += rows[0].length + SPACING;
  }
  return { mask, width, height };
}

/**
 * Set a pixel caption into a dithered, upright picture: bottom left (the
 * date) or bottom right (the number). The letters and their edge stay in
 * the inset: the box they take is one dot wider than the letters on every
 * side, whatever the edge, so a change of the edge never moves a letter.
 * Nothing is drawn outside [inset, w − inset) × [inset, h − inset).
 *
 * @param {Uint8Array} picture ink indices, w × h
 * @param {number} w @param {number} h
 * @param {string} text
 * @param {{font: PixelFontName, edge: CaptionEdge, inset: number, right: boolean}} style
 */
export function drawPixelCaption(picture, w, h, text, { font, edge, inset, right }) {
  if (!text) return;
  const { mask, width, height } = pixelText(text, font);
  if (!width) return;
  const x0 = right ? w - inset - EDGE - width : inset + EDGE;
  const y0 = h - inset - EDGE - height;
  const inside = (/** @type {number} */ x, /** @type {number} */ y) => x >= inset && y >= inset && x < w - inset && y < h - inset;
  const dot = (/** @type {number} */ x, /** @type {number} */ y) => x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 1;
  if (edge !== "none")
    for (let y = -EDGE; y < height + EDGE; y++)
      for (let x = -EDGE; x < width + EDGE; x++) {
        if (dot(x, y) || !inside(x0 + x, y0 + y)) continue;
        const edged = edge === "shadow"
          ? dot(x - 1, y - 1)
          : dot(x - 1, y - 1) || dot(x, y - 1) || dot(x + 1, y - 1) || dot(x - 1, y) || dot(x + 1, y) || dot(x - 1, y + 1) || dot(x, y + 1) || dot(x + 1, y + 1);
        if (edged) picture[(y0 + y) * w + x0 + x] = BLACK;
      }
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (mask[y * width + x] && inside(x0 + x, y0 + y)) picture[(y0 + y) * w + x0 + x] = WHITE;
}
