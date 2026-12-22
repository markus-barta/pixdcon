/** Shared EXIF-aware crop, fit and panel rotation. Inkplate pixel rules stay unchanged. */
import { readFile } from "node:fs/promises";
import sharp from "sharp";
/** The photo itself is broken: its bytes were read whole and are no picture. The only failure that may count against a photo. */
export const PHOTO_DECODE_FAILED = "PHOTO_DECODE_FAILED";
/** The file could not be read now (too many open files, missing, an I/O error). Says nothing about the photo. */
export const PHOTO_READ_FAILED = "PHOTO_READ_FAILED";
/** The bytes decode, and the crop or scaling failed: our fault. */
export const PHOTO_PREPARE_FAILED = "PHOTO_PREPARE_FAILED";
/** @typedef {{x: number, y: number, w: number, h: number}} Box */
/** @typedef {0|90|180|270} Orientation */
const TOP_SHARE = 0.3;
/** @param {Box | null | undefined} focus @returns {Box | null} */
export function cleanFocus(focus) {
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
 * The upright picture (pw × ph) turned into the buffer (width × height) for
 * the orientation the frame hangs in (see the module comment).
 * @param {Uint8Array} picture @param {number} pw @param {number} ph
 * @param {Orientation} orientation @param {number} width @param {number} height
 * @returns {Uint8Array}
 */
export function intoBuffer(picture, pw, ph, orientation, width, height) {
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

/**
 * Read a photo and work on its bytes, so that a failure says what failed
 * (PIXD-178). The renderer's crop and scaling run in the same pipeline as the
 * decoder and its errors carry no code: only bytes that do not decode on their
 * own either are a broken photo. Any other failure is ours, and has a code so
 * that it is retried with a backoff like every failed render.
 *
 * @template T @param {Buffer|string} input a path, or the bytes
 * @param {(bytes: Buffer) => Promise<T>} work @returns {Promise<T>}
 */
export async function withPhoto(input, work) {
  let bytes;
  try {
    bytes = typeof input === "string" ? await readFile(input) : input;
  } catch (error) {
    const why = /** @type {NodeJS.ErrnoException} */ (error).code ?? "error";
    throw Object.assign(new Error(`Photo could not be read (${why})`), { code: PHOTO_READ_FAILED });
  }
  try {
    return await work(bytes);
  } catch (error) {
    try {
      await sharp(bytes, { failOn: "error" }).raw().toBuffer();
    } catch {
      throw Object.assign(new Error("Photo could not be decoded"), { code: PHOTO_DECODE_FAILED });
    }
    throw Object.assign(new Error(`Photo could not be prepared: ${error instanceof Error ? error.message : String(error)}`), { code: PHOTO_PREPARE_FAILED });
  }
}

/** Why a file cannot be read now, or null when it can.
 * @param {string} file @returns {Promise<string|null>} the system's error code */
export async function unreadable(file) {
  try {
    await readFile(file);
    return null;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code ?? "error";
  }
}

/** Decode upright and apply the shared crop or fit geometry, before either renderer dithers.
 * @param {Buffer|string} input @param {number} pw @param {number} ph
 * @param {{fit: "fill"|"fit"|"smart", crop?: import("./smart-crop.js").Rect|null, focus: Box|null}} s
 */
export async function preparePhoto(input, pw, ph, s) {
  const meta = await sharp(input, { failOn: "error" }).metadata();
  const iw = meta.autoOrient?.width ?? meta.width;
  const ih = meta.autoOrient?.height ?? meta.height;
  if (!iw || !ih) throw new Error("photo has no size");
  const source = sharp(input, { failOn: "error" }).autoOrient();
  if (s.fit === "fill" || (s.fit === "smart" && s.crop))
    return {
      pipeline: source
        .extract(s.fit === "smart" && s.crop ? s.crop : fillCrop(iw, ih, pw, ph, s.focus))
        .resize(pw, ph, { fit: "fill", kernel: "lanczos3" }),
      width: pw,
      height: ph,
    };
  const scale = Math.min(pw / iw, ph / ih);
  const width = Math.max(1, Math.min(pw, Math.round(iw * scale)));
  const height = Math.max(1, Math.min(ph, Math.round(ih * scale)));
  return {
    pipeline: source.resize(width, height, { fit: "fill", kernel: "lanczos3" }),
    width,
    height,
  };
}
