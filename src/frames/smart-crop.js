/** PIXD-187. All rectangles are integral pixels in the EXIF-upright source.
 * Face boxes and landmarks arrive as fractions. Round protected edges OUT,
 * then constrain placement, so extraction can never round an eye away.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import sharp from "sharp";
import { fillCrop, withPhoto } from "./photo-layout.js";

/** @typedef {{width:number,height:number}} Size */
/** @typedef {Size & {left:number,top:number}} Rect */
/** @typedef {import("./faces.js").Face} Face */
/** @typedef {import("./service.js").AlbumPhoto} Photo */
/** @typedef {import("./clients.js").ClientRecord} Client */
/** @typedef {Awaited<ReturnType<typeof automatic>>} Decision */
/** @typedef {ReturnType<typeof smartInput>} SmartInput */
/** @typedef {"portrait"|"landscape"} ReviewShape */

export const SMART_VERSION = 2;
export const MIN_SHARE = 0.15;

/** Same identity as the original OpenPaper renderer, including replacement at the same path and size.
 * The day of a sent photo is none of it: it is kept or not as the owner decides (sent-photos.js), of the same file.
 * @param {Photo|undefined} photo @param {boolean} [requireFile] During pruning, a failed stat is not proof of replacement. */
export function fingerprint(photo, requireFile = false) {
  if (!photo) return "missing";
  let file = null;
  try {
    const s = statSync(photo.file);
    file = [s.size, s.mtimeMs, s.ctimeMs, s.ino];
  } catch {
    if (requireFile) return "unavailable";
    // The renderer reports missing inputs.
  }
  return createHash("sha256")
    .update(JSON.stringify([photo.frame === undefined ? photo : { ...photo, taken: "" }, file]))
    .digest("hex");
}

