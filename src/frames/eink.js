/**
 * E-ink renderer for the photo frames (PIXD-136): a photo as the picture an
 * Inkplate 6 shows, 800×600 pixels in its 8 grey levels (3 bits).
 *
 * Pipeline (renderEink):
 *   1. decode, turn upright by the EXIF orientation (sharp)
 *   2. crop and scale to the picture (sharp, lanczos3):
 *        fill  covers the picture; the crop is centred on `focus` (fractions
 *              of the upright photo, as faces.js focusBox gives it) and moved
 *              only as far as the photo's edges demand, so a focus that fits
 *              into the crop stays whole. Without focus the crop is centred
 *              across, and a photo that is too tall loses more at the bottom
 *              than at the top (30 % of the excess at the top, where heads
 *              usually are; as the tablet frame does it)
 *        fit   the whole photo, centred, on paper white
 *   3. grey: Rec. 601 luma of the sRGB values, (299 R + 587 G + 114 B) / 1000,
 *      the Y of the JPEG itself
 *   4. e-paper gamma: out = 255 × (in / 255)^gamma, default 0.65. Found on
 *      the panel: its levels are not perceptually even, and linear levels
 *      crush the darker half to black; a gamma below 1 lifts the shadows
 *   5. Floyd–Steinberg error diffusion, serpentine, to exactly the 8 LEVELS.
 *      In `fit` only the photo is dithered, so the white around it stays clean
 *   6. the date caption, drawn after dithering: a white box and the text,
 *      their anti-aliased edges rounded to the nearest of the 8 LEVELS
 *   7. turned into the panel's buffer (orientation) and written as a PNG with
 *      a 4-bit palette of the 8 LEVELS: palette index i is grey LEVELS[i],
 *      which is the panel's own 3-bit value (0 black … 7 white). Filter None,
 *      deflate level 9: about 60 to 85 KB for a photo (dither noise does not
 *      compress well), about 40 KB for the wedge
 *
 * Orientation: how the frame hangs, as the clockwise turn (seen from the
 * front) of the panel from its native landscape position (800×600, the
 * buffer's row 0 along the top edge).
 *     0  landscape; the picture is the buffer
 *    90  turned clockwise, portrait; the picture (600×800) is composed upright
 *        and turned 90° counter-clockwise into the buffer: its top runs along
 *        the buffer's left edge, its top-left corner is the buffer's
 *        bottom-left corner
 *   180  upside down; the picture is turned 180°
 *   270  turned counter-clockwise, portrait; the picture is turned 90°
 *        clockwise into the buffer: its top runs along the buffer's right
 *        edge, its top-left corner is the buffer's top-right corner
 * The buffer is always width × height (default 800×600) as the panel scans it.
 *
 * Date caption (`date`, from `taken` YYYY-MM-DD): off | year "2026" | month
 * "Mai 2026" | day "17. Mai 2026", Austrian German month names ("Jänner"), as
 * the iPad frame writes them. Bottom left as the
 * picture is seen: a white box 38 px high, 12 px from the left and bottom
 * edges (in the 800×600 landscape picture y 550…587; the firmware's WAKE tab
 * at x 0…44, y 503…547 stays clear), corners rounded by 7 px, 12 px padding
 * left and right. The text is Cormorant Garamond SemiBold Italic, the iPad
 * frame's date face (src/frames/caption-font.js), at a 32 px em, kerned,
 * black: cap height 20 px, baseline 28 px below the box top (y 578),
 * descenders end 9 px further down. The mode changes only
 * the box width. That is `overlay` "plate" (the default; Markus found the
 * shadow on the panel looking like a fault, a new style may follow from
 * INK's trials); "subtle" draws no box: the text at the same place, over a white copy of itself 1 and 2 px
 * lower, a fine shadow that keeps it legible on dark parts of the photo (the
 * firmware draws its battery and status marks in the same style).
 *
 * Number (`number`, e.g. "#15" or "15/196", from the frame's setting): the
 * same face at a 24 px em, bottom right, on the date's baseline, 12 px from
 * the right edge plus the padding, in the same overlay style. The top-right
 * corner is left to the firmware's marks.
 * A `taken` that is missing or malformed draws no caption; one with less
 * than the mode asks for draws what it has ("2026-05" in day mode: "Mai 2026").
 *
 * The output depends only on the input bytes and the options: no clock, no
 * randomness (sharp and zlib of one version are deterministic).
 *
 * Owner: frames worker.
 */

import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";
import { drawCoverage, measure } from "./caption-font.js";

