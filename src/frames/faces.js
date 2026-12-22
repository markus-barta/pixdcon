/**
 * Faces in a photo, for the photo frames (PIXD-136): where they are, and the
 * part of the photo a crop that fills the frame has to keep.
 *
 * Model: YuNet 2023mar (vendor/yunet/face_detection_yunet_2023mar.onnx, MIT,
 * vendor/yunet/LICENSE-yunet.txt), run with onnxruntime-web on its
 * WebAssembly CPU backend inside Node: onnxruntime-node has no build for musl
 * and the image is node:24-alpine. One thread, no worker, no network. The
 * wasm files are found next to the package's own entry, resolved with
 * import.meta.resolve, so the same code works in the repository and in /app.
 *
 * Reference: omarchy-picture-frame, tablet/frame-faces.py (OpenCV's
 * FaceDetectorYN with the same model file). Reproduced from it:
 *  - preprocessing: the photo upright (EXIF), scaled down (never up) so its
 *    long side fits the input, BGR, values 0 to 255, no mean, no scale; the
 *    rest of the input stays 0 (OpenCV pads bottom and right the same way)
 *  - decoding (FaceDetectorYN::postProcess): for the strides 8, 16 and 32 the
 *    heads cls_<s>, obj_<s>, bbox_<s>, kps_<s> over a grid of input/stride
 *    cells; score = sqrt(clamp01(cls) * clamp01(obj)); centre = (cell + d) *
 *    stride, size = exp(d) * stride; five landmarks (right eye, left eye, nose
 *    tip, mouth corners) = (cell + d) * stride
 *  - per run: score >= 0.75, then OpenCV's NMSBoxes on integer boxes (IoU
 *    0.3, top 50; only when more than one face was found)
 *  - the photo is looked at in all four quarter turns (babies are photographed
 *    lying down); the faces of all turns, best first, are kept unless they
 *    cover a kept one by 0.3 or more (IoU)
 *  - focus (focusEntry, focusBox): the ten numbers of focus.json, with the
 *    passer-by rule (a face under 0.15 of the largest one's area is ignored)
 *    and the core box: eyes, nose and mouth with room 0.3 × the longer side
 *    of their box, within the face's box
 *
 * Differences, stated plainly:
 *  - the model file has a fixed input of 640×640 (OpenCV reshapes the network
 *    to any size; onnxruntime cannot). The reference scales to a long side of
 *    800 and pads to a multiple of 32; here the long side is 640 and the pad
 *    reaches 640. Faces below roughly 12 px at that scale are missed earlier.
 *  - a face's box is clipped to the photo before the passer-by rule compares
 *    areas; the reference compares the unclipped boxes. Only a face cut by the
 *    photo's edge can come out differently.
 *  - arithmetic in double precision (OpenCV: float).
 *
 * Calls are serialized: one inference at a time, on one session that is
 * created on the first call and kept.
 *
 * Owner: frames worker.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-web";
import sharp from "sharp";
import { MIN_SHARE } from "./smart-crop.js";
import { withPhoto } from "./photo-layout.js";

/** The model file (vendored, MIT). */
export const MODEL_PATH = fileURLToPath(
  new URL(
    "../../vendor/yunet/face_detection_yunet_2023mar.onnx",
    import.meta.url,
  ),
);
/** The folder of onnxruntime-web's wasm files: where its Node entry lies (dist/). */
export const WASM_DIR = fileURLToPath(
  new URL(".", import.meta.resolve("onnxruntime-web")),
);

/** The model's input is 1×3×640×640. */
export const INPUT_SIZE = 640;
/** frame-faces.py MIN_SCORE, also the detector's score threshold. */
export const MIN_SCORE = 0.75;
/** The detector's NMS threshold (IoU) and its top K. */
export const NMS_THRESHOLD = 0.3;
export const TOP_K = 50;
/** Faces of the four turns that cover a kept one by this (IoU) or more are dropped. */
export const TURN_OVERLAP = 0.3;
/** frame-faces.py MIN_SHARE: a face under this share of the largest one's area is a passer-by. */
export { MIN_SHARE };
/** frame-faces.py CORE_ROOM: room around eyes, nose and mouth, as a share of their box's longer side. */
export const CORE_ROOM = 0.3;

const STRIDES = [8, 16, 32];

