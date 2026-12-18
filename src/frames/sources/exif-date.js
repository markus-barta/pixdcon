/**
 * DateTimeOriginal (else DateTimeDigitized, else DateTime) from a JPEG EXIF
 * blob, the shape sharp's metadata().exif returns. No EXIF library: the
 * only tags read are the date strings and the Exif IFD pointer.
 *
 * EXIF dates have no timezone. They are tagged as UTC (`Z`) so the same
 * bytes always yield the same ISO string. Verify live whether the frame
 * should apply a local offset instead.
 */

const DATE = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;
const ORIGINAL = 0x9003;
const DIGITIZED = 0x9004;
const MODIFIED = 0x0132;
const EXIF_IFD = 0x8769;

/**
 * @param {Buffer} buffer
 * @returns {string | null}
 */
export function takenFromExif(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;
  let tiff = 0;
  if (buffer.subarray(0, 6).toString("ascii") === "Exif\0\0") tiff = 6;
  const found = readDates(buffer, tiff);
  const raw = found?.original ?? found?.digitized ?? found?.modified ?? null;
  if (raw == null) return null;
  const match = DATE.exec(raw);
  if (match == null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 1970 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 60
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
}

/**
 * @param {Buffer} buffer
 * @param {number} tiff
 * @returns {{ original: string | null, digitized: string | null, modified: string | null } | null}
 */
function readDates(buffer, tiff) {
  if (tiff + 8 > buffer.length) return null;
  const endian = buffer.toString("ascii", tiff, tiff + 2);
  const little = endian === "II";
  if (!little && endian !== "MM") return null;
  const u16 = (/** @type {number} */ pos) =>
    little ? buffer.readUInt16LE(pos) : buffer.readUInt16BE(pos);
  const u32 = (/** @type {number} */ pos) =>
    little ? buffer.readUInt32LE(pos) : buffer.readUInt32BE(pos);
  if (!inRange(buffer, tiff + 2, 2) || u16(tiff + 2) !== 42) return null;
  if (!inRange(buffer, tiff + 4, 4)) return null;
  const ifd0 = tiff + u32(tiff + 4);
  const top = scanIfd(buffer, ifd0, tiff, u16, u32);
  if (top == null) return null;
  if (top.exifOffset == null) return top;
  const nested = scanIfd(buffer, tiff + top.exifOffset, tiff, u16, u32);
  if (nested == null) return top;
  return {
    original: nested.original ?? top.original,
    digitized: nested.digitized ?? top.digitized,
    modified: nested.modified ?? top.modified,
  };
}

/**
 * @param {Buffer} buffer
 * @param {number} pos
 * @param {number} tiff
 * @param {(pos: number) => number} u16
 * @param {(pos: number) => number} u32
 */
function scanIfd(buffer, pos, tiff, u16, u32) {
  if (pos < tiff || !inRange(buffer, pos, 2)) return null;
  const count = u16(pos);
  if (count > 256) return null;
  /** @type {string | null} */
  let original = null;
  /** @type {string | null} */
  let digitized = null;
  /** @type {string | null} */
  let modified = null;
  /** @type {number | null} */
  let exifOffset = null;
  for (let index = 0; index < count; index++) {
    const entry = pos + 2 + index * 12;
    if (!inRange(buffer, entry, 12)) return null;
    const tag = u16(entry);
    const type = u16(entry + 2);
    const length = u32(entry + 4);
    const inline = entry + 8;
    if (tag === EXIF_IFD && type === 4 && length === 1) {
      exifOffset = u32(inline);
      continue;
    }
    if ((tag === ORIGINAL || tag === DIGITIZED || tag === MODIFIED) && type === 2) {
      const text = readAscii(buffer, tiff, inline, length, u32);
      if (tag === ORIGINAL) original = text;
      else if (tag === DIGITIZED) digitized = text;
      else modified = text;
    }
  }
  return { original, digitized, modified, exifOffset };
}

/**
 * @param {Buffer} buffer
 * @param {number} tiff
 * @param {number} inline
 * @param {number} count
 * @param {(pos: number) => number} u32
 * @returns {string | null}
 */
function readAscii(buffer, tiff, inline, count, u32) {
  if (count <= 1 || count > 64) return null;
  let start = inline;
  if (count > 4) {
    if (!inRange(buffer, inline, 4)) return null;
    start = tiff + u32(inline);
  }
  if (!inRange(buffer, start, count)) return null;
  return buffer.toString("ascii", start, start + count).replace(/\0.*/, "");
}

/**
 * @param {Buffer} buffer
 * @param {number} pos
 * @param {number} length
 */
function inRange(buffer, pos, length) {
  return pos >= 0 && length >= 0 && pos + length <= buffer.length;
}