/** The panel's 8 grey levels, index = its 3-bit value (0 black … 7 white). */
export const LEVELS = Object.freeze([0, 36, 73, 109, 146, 182, 219, 255]);
/** Default e-paper gamma (see the module comment). */
export const DEFAULT_GAMMA = 0.65;
/** The Inkplate 6 buffer. */
export const WIDTH = 800;
export const HEIGHT = 600;

/** Caption geometry, in pixels of the picture. */
export const CAPTION = Object.freeze({
  size: 32,
  numberSize: 24,
  baseline: 28,
  height: 38,
  padX: 12,
  margin: 12,
  radius: 7,
});

/** Wedge step labels: em, the strip they sit in, baseline in the strip (old-style figures descend). */
const LABEL = Object.freeze({ size: 15, strip: 18, baseline: 13 });

/** Share of a too tall photo's excess that is cut at the top when there is no focus. */
const TOP_SHARE = 0.3;

const MONTHS_DE = [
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

/** grey value → index in LEVELS, -1 for any other value */
const LEVEL_INDEX = new Int8Array(256).fill(-1);
LEVELS.forEach((value, index) => {
  LEVEL_INDEX[value] = index;
});

/**
 * @typedef {{x: number, y: number, w: number, h: number}} Box
 * @typedef {0 | 90 | 180 | 270} Orientation
 * @typedef {"off" | "year" | "month" | "day"} DateMode
 * @typedef {{
 *   width?: number,
 *   height?: number,
 *   orientation?: Orientation,
 *   fit?: "fill" | "fit",
 *   focus?: Box | null,
 *   gamma?: number,
 *   date?: DateMode,
 *   taken?: string,
 *   overlay?: Overlay,
 *   number?: string,
 *   locale?: "de",
 * }} RenderOptions
 * @typedef {{
 *   width: number,
 *   height: number,
 *   orientation: Orientation,
 *   fit: "fill" | "fit",
 *   focus: Box | null,
 *   gamma: number,
 *   date: DateMode,
 *   taken: string,
 *   overlay: Overlay,
 *   number: string,
 * }} Settings
 * @typedef {"subtle" | "plate"} Overlay
 */

/**
 * @param {RenderOptions} options
 * @returns {Settings}
 */
function settings(options) {
  const o = options ?? {};
  const width = o.width ?? WIDTH;
  const height = o.height ?? HEIGHT;
  /** @param {string} name @param {number} value */
  const size = (name, value) => {
    if (!Number.isInteger(value) || value < 16 || value > 4096) {
      throw new RangeError(
        `${name} must be an integer from 16 to 4096, got ${value}`,
      );
    }
  };
  size("width", width);
  size("height", height);
  const orientation = o.orientation ?? 0;
  if (![0, 90, 180, 270].includes(orientation)) {
    throw new RangeError(
      `orientation must be 0, 90, 180 or 270, got ${orientation}`,
    );
  }
  const fit = o.fit ?? "fill";
  if (fit !== "fill" && fit !== "fit") {
    throw new RangeError(`fit must be "fill" or "fit", got ${fit}`);
  }
  const gamma = o.gamma ?? DEFAULT_GAMMA;
  if (!Number.isFinite(gamma) || gamma < 0.1 || gamma > 5) {
    throw new RangeError(`gamma must be from 0.1 to 5, got ${gamma}`);
  }
  const date = o.date ?? "off";
  if (!["off", "year", "month", "day"].includes(date)) {
    throw new RangeError(
      `date must be "off", "year", "month" or "day", got ${date}`,
    );
  }
  const number = o.number ?? "";
  if (typeof number !== "string" || !/^[#0-9/]{0,12}$/.test(number)) {
    throw new RangeError(`number must be up to 12 of # 0-9 /, got ${number}`);
  }
  const overlay = o.overlay ?? "plate";
  if (overlay !== "subtle" && overlay !== "plate") {
    throw new RangeError(`overlay must be "subtle" or "plate", got ${overlay}`);
  }
  if (o.locale !== undefined && o.locale !== "de") {
    throw new RangeError(`locale must be "de", got ${o.locale}`);
  }
  return {
    width,
    height,
    orientation,
    fit,
    focus: cleanFocus(o.focus),
    gamma,
    date,
    taken: typeof o.taken === "string" ? o.taken : "",
    overlay,
    number,
  };
}

/** @param {Box | null | undefined} focus @returns {Box | null} */
function cleanFocus(focus) {
  if (!focus) return null;
  const { x, y, w, h } = focus;
  if (![x, y, w, h].every(Number.isFinite) || w < 0 || h < 0) return null;
  const left = Math.min(1, Math.max(0, x));
  const top = Math.min(1, Math.max(0, y));
  const right = Math.min(1, Math.max(left, x + w));
  const bottom = Math.min(1, Math.max(top, y + h));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * The region of the upright photo a `fill` picture shows: the largest region
 * of the picture's shape, centred on the focus as far as the photo allows
 * (a focus that fits stays whole); without focus centred across and with
 * TOP_SHARE of the excess height cut at the top.
 *
 * @param {number} imageWidth @param {number} imageHeight upright photo, pixels
 * @param {number} width @param {number} height the picture
 * @param {Box | null} [focus] fractions of the photo
 * @returns {{left: number, top: number, width: number, height: number}} integer pixels
 */
export function fillCrop(imageWidth, imageHeight, width, height, focus) {
  const scale = Math.max(width / imageWidth, height / imageHeight);
  const cw = Math.max(1, Math.min(imageWidth, Math.round(width / scale)));
  const ch = Math.max(1, Math.min(imageHeight, Math.round(height / scale)));
  /** @param {number} value @param {number} room */
  const within = (value, room) =>
    Math.min(room, Math.max(0, Math.round(value)));
  const f = cleanFocus(focus);
  if (f) {
    const cx = (f.x + f.w / 2) * imageWidth;
    const cy = (f.y + f.h / 2) * imageHeight;
    return {
      left: within(cx - cw / 2, imageWidth - cw),
      top: within(cy - ch / 2, imageHeight - ch),
      width: cw,
      height: ch,
    };
  }
  return {
    left: within((imageWidth - cw) / 2, imageWidth - cw),
    top: within((imageHeight - ch) * TOP_SHARE, imageHeight - ch),
    width: cw,
    height: ch,
  };
}

/**
 * Grey pixels of a sharp pipeline that yields `width` × `height`.
 * @param {import("sharp").Sharp} pipeline @param {number} width @param {number} height
 * @returns {Promise<Uint8Array>}
 */
async function greyPixels(pipeline, width, height) {
  const { data, info } = await pipeline
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== width || info.height !== height) {
    throw new Error(
      `resize gave ${info.width}×${info.height}, expected ${width}×${height}`,
    );
  }
  const channels = info.channels;
  const grey = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < grey.length; i++, p += channels) {
    grey[i] =
      channels >= 3
        ? Math.round(
            (299 * data[p] + 587 * data[p + 1] + 114 * data[p + 2]) / 1000,
          )
        : data[p];
  }
  return grey;
}

/** @param {number} value 0 … 255 @returns {number} index of the nearest level */
function nearestLevel(value) {
  let q = Math.min(7, Math.max(0, Math.round((value * 7) / 255)));
  if (q > 0 && value - LEVELS[q - 1] < LEVELS[q] - value) q -= 1;
  else if (q < 7 && LEVELS[q + 1] - value < value - LEVELS[q]) q += 1;
  return q;
}

/**
 * The e-paper gamma and Floyd–Steinberg error diffusion (serpentine) to the
 * 8 LEVELS.
 *
 * @param {Uint8Array} gray width × height grey values, not changed
 * @param {number} width
 * @param {number} height
 * @param {number} [gamma] out = 255 × (in / 255)^gamma before dithering; 1 leaves the values
 * @returns {Uint8Array} a new array; every value is one of LEVELS
 */
export function ditherTo8(gray, width, height, gamma = DEFAULT_GAMMA) {
  if (gray.length !== width * height) {
    throw new RangeError(
      `ditherTo8: ${gray.length} values for ${width}×${height}`,
    );
  }
  if (!Number.isFinite(gamma) || gamma <= 0) {
    throw new RangeError(`ditherTo8: gamma must be positive, got ${gamma}`);
  }
  const lut = new Float32Array(256);
  for (let v = 0; v < 256; v++) lut[v] = 255 * Math.pow(v / 255, gamma);
  const work = new Float32Array(gray.length);
  for (let i = 0; i < gray.length; i++) work[i] = lut[gray[i]];
  const out = new Uint8Array(gray.length);
  for (let y = 0; y < height; y++) {
    const forward = (y & 1) === 0;
    const step = forward ? 1 : -1;
    const row = y * width;
    const below = y + 1 < height;
    for (let k = 0; k < width; k++) {
      const x = forward ? k : width - 1 - k;
      const i = row + x;
      const value = Math.min(255, Math.max(0, work[i]));
      const level = LEVELS[nearestLevel(value)];
      out[i] = level;
      const error = value - level;
      if (error === 0) continue;
      const ahead = x + step >= 0 && x + step < width;
      const behind = x - step >= 0 && x - step < width;
      if (ahead) work[i + step] += (error * 7) / 16;
      if (below) {
        if (behind) work[i + width - step] += (error * 3) / 16;
        work[i + width] += (error * 5) / 16;
        if (ahead) work[i + width + step] += error / 16;
      }
    }
  }
  return out;
}

/**
 * The caption text for a date mode and a `taken` date, or "" for none.
 * @param {DateMode} mode @param {string} taken YYYY-MM-DD (YYYY-MM and YYYY work too)
 */
export function captionText(mode, taken) {
  if (mode === "off" || !taken) return "";
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(taken.trim());
  if (!match) return "";
  const year = match[1];
  const month = match[2] ? Number(match[2]) : 0;
  const day = match[3] ? Number(match[3]) : 0;
  const monthName = month >= 1 && month <= 12 ? MONTHS_DE[month - 1] : "";
  if (mode === "year" || !monthName) return year;
  if (mode === "month" || !(day >= 1 && day <= 31)) {
    return `${monthName} ${year}`;
  }
  return `${day}. ${monthName} ${year}`;
}

/**
 * Draw the caption bottom left into a picture of LEVELS values, anti-aliased
 * and rounded to the nearest level: black text on a white box with rounded
 * corners ("plate"), or over a white shadow 1 and 2 px below it ("subtle").
 * @param {Uint8Array} picture @param {number} width @param {number} height @param {string} text
 * @param {Overlay} [overlay]
 * @param {"left"|"right"} [align] bottom left (the date) or bottom right (the number)
 * @param {number} [size] em in px
 * @returns {{x: number, y: number, w: number, h: number} | null} the box drawn
 */
function drawCaption(picture, width, height, text, overlay = "plate", align = "left", size = CAPTION.size) {
  if (!text) return null;
  const { baseline, height: boxH, padX, margin, radius } = CAPTION;
  const boxW = Math.min(width - 2 * margin, Math.ceil(measure(text, size)) + 2 * padX);
  const x0 = align === "right" ? width - margin - boxW : margin;
  const y0 = height - margin - boxH;
  if (boxW <= 2 * radius || y0 < 0) return null;
  if (overlay === "subtle") {
    // Below the box line too: a descender's shadow reaches 2 px further.
    const inkH = Math.min(height - y0, boxH + 4);
    const ink = new Float32Array(boxW * inkH);
    drawCoverage(ink, boxW, inkH, text, size, padX, baseline);
    for (let y = 0; y < inkH; y++) {
      for (let x = 0; x < boxW; x++) {
        const t = ink[y * boxW + x];
        const shadow = Math.max(y >= 1 ? ink[(y - 1) * boxW + x] : 0, y >= 2 ? ink[(y - 2) * boxW + x] : 0);
        if (shadow <= 0 && t <= 0) continue;
        const i = (y0 + y) * width + x0 + x;
        const lit = picture[i] * (1 - shadow) + 255 * shadow;
        picture[i] = LEVELS[nearestLevel(lit * (1 - t))];
      }
    }
    return { x: x0, y: y0, w: boxW, h: boxH };
  }
  const ink = new Float32Array(boxW * boxH);
  drawCoverage(ink, boxW, boxH, text, size, padX, baseline);
  for (let y = 0; y < boxH; y++) {
    for (let x = 0; x < boxW; x++) {
      const box = roundedCoverage(x, y, boxW, boxH, radius);
      const t = ink[y * boxW + x];
      if (box <= 0 && t <= 0) continue;
      const i = (y0 + y) * width + x0 + x;
      const paper = picture[i] * (1 - box) + 255 * box;
      picture[i] = LEVELS[nearestLevel(paper * (1 - t))];
    }
  }
  return { x: x0, y: y0, w: boxW, h: boxH };
}

/**
 * How much of pixel (x, y) a w × h box with corners rounded by r covers, 0…1:
 * whole inside, by the distance of the pixel centre from the arc in a corner.
 * @param {number} x @param {number} y @param {number} w @param {number} h @param {number} r
 */
function roundedCoverage(x, y, w, h, r) {
  const cx = x + 0.5;
  const cy = y + 0.5;
  const dx = cx < r ? r - cx : cx > w - r ? cx - (w - r) : 0;
  const dy = cy < r ? r - cy : cy > h - r ? cy - (h - r) : 0;
  if (dx === 0 || dy === 0) return 1;
  return Math.min(1, Math.max(0, r + 0.5 - Math.hypot(dx, dy)));
}

/**
 * The upright picture (pw × ph) turned into the buffer (width × height) for
 * the orientation the frame hangs in (see the module comment).
 * @param {Uint8Array} picture @param {number} pw @param {number} ph
 * @param {Orientation} orientation @param {number} width @param {number} height
 * @returns {Uint8Array}
 */
function intoBuffer(picture, pw, ph, orientation, width, height) {
  if (orientation === 0) return picture;
  const buffer = new Uint8Array(width * height);
  for (let by = 0; by < height; by++) {
    for (let bx = 0; bx < width; bx++) {
      let px;
      let py;
      if (orientation === 90) {
        px = pw - 1 - by;
        py = bx;
      } else if (orientation === 270) {
        px = by;
        py = ph - 1 - bx;
      } else {
        px = pw - 1 - bx;
        py = ph - 1 - by;
      }
      buffer[by * width + bx] = picture[py * pw + px];
    }
  }
  return buffer;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** @param {string} type @param {Buffer} data */
function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(data, crc32(head.subarray(4))), 0);
  return Buffer.concat([head, data, tail]);
}