/**
 * A face as detectFaces returns it. x, y, w, h: its box as fractions of the
 * upright photo, clipped to the photo. landmarks: right eye, left eye, nose
 * tip, right and left mouth corner, as [x, y] fractions (not clipped).
 * turns: counter-clockwise quarter turns of the copy that won suppression.
 * @typedef {{x: number, y: number, w: number, h: number, score: number, turns?: number, landmarks?: Array<[number, number]>}} Face
 */
/** @typedef {{x: number, y: number, w: number, h: number}} Box */
/**
 * A face in input pixels, as the decoder finds it: box, score, and the ten
 * landmark coordinates (x0, y0, … x4, y4).
 * @typedef {{x: number, y: number, w: number, h: number, score: number, landmarks: number[]}} RawFace
 */
/**
 * A face turned back into the upright photo, in its pixels (left, top, right, bottom).
 * @typedef {{box: [number, number, number, number], marks: Array<[number, number]>, score: number, turns?: number}} UprightFace
 */

/** @param {number} value */
const clamp01 = (value) => Math.min(1, Math.max(0, value));

/**
 * Decode YuNet's twelve heads (FaceDetectorYN::postProcess).
 *
 * @param {Record<string, ArrayLike<number>>} heads cls_8 … kps_32, the data of each output
 * @param {number} [padW] input width the heads were computed for
 * @param {number} [padH] input height
 * @param {number} [scoreThreshold]
 * @returns {RawFace[]} in input pixels, in grid order
 */
export function decodeHeads(
  heads,
  padW = INPUT_SIZE,
  padH = INPUT_SIZE,
  scoreThreshold = MIN_SCORE,
) {
  /** @type {RawFace[]} */
  const faces = [];
  for (const stride of STRIDES) {
    const cols = Math.trunc(padW / stride);
    const rows = Math.trunc(padH / stride);
    const cls = heads[`cls_${stride}`];
    const obj = heads[`obj_${stride}`];
    const bbox = heads[`bbox_${stride}`];
    const kps = heads[`kps_${stride}`];
    const cells = rows * cols;
    if (
      !cls ||
      !obj ||
      !bbox ||
      !kps ||
      cls.length < cells ||
      obj.length < cells ||
      bbox.length < cells * 4 ||
      kps.length < cells * 10
    ) {
      throw new Error(
        `YuNet output for stride ${stride} is missing or too short`,
      );
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const score = Math.sqrt(clamp01(cls[idx]) * clamp01(obj[idx]));
        if (!(score >= scoreThreshold)) continue; // also drops NaN
        const cx = (c + bbox[idx * 4]) * stride;
        const cy = (r + bbox[idx * 4 + 1]) * stride;
        const w = Math.exp(bbox[idx * 4 + 2]) * stride;
        const h = Math.exp(bbox[idx * 4 + 3]) * stride;
        const landmarks = [];
        for (let n = 0; n < 5; n++) {
          landmarks.push((kps[idx * 10 + 2 * n] + c) * stride);
          landmarks.push((kps[idx * 10 + 2 * n + 1] + r) * stride);
        }
        faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, landmarks });
      }
    }
  }
  return faces;
}

/**
 * IoU of two integer rectangles, as OpenCV's rectOverlap (1 - jaccardDistance).
 * @param {number[]} a [x, y, w, h]
 * @param {number[]} b
 */
function rectOverlap(a, b) {
  const areaA = a[2] * a[3];
  const areaB = b[2] * b[3];
  if (areaA + areaB <= 0) return 1;
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  const shared = w > 0 && h > 0 ? w * h : 0;
  return shared / (areaA + areaB - shared);
}

/**
 * Non-maximum suppression as FaceDetectorYN does it: nothing when there is at
 * most one face; otherwise OpenCV's NMSBoxes on the boxes truncated to
 * integers: scores above the threshold, best first (stable), the first topK,
 * then greedy, a box is kept when it covers no kept box by more than the NMS
 * threshold.
 *
 * @param {RawFace[]} faces
 * @param {number} [scoreThreshold]
 * @param {number} [nmsThreshold]
 * @param {number} [topK]
 * @returns {RawFace[]} best first
 */
