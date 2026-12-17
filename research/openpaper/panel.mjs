import { randomInt } from "node:crypto";
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { encode, W, H } from "./bmp.mjs";
import { main, pathFor } from "./cases.mjs";

export const dir = join(import.meta.dirname, "panel");
export const shortlist = ["jjn", "feedback", "balance", "print"];
export const full = [...shortlist, "sierra2"];
export const origins = { portrait: [304, 85], lake: [375, 22] };
const font = [
  [14, 17, 17, 31, 17, 17, 17],
  [30, 17, 17, 30, 17, 17, 30],
  [15, 16, 16, 16, 16, 16, 15],
  [30, 17, 17, 17, 17, 17, 30],
];
function label(dots, left, top, k) {
  for (let y = 0; y < 58; y++)
    for (let x = 0; x < 46; x++) {
      const u = Math.floor((x - 8) / 6),
        v = Math.floor((y - 8) / 6);
      const black =
        u >= 0 && u < 5 && v >= 0 && v < 7 && font[k][v] & (16 >> u);
      dots[(top + y + 12) * W + left + x + 12] = black ? 0 : 1;
    }
}
function randomOrder() {
  const order = [...shortlist];
  for (let i = 3; i > 0; i--) {
    const j = randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}
if (import.meta.main) {
  mkdirSync(dir, { recursive: true });
  const keyFile = join(dir, "key.json");
  // Preserve the key on rerun so cards already transferred remain usable.
  const key = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile)) : {};
  for (const name of main) {
    for (const method of full) {
      const dots = readFileSync(pathFor(name, method));
      writeFileSync(join(dir, name + "-" + method + ".bmp"), encode(dots));
    }
    if (!Object.hasOwn(origins, name)) continue;
    const [ox, oy] = origins[name];
    const dots = new Uint8Array(W * H);
    const order = randomOrder();
    key[name] ??= Object.fromEntries(order.map((v, i) => ["ABCD"[i], v]));
    const mapping = "ABCD".split("").map((l) => key[name][l]);
    if (
      new Set(mapping).size !== 4 ||
      !mapping.every((v) => shortlist.includes(v))
    )
      throw Error("Invalid card key");
    for (let k = 0; k < 4; k++) {
      const src = readFileSync(pathFor(name, mapping[k]));
      const left = (k % 2) * 600,
        top = (k >> 1) * 800;
      for (let y = 0; y < 800; y++) {
        const i = (oy + y) * W + ox;
        dots.set(src.subarray(i, i + 600), (top + y) * W + left);
      }
      label(dots, left, top, k);
    }
    writeFileSync(keyFile, JSON.stringify(key, null, 2) + "\n");
    writeFileSync(join(dir, "blind-" + name + ".bmp"), encode(dots));
  }
}