/**
 * A PNG with a 4-bit palette of the 8 LEVELS (index i = LEVELS[i]).
 * @param {Uint8Array} pixels width × height LEVELS values
 * @param {number} width @param {number} height
 * @returns {Buffer}
 */
export function encodePalettePng(pixels, width, height) {
  const rowBytes = (width + 1) >> 1;
  const raw = Buffer.alloc(height * (rowBytes + 1));
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0; // filter type None: dithered data gains nothing from the others
    const row = y * width;
    for (let x = 0; x < width; x += 2) {
      const hi = LEVEL_INDEX[pixels[row + x]];
      const lo = x + 1 < width ? LEVEL_INDEX[pixels[row + x + 1]] : 0;
      if (hi < 0 || lo < 0) {
        throw new Error(`pixel at ${x},${y} is not one of the 8 levels`);
      }
      raw[o++] = (hi << 4) | lo;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 4; // bit depth
  header[9] = 3; // colour type: palette
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace
  const palette = Buffer.from(LEVELS.flatMap((v) => [v, v, v]));
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("PLTE", palette),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The upright picture of a photo, dithered to LEVELS.
 * @param {Buffer|string} input @param {number} pw @param {number} ph @param {Settings} s
 * @returns {Promise<Uint8Array>}
 */
async function composePicture(input, pw, ph, s) {
  const meta = await sharp(input, { failOn: "error" }).metadata();
  const iw = meta.autoOrient?.width ?? meta.width;
  const ih = meta.autoOrient?.height ?? meta.height;
  if (!iw || !ih) throw new Error("photo has no size");
  const source = () => sharp(input, { failOn: "error" }).autoOrient();
  if (s.fit === "fill") {
    const crop = fillCrop(iw, ih, pw, ph, s.focus);
    const grey = await greyPixels(
      source()
        .extract(crop)
        .resize(pw, ph, { fit: "fill", kernel: "lanczos3" }),
      pw,
      ph,
    );
    return ditherTo8(grey, pw, ph, s.gamma);
  }
  const scale = Math.min(pw / iw, ph / ih);
  const rw = Math.max(1, Math.min(pw, Math.round(iw * scale)));
  const rh = Math.max(1, Math.min(ph, Math.round(ih * scale)));
  const grey = await greyPixels(
    source().resize(rw, rh, { fit: "fill", kernel: "lanczos3" }),
    rw,
    rh,
  );
  const photo = ditherTo8(grey, rw, rh, s.gamma);
  const picture = new Uint8Array(pw * ph).fill(255);
  const ox = Math.floor((pw - rw) / 2);
  const oy = Math.floor((ph - rh) / 2);
  for (let y = 0; y < rh; y++) {
    picture.set(photo.subarray(y * rw, (y + 1) * rw), (oy + y) * pw + ox);
  }
  return picture;
}

/**
 * A photo as the frame's PNG.
 *
 * @param {Buffer|string} input a JPEG (or anything sharp reads), as bytes or a path
 * @param {RenderOptions} [options]
 *   width, height  the buffer, default 800×600 (always the panel's landscape buffer)
 *   orientation    how the frame hangs (module comment), default 0
 *   fit            "fill" (default) crops to cover, "fit" shows all on white
 *   focus          the region "fill" keeps, fractions of the upright photo
 *   gamma          default 0.65
 *   date, taken    the caption (module comment), default off
 *   overlay        "plate" (default) or "subtle", how the caption sits on the photo
 *   number         the photo's number ("#15", "15/196"), bottom right, smaller; "" none
 *   locale         "de", the only one
 * @returns {Promise<Buffer>} PNG, 4-bit palette of the 8 LEVELS
 */
export async function renderEink(input, options = {}) {
  const s = settings(options);
  const portrait = s.orientation === 90 || s.orientation === 270;
  const pw = portrait ? s.height : s.width;
  const ph = portrait ? s.width : s.height;
  const picture = await composePicture(input, pw, ph, s);
  drawCaption(picture, pw, ph, captionText(s.date, s.taken), s.overlay);
  drawCaption(picture, pw, ph, s.number, s.overlay, "right", CAPTION.numberSize);
  return encodePalettePng(
    intoBuffer(picture, pw, ph, s.orientation, s.width, s.height),
    s.width,
    s.height,
  );
}

/**
 * A calibration wedge through the same gamma and dither path, to compare
 * gamma values on the panel. Bands from the top, as the picture is seen:
 *   45 %  16 steps of input grey 0, 17, … 255 (gamma, dithered)
 *         a white strip with each step's input value
 *   30 %  a smooth ramp 0 → 255 (gamma, dithered)
 *   rest  the 8 LEVELS as solid patches (no gamma, no dither): the panel's own
 *         levels, for reference
 * and the gamma as a caption, bottom left.
 *
 * @param {{width?: number, height?: number, orientation?: Orientation, gamma?: number}} [options]
 * @returns {Promise<Buffer>} PNG, as renderEink
 */
export async function renderWedge(options = {}) {
  const s = settings({
    width: options.width,
    height: options.height,
    orientation: options.orientation,
    gamma: options.gamma,
  });
  const portrait = s.orientation === 90 || s.orientation === 270;
  const pw = portrait ? s.height : s.width;
  const ph = portrait ? s.width : s.height;
  const picture = new Uint8Array(pw * ph).fill(255);
  const stepsH = Math.round(ph * 0.45);
  const labelH = LABEL.strip;
  const rampH = Math.round(ph * 0.3);
  const rampY = stepsH + labelH;
  const levelsY = rampY + rampH;
  const steps = 16;
  /** @param {number} i */
  const stepX = (i) => Math.round((i * pw) / steps);

  const stepGrey = new Uint8Array(pw * stepsH);
  for (let i = 0; i < steps; i++) {
    const value = Math.round((i * 255) / (steps - 1));
    for (let y = 0; y < stepsH; y++) {
      stepGrey.fill(value, y * pw + stepX(i), y * pw + stepX(i + 1));
    }
  }
  picture.set(ditherTo8(stepGrey, pw, stepsH, s.gamma), 0);

  // Step labels: black on the white strip, anti-aliased, rounded to the levels.
  const ink = new Float32Array(pw * labelH);
  const labelBaseline = LABEL.baseline;
  for (let i = 0; i < steps; i++) {
    const label = String(Math.round((i * 255) / (steps - 1)));
    const x = Math.round((stepX(i) + stepX(i + 1) - measure(label, LABEL.size)) / 2);
    drawCoverage(ink, pw, labelH, label, LABEL.size, x, labelBaseline);
  }
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] > 0) picture[stepsH * pw + i] = LEVELS[nearestLevel(255 * (1 - ink[i]))];
  }

  const rampGrey = new Uint8Array(pw * rampH);
  for (let x = 0; x < pw; x++) {
    const value = Math.round((x * 255) / (pw - 1));
    for (let y = 0; y < rampH; y++) rampGrey[y * pw + x] = value;
  }
  picture.set(ditherTo8(rampGrey, pw, rampH, s.gamma), rampY * pw);

  for (let i = 0; i < LEVELS.length; i++) {
    const x0 = Math.round((i * pw) / LEVELS.length);
    const x1 = Math.round(((i + 1) * pw) / LEVELS.length);
    for (let y = levelsY; y < ph; y++) {
      picture.fill(LEVELS[i], y * pw + x0, y * pw + x1);
    }
  }

  drawCaption(picture, pw, ph, `gamma ${s.gamma}`);
  return encodePalettePng(
    intoBuffer(picture, pw, ph, s.orientation, s.width, s.height),
    s.width,
    s.height,
  );
}