export function nmsFaces(
  faces,
  scoreThreshold = MIN_SCORE,
  nmsThreshold = NMS_THRESHOLD,
  topK = TOP_K,
) {
  if (faces.length <= 1) return faces.slice();
  const order = faces
    .map((face, index) => ({ face, index }))
    .filter(({ face }) => face.score > scoreThreshold)
    .sort((a, b) => b.face.score - a.face.score || a.index - b.index);
  if (topK > 0 && order.length > topK) order.length = topK;
  /** @param {RawFace} f */
  const rect = (f) => [
    Math.trunc(f.x),
    Math.trunc(f.y),
    Math.trunc(f.w),
    Math.trunc(f.h),
  ];
  /** @type {{face: RawFace, rect: number[]}[]} */
  const kept = [];
  for (const { face } of order) {
    const r = rect(face);
    if (kept.every((k) => rectOverlap(r, k.rect) <= nmsThreshold)) {
      kept.push({ face, rect: r });
    }
  }
  return kept.map((k) => k.face);
}

/**
 * A point of a copy turned `turns` quarter turns counter-clockwise, in the
 * upright photo of `width` × `height` (frame-faces.py turned_back.point).
 * @param {number} x @param {number} y @param {number} turns @param {number} width @param {number} height
 * @returns {[number, number]}
 */
function turnPoint(x, y, turns, width, height) {
  if (turns === 1) return [width - 1 - y, x];
  if (turns === 2) return [width - 1 - x, height - 1 - y];
  if (turns === 3) return [y, height - 1 - x];
  return [x, y];
}

/**
 * A face found on a copy turned `turns` quarter turns counter-clockwise
 * (0: as is, 1: 90° counter-clockwise, 2: 180°, 3: 90° clockwise), in the
 * upright photo of `width` × `height` pixels (frame-faces.py turned_back).
 *
 * @param {RawFace} face @param {number} turns @param {number} width @param {number} height
 * @returns {UprightFace}
 */
export function turnedBack(face, turns, width, height) {
  const corners = [
    turnPoint(face.x, face.y, turns, width, height),
    turnPoint(face.x + face.w, face.y + face.h, turns, width, height),
  ];
  const [left, right] = [corners[0][0], corners[1][0]].sort((a, b) => a - b);
  const [top, bottom] = [corners[0][1], corners[1][1]].sort((a, b) => a - b);
  /** @type {Array<[number, number]>} */
  const marks = [];
  for (let i = 0; i < 10; i += 2) {
    marks.push(
      turnPoint(face.landmarks[i], face.landmarks[i + 1], turns, width, height),
    );
  }
  return { box: [left, top, right, bottom], marks, score: face.score, turns };
}

/**
 * How much two boxes (left, top, right, bottom) cover each other, 0 to 1
 * (frame-faces.py overlap).
 * @param {number[]} a @param {number[]} b
 */
function overlap(a, b) {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (width <= 0 || height <= 0) return 0;
  const shared = width * height;
  return (
    shared /
    ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - shared)
  );
}

/**
 * The faces of the four turns, best first, without the ones that cover a
 * kept face by TURN_OVERLAP or more (frame-faces.py look).
 * @param {UprightFace[]} faces
 * @returns {UprightFace[]}
 */
export function keepAcrossTurns(faces) {
  const sorted = faces.slice().sort((a, b) => b.score - a.score); // stable, as Python's sort
  /** @type {UprightFace[]} */
  const kept = [];
  for (const face of sorted) {
    if (kept.every((other) => overlap(face.box, other.box) < TURN_OVERLAP)) {
      kept.push(face);
    }
  }
  return kept;
}

/**
 * The model input for one turn: the upright pixels turned `turns` quarter
 * turns counter-clockwise, BGR planes, 0 to 255, the rest 0.
 *
 * @param {Float32Array} input 3 × INPUT_SIZE × INPUT_SIZE, overwritten
 * @param {Uint8Array} pixels interleaved, `channels` per pixel
 * @param {number} width @param {number} height @param {number} channels @param {number} turns
 */
function fillInput(input, pixels, width, height, channels, turns) {
  input.fill(0);
  const plane = INPUT_SIZE * INPUT_SIZE;
  const tw = turns % 2 ? height : width;
  const th = turns % 2 ? width : height;
  const blue = Math.min(2, channels - 1);
  const green = Math.min(1, channels - 1);
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      const [ox, oy] = turnPoint(tx, ty, turns, width, height);
      const p = (oy * width + ox) * channels;
      const o = ty * INPUT_SIZE + tx;
      input[o] = pixels[p + blue];
      input[plane + o] = pixels[p + green];
      input[2 * plane + o] = pixels[p];
    }
  }
}

