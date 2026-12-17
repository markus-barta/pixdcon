import assert from "node:assert/strict";
import test from "node:test";
import { de, rgb, rgbLab } from "./color.mjs";
import { predict, validate, yn, inks, colors } from "./model.mjs";
import { encode, W, H } from "./bmp.mjs";

test("CIEDE2000 reference pairs, including achromatic and hue wrap", () => {
  for (const [a, b, e] of [
    [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
    [[50, 0, 0], [50, -1, 2], 2.3669],
    [[50, 2.49, -0.001], [50, -2.49, 0.0011], 7.2195],
  ])
    for (const d of [de(a, b), de(b, a)]) assert.ok(Math.abs(d - e) < 0.0001);
});
test("measured solids, XYZ power law, arbitrary coverage", () => {
  for (const [i, ink] of inks.entries()) {
    const p = inks.map((_, j) => Number(j === i));
    assert.deepEqual(predict(p), ink);
    assert.ok(de(yn(p, 3), ink) < 1e-8);
    assert.deepEqual(rgb(rgbLab(...colors[i])), colors[i]);
  }
  assert.ok(predict(Array(6).fill(1 / 6)).every(Number.isFinite));
  const v = validate();
  assert.ok(Math.abs(v.area.mean - 6.09894662) < 0.00001);
  assert.ok(v.leavePatch.mean < 2.8 && v.leavePatch.mean > 2.6);
  assert.ok(v.leavePair.mean > 5 && v.ternary.de < 4);
});
test("top down 4-bit BMP, padded palette, index order and final row", () => {
  const px = new Uint8Array(W * H);
  px.set([0, 1, 2, 3, 4, 5]);
  px.set([5, 4], W * (H - 1));
  const buf = encode(px);
  assert.equal(buf.toString("ascii", 0, 2), "BM");
  assert.equal(buf.length, 960118);
  assert.deepEqual(
    [2, 10, 14, 18, 22, 30, 34, 46].map((i) => buf.readInt32LE(i)),
    [960118, 118, 40, 1200, -1600, 0, 960000, 16],
  );
  assert.equal(buf.readUInt32LE(26), 0x40001);
  assert.deepEqual([...buf.subarray(118, 121)], [0x06, 0x12, 0x35]);
  assert.equal(buf[buf.length - 600], 0x53);
  assert.deepEqual([...buf.subarray(78, 82)], [197, 192, 192, 0]);
  assert.throws(() => encode(px.slice(1)), RangeError);
  px[W * H - 1] = 6;
  assert.throws(() => encode(px), RangeError);
});
