/**
 * Face detection of the photo frames (src/frames/faces.js, PIXD-136).
 *
 * The decoder, the suppression and the focus box are tested on numbers made
 * here; inference runs on synthetic pictures only: a blank one (no face) and
 * a drawn face that YuNet recognises (an SVG cartoon, nobody's photo). The
 * session is created once for the whole file.
 */

import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  CORE_ROOM,
  INPUT_SIZE,
  MIN_SCORE,
  decodeHeads,
  detectFaces,
  focusBox,
  focusEntry,
  keepAcrossTurns,
  nmsFaces,
  turnedBack,
} from "../../src/frames/faces.js";

/**
 * Heads of the 640×640 model with every value 0.
 * @returns {Record<string, Float32Array>}
 */
function emptyHeads() {
  /** @type {Record<string, Float32Array>} */
  const heads = {};
  for (const stride of [8, 16, 32]) {
    const cells = (INPUT_SIZE / stride) ** 2;
    heads[`cls_${stride}`] = new Float32Array(cells);
    heads[`obj_${stride}`] = new Float32Array(cells);
    heads[`bbox_${stride}`] = new Float32Array(cells * 4);
    heads[`kps_${stride}`] = new Float32Array(cells * 10);
  }
  return heads;
}

/**
 * Put a detection into one grid cell.
 * @param {Record<string, Float32Array>} heads
 * @param {{stride: number, row: number, col: number, cls: number, obj: number, bbox: number[], kps?: number[]}} cell
 */
function put(heads, { stride, row, col, cls, obj, bbox, kps = [] }) {
  const idx = row * (INPUT_SIZE / stride) + col;
  heads[`cls_${stride}`][idx] = cls;
  heads[`obj_${stride}`][idx] = obj;
  heads[`bbox_${stride}`].set(bbox, idx * 4);
  heads[`kps_${stride}`].set(kps, idx * 10);
}

/** @param {number} x @param {number} y @param {number} w @param {number} h @param {number} score */
const raw = (x, y, w, h, score) => ({
  x,
  y,
  w,
  h,
  score,
  landmarks: new Array(10).fill(0),
});