/** @param {Size} size */
export function aspectKey({ width, height }) {
  let a = width,
    b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}x${height / a}`;
}

/** Snapshot before any asynchronous work. Equal aspects share automatic decisions.
 * @param {Client} client @param {Photo|undefined} photo @param {number} degrees @param {ReviewShape} [review] */
export function smartInput(client, photo, degrees, review) {
  const sideways = degrees === 90 || degrees === 270;
  const [w, h] =
    client.type === "inkplate"
      ? [800, 600]
      : client.type === "openpaper"
        ? [1200, 1600]
        : [768, 1024];
  const current =
    (client.type === "ipad" && client.reported?.viewport) ||
    (sideways ? { width: h, height: w } : { width: w, height: h });
  const landscape = current.width > current.height;
  const shape =
    review && (review === "landscape") !== landscape
      ? { width: current.height, height: current.width }
      : current;
  const aspect = aspectKey(shape);
  const source = fingerprint(photo);
  const slot = `${photo?.guid}/${aspect}`;
  const saved = client.crops?.[slot];
  const manual = saved?.source === source ? saved.crop : null;
  return { version: SMART_VERSION, source, shape, aspect, slot, manual };
}

/** Accept only in-bounds pixels and a frame aspect within half a rounded pixel.
 * @param {unknown} value @param {Size} image @param {Size} shape @returns {Rect|null} */
export function manualRect(value, image, shape) {
  if (!value || typeof value !== "object") return null;
  const { left, top, width, height } = /** @type {Rect} */ (value);
  if (
    ![left, top, width, height].every(Number.isSafeInteger) ||
    left < 0 ||
    top < 0 ||
    width < 1 ||
    height < 1 ||
    left + width > image.width ||
    top + height > image.height ||
    Math.abs(width * shape.height - height * shape.width) >
      Math.max(shape.width, shape.height) / 2
  )
    return null;
  return { left, top, width, height };
}

/** @param {number} n @param {number} lo @param {number} hi */
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** @param {Face} face @param {Size} image */
function describe(face, { width: W, height: H }) {
  const x = face.x * W,
    y = face.y * H,
    w = face.w * W,
    h = face.h * H;
  const marks = (face.landmarks ?? []).map(([u, v]) => [
    clamp(u * W, 0, W),
    clamp(v * H, 0, H),
  ]);
  const eyes = marks.slice(0, 2);
  const xs = eyes.map((p) => p[0]),
    ys = eyes.map((p) => p[1]);
  // Rotate the detector's left, forehead, right and chin margins back to
  // photo axes. For turn 1 the forehead points towards the photo's right.
  const turns = face.turns ?? 0;
  const margins = [0.2, 0.4, 0.2, 0.15];
  const [l, t, r, b] = margins.slice(-turns).concat(margins);
  const left = Math.max(0, Math.floor(Math.min(x - l * w, ...xs)));
  const top = Math.max(0, Math.floor(Math.min(y - t * h, ...ys)));
  const right = Math.min(W, Math.ceil(Math.max(x + (1 + r) * w, ...xs)));
  const bottom = Math.min(H, Math.ceil(Math.max(y + (1 + b) * h, ...ys)));
  const distance = Math.hypot(xs[0] - xs[1], ys[0] - ys[1]);
  let yaw = 0;
  if (distance && marks[2]) {
    const dx = marks[2][0] - (xs[0] + xs[1]) / 2;
    const dy = marks[2][1] - (ys[0] + ys[1]) / 2;
    yaw = [dx, dy, -dx, -dy][turns] / distance;
  }
  return {
    box: { left: x, top: y, width: w, height: h },
    eyes,
    score: face.score,
    turns,
    yaw,
    zone: { left, top, width: right - left, height: bottom - top },
    eyeY: eyes.length === 2 ? (ys[0] + ys[1]) / 2 : y + h / 2,
  };
}

/** A fill window slides on only one axis. Sum detail along strips once, then
 * compare windows on a small sRGB copy. Edges, chroma and local contrast
 * compete with a mild preference for the middle on quiet backgrounds.
 * @param {string|Buffer} input @param {Size} image @param {Rect} crop */
async function content(input, image, crop) {
  const across = crop.width < image.width;
  const room = across ? image.width - crop.width : image.height - crop.height;
  if (!room) return crop;
  const {
    data,
    info: { width, height },
  } = await sharp(input, { failOn: "error" })
    .autoOrient()
    .resize(112, 112, { fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const n = across ? width : height;
  const size = Math.max(
    1,
    Math.round(
      n * (across ? crop.width / image.width : crop.height / image.height),
    ),
  );
  const strips = new Float64Array(n);
  const light = new Float64Array(width * height);
  for (let i = 0; i < light.length; i++) {
    const r = data[3 * i],
      g = data[3 * i + 1],
      b = data[3 * i + 2];
    const l = (light[i] = 0.299 * r + 0.587 * g + 0.114 * b);
    const x = i % width,
      y = Math.floor(i / width);
    const edge =
      Math.abs(l - light[x ? i - 1 : i]) +
      Math.abs(l - light[y ? i - width : i]);
    const contrast =
      Math.abs(l - light[i - Math.min(4, x)]) +
      Math.abs(l - light[i - Math.min(4, y) * width]);
    strips[across ? x : y] +=
      (edge + 0.3 * (Math.max(r, g, b) - Math.min(r, g, b)) + 0.25 * contrast) /
      255;
  }
  const span = n - size;
  let best = -Infinity,
    fraction = 0.5;
  for (let i = 0; i <= span; i++) {
    const f = span ? i / span : 0.5;
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += strips[j];
    // Quantise the centre once, just as the integer extraction does.
    const score =
      sum / (size * (across ? height : width)) -
      (0.06 * Math.abs(i - Math.round(span / 2))) / Math.max(1, span);
    if (score > best) {
      best = score;
      fraction = f;
    }
  }
  return { ...crop, [across ? "left" : "top"]: Math.round(fraction * room) };
}

/** @param {Photo} photo @param {Size} shape @param {Face[]} detections @param {boolean} [failed]
 * @throws PHOTO_READ_FAILED: no decision, so none is kept for a file that can be read later (PIXD-198) */
export async function automatic(photo, shape, detections, failed = false) {
  let image = { width: photo.width, height: photo.height };
  const bytes = await withPhoto(photo.file, async (bytes) => bytes);
  try {
    const meta = await sharp(bytes, { failOn: "error" }).metadata();
    image = {
      width: meta.autoOrient?.width ?? meta.width,
      height: meta.autoOrient?.height ?? meta.height,
    };
  } catch {
    // Leave decode failure accounting to the renderer. Never crop blindly.
    failed = true;
  }
  const { width: W, height: H } = image;
  const largest = Math.max(0, ...detections.map((f) => f.w * f.h));
  const faces = detections.map((f) => ({
    ...describe(f, image),
    used: f.w * f.h >= largest * MIN_SHARE,
  }));
  const kept = faces.filter((f) => f.used);
  const confidence = kept.length ? Math.min(...kept.map((f) => f.score)) : null;
  const fill = fillCrop(W, H, shape.width, shape.height);
  let crop = fill,
    rule = "content",
    fallback = null,
    eyesOnThird = false;
  if (failed) fallback = "analysis unavailable";
  else if (!manualRect(fill, image, shape)) fallback = "aspect does not fit";
  else if (!kept.length) {
    try {
      crop = await content(bytes, image, fill);
    } catch {
      // Analysis is optional. Cache a normal fit decision so the renderer
      // can display the source or count its own decode failure.
      fallback = "analysis unavailable";
    }
  } else {
    const left = Math.min(...kept.map((f) => f.zone.left));
    const top = Math.min(...kept.map((f) => f.zone.top));
    const right = Math.max(...kept.map((f) => f.zone.left + f.zone.width));
    const bottom = Math.max(...kept.map((f) => f.zone.top + f.zone.height));
    const group = kept.length > 1;
    const { box, turns } = kept[0];
    const sideways = kept.every((f) => f.turns % 2 === 1);
    const yaw = turns === 2 ? -kept[0].yaw : kept[0].yaw;
    const centre = group ? (left + right) / 2 : box.left + box.width / 2;
    const target =
      group || sideways || Math.abs(yaw) <= 0.12
        ? 0.5
        : yaw > 0
          ? 1 / 3
          : 2 / 3;
    rule = group
      ? "group centred"
      : target === 0.5
        ? "centred"
        : yaw > 0
          ? "look right"
          : "look left";
    const line = kept.reduce((sum, f) => sum + f.eyeY, 0) / kept.length;
    const middle = group ? (top + bottom) / 2 : box.top + box.height / 2;
    const { width, height } = fill;
    if (right - left > width || bottom - top > height)
      fallback = group ? "group does not fit" : "face does not fit";
    else {
      crop = {
        width,
        height,
        left: clamp(
          Math.round(centre - target * width),
          Math.max(0, right - width),
          Math.min(left, W - width),
        ),
        top: clamp(
          Math.round(sideways ? middle - height / 2 : line - height / 3),
          Math.max(0, bottom - height),
          Math.min(top, H - height),
        ),
      };
      eyesOnThird =
        !sideways &&
        kept.every((f) => f.eyes.length === 2) &&
        Math.abs(line - crop.top - height / 3) <= 0.5;
    }
  }
  if (fallback) crop = { left: 0, top: 0, width: W, height: H };
  const exceptions = [];
  if (fallback) exceptions.push(fallback);
  if (confidence !== null && confidence < 0.85)
    exceptions.push("low confidence");
  if (kept.length && largest < 0.02) exceptions.push("small face");
  return {
    image,
    faces,
    confidence,
    largest,
    exceptions,
    rule: fallback ? "fit" : rule,
    eyesOnThird,
    mode: fallback ? "fit" : "crop",
    crop,
    share: (crop.width * crop.height) / (W * H),
    fallback,
  };
}

/** Overrides are client-local, never written into the shared automatic cache.
 * @param {Decision} decision @param {SmartInput} input */
export function applyManual(decision, input) {
  const crop = manualRect(input.manual, decision.image, input.shape);
  if (!crop) return decision;
  return {
    ...decision,
    rule: "manual",
    mode: "crop",
    crop,
    fallback: null,
    eyesOnThird: false,
    share:
      (crop.width * crop.height) /
      (decision.image.width * decision.image.height),
  };
}

/** One shared automatic decision per fingerprint, algorithm and aspect. The
 * service persists completed results in the corresponding faces.json entry.
 * Never cache a client's manual override here. */
export class SmartCropCache {
  /** @param {() => void} save */
  constructor(save) {
    this.save = save;
    /** @type {Map<string, Promise<Decision>>} */
    this.pending = new Map();
  }

  /** @param {Photo} photo @param {SmartInput} input @param {import("./service.js").FaceEntry} entry */
  async get(photo, input, entry) {
    const key = `${input.version}/${input.aspect}`;
    const decisions = (entry.decisions ??= {});
    if (decisions[key]) return decisions[key];
    const job = input.source + "/" + key;
    const pending = this.pending.get(job);
    if (pending) return pending;
    const failed = entry.failed || (entry.faces > 0 && !entry.detections);
    const work = automatic(photo, input.shape, entry.detections ?? [], failed);
    this.pending.set(job, work);
    try {
      const result = await work;
      decisions[key] = result;
      // Bound the viewport variants if a tablet reports changing sizes.
      const keys = Object.keys(decisions);
      if (keys.length > 8) delete decisions[keys[0]];
      this.save();
      return result;
    } finally {
      this.pending.delete(job);
    }
  }
}
