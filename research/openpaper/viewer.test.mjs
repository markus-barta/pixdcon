import { test } from "node:test";
import assert from "node:assert/strict";
import { blur, planes } from "./filters.mjs";
import { views, metrics, reflectance } from "./viewer.mjs";
import { inks, predict } from "./model.mjs";
import { render } from "./render.mjs";
import { catalog, separate } from "./recipes.mjs";
import { tone } from "./photo.mjs";

const width = 180,
  height = 180,
  n = width * height;
function compare(signal, variant, region = 1) {
  const mask = new Uint8Array(n).fill(region);
  const truth = views(signal, width);
  return metrics({ width, height, mask }, truth, views(variant, width));
}
function pattern(pixel) {
  const result = planes(n);
  for (let i = 0; i < n; i++) {
    const c = pixel(i % width, Math.floor(i / width));
    for (let k = 0; k < 3; k++) result[k][i] = c[k];
  }
  return result;
}
const solid = pattern(() => [45, 0, 0]);
test("flat fields, checkerboards, stripes and a wrong hue", () => {
  const ok = compare(solid, solid);
  assert.equal(ok.wall, 0);
  const check = compare(
    solid,
    pattern((x, y) => [(x + y) % 2 ? 60 : 30, 0, 0]),
  );
  const stripe = compare(
    solid,
    pattern((x) => [x % 2 ? 60 : 30, 0, 0]),
  );
  const red = compare(
    solid,
    pattern(() => [45, 24, 0]),
    2,
  );
  assert.ok(check.near > check.wall && check.wall >= check.far);
  assert.ok(stripe.worms > check.worms && stripe.grain > ok.grain);
  assert.ok(red.skin > 10 && red.far > check.near);
  const color = compare(
    solid,
    pattern((x) => [45, 24 * Math.cos(x), 0]),
  );
  assert.ok(color.neutral > ok.neutral);
});
test("banded ramps, loss of texture and a smeared edge", () => {
  const f = (x, y) => 28 + x * 0.2 + Math.sin(y * 0.4) * 3;
  const chart = pattern((x, y) => [f(x, y) + (y > 90 ? 12 : 0), 0, 0]);
  const same = compare(chart, chart);
  const soft = compare(
    chart,
    chart.map((p) => blur(p, width, 5)),
  );
  assert.ok(
    soft.smear > 0.2 &&
      soft.detail > same.detail &&
      soft.texture < same.texture,
  );
  const ramp = pattern((x) => [28 + x * 0.2, 0, 0]);
  const steps = compare(
    ramp,
    pattern((x) => [28 + 8 * Math.floor(x / 40), 0, 0]),
  );
  assert.ok(steps.bands > 1);
});
test("constant field and 50% fine checker agree with the area-fraction predictor", () => {
  for (let k = 0; k < 6; k++) {
    const v = reflectance(new Uint8Array(n).fill(k), width);
    for (let c = 0; c < 3; c++)
      assert.ok(Math.abs(v[c][0] - inks[k][c]) < 0.0001);
  }
  const checker = Uint8Array.from(
    { length: n },
    (_, i) => (i + Math.floor(i / width)) % 2,
  );
  const v = reflectance(checker, width),
    mix = predict([0.5, 0.5, 0, 0, 0, 0]);
  for (let c = 0; c < 3; c++)
    assert.ok(Math.abs(0.5 * (v[c][8000] + v[c][8001]) - mix[c]) < 0.01);
});
test("coverage sums, swap conservation, repeatability and mono ink lock", async () => {
  assert.equal(catalog().length, 20349);
  const f = { width: 42, height: 42, rgb: Buffer.alloc(42 * 42 * 3) };
  for (let k = 0; k < f.rgb.length; k++) f.rgb[k] = (k * 71) % 251;
  const p = separate(tone(f));
  for (let i = 0; i < p.length; i += 6)
    assert.ok(Math.abs(p.slice(i, i + 6).reduce((a, b) => a + b) - 1) < 1e-5);
  assert.deepEqual(
    (await render(f, "swap")).sort(),
    (await render(f, "recipe")).sort(),
  );
  for (const m of ["feedback", "balance"]) {
    const a = await render(f, m);
    assert.deepEqual(await render(f, m), a);
    assert.ok(a.every((k) => k < 6));
  }
  f.rgb.fill(128);
  for (const m of ["feedback", "balance", "print"])
    assert.ok((await render(f, m)).every((k) => k < 2));
});
