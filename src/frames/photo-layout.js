/** Shared EXIF-aware crop, fit and panel rotation. Inkplate pixel rules stay unchanged. */
import sharp from "sharp";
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