/**
 * The photo upright and scaled down (never up) to a long side of at most
 * INPUT_SIZE, as interleaved pixels.
 * @param {Buffer} input
 */
async function loadPixels(input) {
  const meta = await sharp(input, { failOn: "error" }).metadata();
  const fullW = meta.autoOrient?.width ?? meta.width;
  const fullH = meta.autoOrient?.height ?? meta.height;
  if (!fullW || !fullH) throw new Error("photo has no size");
  const scale = INPUT_SIZE / Math.max(fullW, fullH);
  let pipeline = sharp(input, { failOn: "error" }).autoOrient();
  if (scale < 1) {
    pipeline = pipeline.resize(
      Math.max(1, Math.round(fullW * scale)),
      Math.max(1, Math.round(fullH * scale)),
      { fit: "fill" },
    );
  }
  const { data, info } = await pipeline
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    pixels: new Uint8Array(data.buffer, data.byteOffset, data.length),
    width: info.width,
    height: info.height,
    channels: info.channels,
  };
}

/** @type {ort.InferenceSession | null} */
let session = null;

/** The session, created on the first call (callers are serialized). */
async function getSession() {
  if (session) return session;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = WASM_DIR.endsWith("/") ? WASM_DIR : `${WASM_DIR}/`;
  ort.env.logLevel = "error";
  const model = await readFile(MODEL_PATH);
  session = await ort.InferenceSession.create(model, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
  return session;
}

/** @type {Promise<void>} */
let turn = Promise.resolve();

/**
 * The faces in a photo.
 *
 * @param {Buffer|string} input a JPEG (or anything sharp reads), as bytes or a path
 * @returns {Promise<Face[]>} best first; boxes as fractions of the upright (EXIF-rotated) photo
 */
export async function detectFaces(input) {
  const before = turn;
  /** @type {() => void} */
  let done = () => {};
  turn = new Promise((resolve) => {
    done = resolve;
  });
  try {
    await before;
    return await detectNow(input);
  } finally {
    done();
  }
}

/** @param {Buffer|string} input @returns {Promise<Face[]>} */
async function detectNow(input) {
  const { pixels, width, height, channels } = await withPhoto(input, loadPixels);
  const model = await getSession();
  const data = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
  /** @type {UprightFace[]} */
  const found = [];
  for (let turns = 0; turns < 4; turns++) {
    fillInput(data, pixels, width, height, channels, turns);
    const tensor = new ort.Tensor("float32", data, [
      1,
      3,
      INPUT_SIZE,
      INPUT_SIZE,
    ]);
    const out = await model.run({ [model.inputNames[0]]: tensor });
    /** @type {Record<string, ArrayLike<number>>} */
    const heads = {};
    for (const name of model.outputNames) {
      heads[name] = /** @type {Float32Array} */ (out[name].data);
    }
    for (const face of nmsFaces(decodeHeads(heads))) {
      if (face.score >= MIN_SCORE) {
        found.push(turnedBack(face, turns, width, height));
      }
    }
  }
  return keepAcrossTurns(found).map((face) => {
    const left = clamp01(face.box[0] / width);
    const top = clamp01(face.box[1] / height);
    const right = clamp01(face.box[2] / width);
    const bottom = clamp01(face.box[3] / height);
    return {
      x: left,
      y: top,
      w: right - left,
      h: bottom - top,
      score: face.score,
      turns: face.turns,
      landmarks: face.marks.map(([x, y]) => [x / width, y / height]),
    };
  });
}

/** frame-faces.py share: a fraction, clamped to 0 … 1, rounded to 4 places. */
/** @param {number} value @param {number} whole */
const share = (value, whole) => Math.round(clamp01(value / whole) * 1e4) / 1e4;

/**
 * The entry of focus.json for these faces: [] when there are none, otherwise
 * ten fractions of the photo's width and height:
 *   [0, 1]  x, y: the point to ride to, the middle of the box around all eyes
 *   [2..5]  left, top, right, bottom of the box around all faces
 *   [6..9]  left, top, right, bottom of the box around all eyes, noses and
 *           mouths with some room: the part that must stay in view
 * Faces under MIN_SHARE of the largest one's area are left out. A face
 * without landmarks counts with its box (eyes: its middle; core: its box).
 *
 * @param {Face[]} faces as detectFaces returns them
 * @param {number} imageWidth pixels of the upright photo (the room around
 *   eyes, nose and mouth is measured in pixels)
 * @param {number} imageHeight
 * @returns {number[]}
 */
export function focusEntry(faces, imageWidth, imageHeight) {
  if (
    !(imageWidth > 0 && imageHeight > 0) ||
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight)
  ) {
    throw new RangeError("focusEntry: image width and height must be positive");
  }
  if (!faces || faces.length === 0) return [];
  const W = imageWidth;
  const H = imageHeight;
  const inPixels = faces.map((face) => {
    const left = face.x * W;
    const top = face.y * H;
    const right = (face.x + face.w) * W;
    const bottom = (face.y + face.h) * H;
    /** @type {Array<[number, number]>} */
    const marks =
      face.landmarks && face.landmarks.length >= 5
        ? face.landmarks.slice(0, 5).map(([x, y]) => [x * W, y * H])
        : [];
    /** @type {Array<[number, number]>} */
    const eyes =
      marks.length >= 2
        ? [marks[0], marks[1]]
        : [[(left + right) / 2, (top + bottom) / 2]];
    let core = [left, top, right, bottom];
    if (marks.length === 5) {
      const xs = marks.map(([x]) => x);
      const ys = marks.map(([, y]) => y);
      const room =
        CORE_ROOM *
        Math.max(
          Math.max(...xs) - Math.min(...xs),
          Math.max(...ys) - Math.min(...ys),
        );
      core = [
        Math.max(left, Math.min(...xs) - room),
        Math.max(top, Math.min(...ys) - room),
        Math.min(right, Math.max(...xs) + room),
        Math.min(bottom, Math.max(...ys) + room),
      ];
    }
    return {
      box: [left, top, right, bottom],
      area: (right - left) * (bottom - top),
      eyes,
      core,
    };
  });
  const largest = Math.max(...inPixels.map((face) => face.area));
  const kept = inPixels.filter((face) => face.area >= MIN_SHARE * largest);
  const eyesX = kept.flatMap((face) => face.eyes.map(([x]) => x));
  const eyesY = kept.flatMap((face) => face.eyes.map(([, y]) => y));
  /** @param {(face: typeof kept[number]) => number} pick */
  const min = (pick) => Math.min(...kept.map(pick));
  /** @param {(face: typeof kept[number]) => number} pick */
  const max = (pick) => Math.max(...kept.map(pick));
  return [
    share((Math.min(...eyesX) + Math.max(...eyesX)) / 2, W),
    share((Math.min(...eyesY) + Math.max(...eyesY)) / 2, H),
    share(
      min((f) => f.box[0]),
      W,
    ),
    share(
      min((f) => f.box[1]),
      H,
    ),
    share(
      max((f) => f.box[2]),
      W,
    ),
    share(
      max((f) => f.box[3]),
      H,
    ),
    share(
      min((f) => f.core[0]),
      W,
    ),
    share(
      min((f) => f.core[1]),
      H,
    ),
    share(
      max((f) => f.core[2]),
      W,
    ),
    share(
      max((f) => f.core[3]),
      H,
    ),
  ];
}

/**
 * The region a crop that fills the frame must keep: the box around all eyes,
 * noses and mouths with some room (numbers 6 to 9 of the focus.json entry),
 * as fractions of the upright photo; null when there are no faces.
 *
 * @param {Face[]} faces as detectFaces returns them
 * @param {number} imageWidth pixels of the upright photo
 * @param {number} imageHeight
 * @returns {Box | null}
 */
export function focusBox(faces, imageWidth, imageHeight) {
  const entry = focusEntry(faces, imageWidth, imageHeight);
  if (entry.length !== 10) return null;
  const [left, top, right, bottom] = entry.slice(6);
  return {
    x: left,
    y: top,
    w: Math.round((right - left) * 1e4) / 1e4,
    h: Math.round((bottom - top) * 1e4) / 1e4,
  };
}
