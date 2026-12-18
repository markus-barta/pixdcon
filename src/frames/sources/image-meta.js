/**
 * Width, height, mime and EXIF taken-date from image bytes. sharp is already
 * a dependency of the frames; nothing new is added for HEIC or WebP.
 */

import sharp from "sharp";
import { takenFromExif } from "./exif-date.js";

/** @type {Record<string, string>} */
const MIME = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heif: "image/heic",
};

/**
 * @typedef {object} ImageMeta
 * @property {number} width
 * @property {number} height
 * @property {string} mime
 * @property {string | null} taken
 */

/**
 * @param {Buffer} bytes
 * @returns {Promise<ImageMeta | null>}
 */
export async function imageMeta(bytes) {
  let meta;
  try {
    meta = await sharp(bytes, { failOn: "none" }).metadata();
  } catch {
    return null;
  }
  const mime = meta.format == null ? undefined : MIME[meta.format];
  if (mime == null || meta.width == null || meta.height == null) return null;
  if (meta.width < 1 || meta.height < 1) return null;
  const taken =
    meta.exif != null && Buffer.isBuffer(meta.exif) ? takenFromExif(meta.exif) : null;
  return { width: meta.width, height: meta.height, mime, taken };
}
