import { join } from "node:path";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { root } from "./vendor.mjs";
import { photo } from "./photo.mjs";
import sharp from "sharp";

// Reproduction is offline. See REPORT for the two public-domain source pages.
export const sources = {
  "portrait.jpg": [
    "https://upload.wikimedia.org/wikipedia/commons/3/32/Jessica_Watkins_Astronaut_portrait.jpg",
    "0884e5caaee9c920fd870f176df6e34688f7126e01cacb36e2ce1e11d82bc7a3",
  ],
  "infant.jpg": [
    "https://catalog.archives.gov/medialz/presidential-libraries/truman/photographs/72/72-3413.jpg",
    "37a44356f2b2c3da89f286155355e1f0b9a328791f98e1fdd9089121de6dcf5c",
  ],
};
export const cases = {
  portrait: ["portrait.jpg"],
  elder: ["old_men.jpg", [0.635, 0.5]],
  hands: ["hands.png", [0.54, 0.5]],
  lake: ["landscape.png"],
  night: ["buildings.jpeg", [0.69, 0.5]],
  infant: ["infant.jpg"],
  studio: ["professional_photo.jpeg"],
  grass: ["littledog.jpg"],
  fields: ["landscape.jpg"],
  mono: ["blackandwhitesoldiers.jpg"],
  scan: ["be-kind-to-books-club-lccn2011645392.jpg"],
  type: ["doctor.jpg"],
  baby: ["baby.png"],
  paint: ["paint.jpg"],
  winter: [],
  sky: [],
  toys: [],
};
export const main = Object.keys(cases).slice(0, 6);
export const cache = join(import.meta.dirname, ".cache");
export const pathFor = (name, method) =>
  join(cache, name + "-" + method + ".raw");
function synthetic(name, w, h) {
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const x = (i % w) / w,
      y = Math.floor(i / w) / h;
    let color = [60 + 157 * y, 130 + 104 * y, 208 + 42 * y];
    if (name === "winter") {
      const horizon = 0.42 + 0.06 * Math.sin(10 * x);
      if (y > horizon) {
        const t = (y - horizon) * 40 + 4 * Math.sin(54 * x + 37 * y);
        color = [220 + t, 230 + t * 0.7, 242 + t * 0.48];
        if (Math.abs(x - 0.47) < 0.15 * (y - 0.31) && y < 0.69)
          color = [24, 55, 49];
      }
    }
    if (name === "toys") {
      color = [208, 204, 190];
      const k = Math.floor(3 * x) + 3 * Math.floor(y * 2);
      const u = ((3 * x) % 1) - 0.5,
        v = ((2 * y) % 1) - 0.5;
      const d = Math.hypot(u, v);
      if (d < 0.46) {
        const light =
          0.65 + 0.35 * Math.sqrt(1 - (d / 0.46) ** 2) - v * 0.38 - u * 0.26;
        const gloss = 170 * Math.exp(-80 * ((u + 0.14) ** 2 + (v + 0.19) ** 2));
        color = [
          [245, 18, 16],
          [255, 206, 0],
          [12, 105, 252],
          [21, 182, 56],
          [246, 99, 2],
          [188, 42, 197],
        ][k].map((c) => c * light + gloss);
      }
    }
    rgb.set(
      color.map((v) => Math.max(0, Math.min(255, Math.round(v)))),
      3 * i,
    );
  }
  return { rgb, width: w, height: h };
}
export async function sample(name) {
  const width = main.includes(name) ? 1200 : 384,
    height = (width * 4) / 3;
  const [file, focus] = cases[name];
  if (!file) return synthetic(name, width, height);
  const path =
    file in sources
      ? join(cache, file)
      : join(root, "examples/sampleImages", file);
  if (
    file in sources &&
    createHash("sha256").update(readFileSync(path)).digest("hex") !==
      sources[file][1]
  )
    throw Error("Source changed: " + file);
  return photo(path, width, height, focus);
}
if (import.meta.main) {
  mkdirSync(cache, { recursive: true });
  const { render, methods } = await import("./render.mjs");
  const times = [];
  for (const name in cases) {
    const frame = await sample(name);
    await sharp(frame.rgb, {
      raw: { width: frame.width, height: frame.height, channels: 3 },
    })
      .resize(240, 320)
      .png()
      .toFile(join(cache, name + "-source.png"));
    for (const m of methods) {
      const start = process.cpuUsage();
      const dots = await render(frame, m);
      const { user, system } = process.cpuUsage(start);
      writeFileSync(pathFor(name, m), dots);
      const cpu = (user + system) / 1e6;
      times.push({
        name,
        method: m,
        cpu,
        peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      });
      console.log(name, m, cpu.toFixed(2), times.at(-1).peakMiB);
    }
    writeFileSync(join(cache, "times.json"), JSON.stringify(times));
  }
}
