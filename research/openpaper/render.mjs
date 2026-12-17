import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vendor, vendorMethods, mappedVendor } from "./vendor.mjs";
import { tone, photo } from "./photo.mjs";
import { separate } from "./recipes.mjs";
import { diffuse, search } from "./placement.mjs";
import { encode, preview } from "./bmp.mjs";
import sharp from "sharp";

export const methods = [
  ...Object.keys(vendorMethods),
  "dbs",
  "recipe",
  "swap",
  "feedback",
  "print",
  "balance",
  "mapped-jjn",
  "mapped-sierra2",
];
export async function render(frame, method) {
  if (!methods.includes(method)) throw Error("Choose " + methods.join(", "));
  if (Object.hasOwn(vendorMethods, method)) return vendor(frame, method);
  const target = tone(frame, method),
    p = separate(target);
  if (method.startsWith("mapped-"))
    return mappedVendor(frame, method.slice(7), p);
  const dots = diffuse(p, frame.width);
  return method === "recipe"
    ? dots
    : search(dots, p, target, frame.width, method);
}
if (import.meta.main) {
  const [
    input,
    mode = "all",
    dir = join(import.meta.dirname, "compare", "render"),
    fx = ".5",
    fy = ".5",
  ] = process.argv.slice(2);
  if (!input)
    throw Error(
      "node render.mjs photo [all|method] [output-directory] [focus-x focus-y]",
    );
  mkdirSync(dir, { recursive: true });
  const frame = await photo(input, 1200, 1600, [Number(fx), Number(fy)]);
  for (const name of mode === "all" ? methods : [mode]) {
    const cpu = process.cpuUsage();
    const dots = await render(frame, name);
    writeFileSync(join(dir, name + ".bmp"), encode(dots));
    const { user, system } = process.cpuUsage(cpu);
    console.log(
      name,
      ((user + system) / 1e6).toFixed(2),
      "CPU s",
      Math.round(process.resourceUsage().maxRSS / 1024),
      "MiB peak so far",
    );
    await sharp(preview(dots), {
      raw: { width: frame.width, height: frame.height, channels: 3 },
    })
      .png()
      .toFile(join(dir, name + ".png"));
  }
}