const near = (/** @type {number} */ a, /** @type {number} */ b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

test("decodeHeads: centre and size from the cell and the stride, five landmarks, score sqrt(cls × obj)", () => {
  const heads = emptyHeads();
  put(heads, {
    stride: 16,
    row: 3,
    col: 5,
    cls: 0.9,
    obj: 0.9,
    bbox: [0.5, 0.25, Math.log(2), Math.log(3)],
    kps: [0.1, 0.2, 0.9, 0.2, 0.5, 0.5, 0.2, 0.8, 0.8, 0.8],
  });
  const faces = decodeHeads(heads);
  assert.equal(faces.length, 1);
  const [face] = faces;
  // centre (5.5 × 16, 3.25 × 16) = (88, 52), size 32 × 48
  near(face.x, 72, 1e-5);
  near(face.y, 28, 1e-5);
  near(face.w, 32, 1e-5);
  near(face.h, 48, 1e-5);
  near(face.score, 0.9, 1e-6);
  const expected = [5.1, 3.2, 5.9, 3.2, 5.5, 3.5, 5.2, 3.8, 5.8, 3.8].map(
    (v) => v * 16,
  );
  face.landmarks.forEach((v, i) => near(v, expected[i], 1e-4));
});

test("decodeHeads: scores are clamped, below the threshold or NaN dropped, grid order kept", () => {
  const heads = emptyHeads();
  const bbox = [0, 0, 0, 0];
  put(heads, { stride: 8, row: 0, col: 1, cls: 0.9, obj: 0.5, bbox }); // sqrt(0.45) = 0.67
  put(heads, { stride: 8, row: 1, col: 0, cls: 1.5, obj: 0.64, bbox }); // sqrt(1 × 0.64) = 0.8
  put(heads, { stride: 32, row: 2, col: 2, cls: NaN, obj: 1, bbox });
  put(heads, { stride: 32, row: 19, col: 19, cls: 1, obj: 1, bbox });
  const faces = decodeHeads(heads);
  assert.equal(faces.length, 2);
  near(faces[0].score, 0.8, 1e-6);
  near(faces[1].score, 1);
  // stride 32, last cell: centre (19 × 32, 19 × 32), size 32
  near(faces[1].x, 19 * 32 - 16);
  assert.equal(decodeHeads(heads, INPUT_SIZE, INPUT_SIZE, 0.5).length, 3);
  const broken = emptyHeads();
  delete broken.kps_16;
  assert.throws(() => decodeHeads(broken), /stride 16/);
});

test("nmsFaces: OpenCV NMSBoxes on integer boxes, best first, top K", () => {
  const a = raw(100, 100, 50, 50, 0.9);
  const b = raw(110, 105, 50, 50, 0.95); // IoU with a ≈ 0.6
  const c = raw(300, 300, 40, 40, 0.8);
  assert.deepEqual(nmsFaces([a, b, c]), [b, c]);
  // A single face is kept as it is (FaceDetectorYN skips NMS).
  assert.deepEqual(nmsFaces([raw(0, 0, 1, 1, 0.1)]), [raw(0, 0, 1, 1, 0.1)]);
  // IoU above the threshold: the lower score is dropped.
  const left = raw(0, 0, 10, 10, 0.9);
  const touching = raw(5, 0, 10, 10, 0.8); // 50 / 150 = 0.333 > 0.3
  assert.equal(nmsFaces([left, touching]).length, 1);
  // Ties keep the input order (stable sort).
  const t1 = raw(0, 0, 10, 10, 0.9);
  const t2 = raw(100, 0, 10, 10, 0.9);
  assert.deepEqual(nmsFaces([t1, t2]), [t1, t2]);
  // Only the best 50 are considered.
  const many = Array.from({ length: 60 }, (_, i) =>
    raw(i * 20, 0, 10, 10, 0.8 + i / 1000),
  );
  const kept = nmsFaces(many);
  assert.equal(kept.length, 50);
  assert.equal(kept[0], many[59]);
});

test("turnedBack: a face from a turned copy lands where it is in the upright photo", () => {
  const face = {
    x: 10,
    y: 20,
    w: 5,
    h: 8,
    score: 0.9,
    landmarks: [11, 22, 13, 22, 12, 24, 11, 26, 13, 26],
  };
  // Upright photo 100 × 50. Copy turned 90° counter-clockwise (50 × 100):
  // (x, y) → (99 - y, x).
  const back = turnedBack(face, 1, 100, 50);
  assert.deepEqual(back.box, [71, 10, 79, 15]);
  assert.deepEqual(back.marks[0], [77, 11]);
  assert.deepEqual(turnedBack(face, 0, 100, 50).box, [10, 20, 15, 28]);
  // 180°: (x, y) → (99 - x, 49 - y)
  assert.deepEqual(turnedBack(face, 2, 100, 50).box, [84, 21, 89, 29]);
  // 90° clockwise (50 × 100): (x, y) → (y, 49 - x)
  assert.deepEqual(turnedBack(face, 3, 100, 50).box, [20, 34, 28, 39]);
});

test("keepAcrossTurns: the same face found in two turns counts once, the better one", () => {
  const one = {
    box: /** @type {[number, number, number, number]} */ ([10, 10, 50, 60]),
    marks: [],
    score: 0.8,
  };
  const same = {
    box: /** @type {[number, number, number, number]} */ ([12, 11, 52, 62]),
    marks: [],
    score: 0.9,
  };
  const other = {
    box: /** @type {[number, number, number, number]} */ ([200, 10, 240, 60]),
    marks: [],
    score: 0.85,
  };
  assert.deepEqual(keepAcrossTurns([one, other, same]), [same, other]);
});

/** A face in a 1000 × 500 photo: box 400…600 × 100…300, eyes at y 150. */
const FACE = {
  x: 0.4,
  y: 0.2,
  w: 0.2,
  h: 0.4,
  score: 0.9,
  landmarks: /** @type {Array<[number, number]>} */ ([
    [0.45, 0.3],
    [0.55, 0.3],
    [0.5, 0.4],
    [0.46, 0.5],
    [0.54, 0.5],
  ]),
};

test("focusEntry: the ten numbers of focus.json", () => {
  assert.deepEqual(focusEntry([], 1000, 500), []);
  assert.equal(focusBox([], 1000, 500), null);
  // Marks span 100 × 100 px, room 30 px: core 420…580 × 120…280.
  assert.equal(CORE_ROOM, 0.3);
  assert.deepEqual(
    focusEntry([FACE], 1000, 500),
    [0.5, 0.3, 0.4, 0.2, 0.6, 0.6, 0.42, 0.24, 0.58, 0.56],
  );
  assert.deepEqual(focusBox([FACE], 1000, 500), {
    x: 0.42,
    y: 0.24,
    w: 0.16,
    h: 0.32,
  });
});

test("focusEntry: passers-by are left out, the rest is united, the core stays within each face", () => {
  // Under 15 % of the largest face's area: ignored.
  const passerBy = { x: 0.9, y: 0.9, w: 0.02, h: 0.04, score: 0.95 };
  assert.deepEqual(
    focusEntry([FACE, passerBy], 1000, 500),
    focusEntry([FACE], 1000, 500),
  );
  // A second face of fair size: the boxes are united.
  const second = {
    x: 0.1,
    y: 0.5,
    w: 0.1,
    h: 0.2,
    score: 0.8,
    landmarks: /** @type {Array<[number, number]>} */ ([
      [0.13, 0.55],
      [0.17, 0.55],
      [0.15, 0.6],
      [0.13, 0.65],
      [0.17, 0.65],
    ]),
  };
  const entry = focusEntry([FACE, second], 1000, 500);
  assert.equal(entry[2], 0.1);
  assert.equal(entry[5], 0.7);
  // second: marks 130…170 × 275…325 px, room 0.3 × 50 = 15 → core 115…185 × 260…340 px
  assert.deepEqual(entry.slice(6), [0.115, 0.24, 0.58, 0.68]);
  // eyes: x 130…550 → 0.34; y 150…275 → 0.425
  assert.deepEqual(entry.slice(0, 2), [0.34, 0.425]);
  // Room larger than the face: the core is the face's box.
  const wide = {
    ...FACE,
    landmarks: /** @type {Array<[number, number]>} */ ([
      [0.41, 0.21],
      [0.59, 0.21],
      [0.5, 0.4],
      [0.41, 0.59],
      [0.59, 0.59],
    ]),
  };
  assert.deepEqual(
    focusEntry([wide], 1000, 500).slice(6),
    [0.4, 0.2, 0.6, 0.6],
  );
  // Without landmarks: the face's box, its middle as the eyes.
  assert.deepEqual(
    focusEntry([{ x: 0.1, y: 0.1, w: 0.2, h: 0.2, score: 0.9 }], 100, 100),
    [0.2, 0.2, 0.1, 0.1, 0.3, 0.3, 0.1, 0.1, 0.3, 0.3],
  );
  assert.throws(() => focusEntry([FACE], 0, 500), RangeError);
});

/** A drawn face (SVG cartoon) on a grey-blue wall, 640 × 480. */
const CARTOON = `<svg width="640" height="480" xmlns="http://www.w3.org/2000/svg">
<defs><radialGradient id="skin" cx="50%" cy="45%" r="60%"><stop offset="0%" stop-color="#f2c9a8"/><stop offset="100%" stop-color="#b07a58"/></radialGradient></defs>
<rect width="640" height="480" fill="#6b7f95"/>
<ellipse cx="320" cy="250" rx="110" ry="135" fill="url(#skin)"/>
<path d="M215 210 Q320 60 425 210 Q400 120 320 115 Q240 120 215 210 Z" fill="#3b2a20"/>
<ellipse cx="280" cy="230" rx="18" ry="9" fill="#fff"/><circle cx="280" cy="230" r="7" fill="#2a1a10"/>
<ellipse cx="360" cy="230" rx="18" ry="9" fill="#fff"/><circle cx="360" cy="230" r="7" fill="#2a1a10"/>
<path d="M258 212 Q280 200 302 212" stroke="#3b2a20" stroke-width="5" fill="none"/>
<path d="M338 212 Q360 200 382 212" stroke="#3b2a20" stroke-width="5" fill="none"/>
<path d="M320 240 L308 290 Q320 298 332 290" stroke="#9a6446" stroke-width="4" fill="none"/>
<path d="M285 320 Q320 340 355 320" stroke="#8a3030" stroke-width="7" fill="none"/>
<rect x="250" y="380" width="140" height="100" fill="#2d3e50"/>
</svg>`;

test("inference: a blank photo has no faces; calls run one after another on one session", async () => {
  const blank = await sharp({
    create: { width: 1200, height: 900, channels: 3, background: "#808080" },
  })
    .jpeg()
    .toBuffer();
  assert.deepEqual(await detectFaces(blank), []);
  const results = await Promise.all([
    detectFaces(blank),
    detectFaces(blank),
    detectFaces(blank),
  ]);
  assert.deepEqual(results, [[], [], []]);
  // A broken photo rejects and does not block the next call.
  await assert.rejects(detectFaces(Buffer.from("not a photo")));
  assert.deepEqual(await detectFaces(blank), []);
});

test("inference: the drawn face is found, upright and turned, with its eyes where they are drawn", async () => {
  const jpeg = await sharp(Buffer.from(CARTOON))
    .jpeg({ quality: 90 })
    .toBuffer();
  const [face, ...rest] = await detectFaces(jpeg);
  assert.equal(rest.length, 0);
  assert.ok(face.score >= MIN_SCORE, `score ${face.score}`);
  // The head is drawn 210…430 × 115…385 of 640 × 480.
  assert.ok(
    face.x > 0.3 &&
      face.x < 0.4 &&
      face.x + face.w > 0.6 &&
      face.x + face.w < 0.7,
    `x ${face.x} w ${face.w}`,
  );
  assert.ok(
    face.y > 0.2 &&
      face.y < 0.35 &&
      face.y + face.h > 0.7 &&
      face.y + face.h < 0.85,
    `y ${face.y} h ${face.h}`,
  );
  const landmarks = face.landmarks ?? [];
  assert.equal(landmarks.length, 5);
  // Eyes at (280, 230) and (360, 230).
  near(landmarks[0][0], 280 / 640, 0.03);
  near(landmarks[0][1], 230 / 480, 0.03);
  near(landmarks[1][0], 360 / 640, 0.03);
  const box = focusBox([face], 640, 480);
  assert.ok(
    box && box.x < 280 / 640 && box.x + box.w > 360 / 640,
    "the focus holds both eyes",
  );

  // Lying on its side (turned 90° clockwise): found in a turned copy and
  // reported in the photo as it is.
  const turned = await sharp(jpeg).rotate(90).jpeg({ quality: 90 }).toBuffer();
  const [side] = await detectFaces(turned);
  assert.ok(side, "found lying down");
  assert.equal(side.turns, 1);
  // Upright (x, y) → turned (1 - y - h, x) in fractions.
  near(side.x, 1 - face.y - face.h, 0.03);
  near(side.y, face.x, 0.03);

  // The same photo stored turned with an EXIF orientation: reported upright.
  const tagged = await sharp(jpeg)
    .rotate(270)
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 90 })
    .toBuffer();
  const [upright] = await detectFaces(tagged);
  near(upright.x, face.x, 0.02);
  near(upright.y, face.y, 0.02);
});
