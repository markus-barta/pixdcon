/**
 * tools/render-scene.js, the scenario renderer the pixdcon2 image ships for
 * scenes that live in another repository (PIXD-129).
 *
 * The command runs as its own process, as in the image, on a scene that was
 * copied out of this repository's tree, and its pictures are compared with
 * the stored golden frames: one renderer, whoever calls it.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sharedPaths } from "../../src/scenes/v1-shared.js";
import {
  FIXTURES_DIR,
  FRAMES_DIR,
  OUT_DIR,
  decodePng,
} from "../helpers/golden.js";
import { requireNetGuard } from "../helpers/harness.js";

const TOOL = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../tools/render-scene.js",
);

/** @param {string[]} args @returns {Promise<{code: number, stdout: string, stderr: string}>} */
function run(args) {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [TOOL, ...args],
      { timeout: 15000 },
      (error, stdout, stderr) =>
        done({
          code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
          stdout,
          stderr,
        }),
    );
  });
}

/** A data directory as on the display host, with one scene from this repository in a folder of its own.
 * @param {import("node:test").TestContext} t @param {string} sceneFile path under scenes/ @param {string} folder
 */
async function foreignScene(t, sceneFile, folder) {
  await mkdir(OUT_DIR, { recursive: true });
  const dataDir = await mkdtemp(join(OUT_DIR, "render-scene-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sceneDir = join(dataDir, "scenes", folder);
  await mkdir(sceneDir, { recursive: true });
  const target = join(sceneDir, sceneFile.split("/").at(-1) ?? "");
  await copyFile(join(sharedPaths().scenesDir, sceneFile), target);
  return { dataDir, target };
}

/** @param {string} dir @param {(name: string) => boolean} keep */
async function copyScenarios(dir, keep) {
  await mkdir(dir, { recursive: true });
  const names = (await readdir(FIXTURES_DIR)).filter(
    (name) => name.endsWith(".json") && keep(name),
  );
  for (const name of names)
    await copyFile(join(FIXTURES_DIR, name), join(dir, name));
  // The command goes through the directory by file name.
  return names.sort().map((name) => name.slice(0, -".json".length));
}

test("render-scene: a Pixoo scene outside the repository tree renders the scenarios of a directory to the stored golden frames", async (t) => {
  requireNetGuard();
  const { dataDir, target } = await foreignScene(t, "pixoo/home.js", "foreign");
  // home draws pictures from ../../assets and text with ../../lib, asks for a
  // ping and keeps no file of its own beside the scene. Every scenario is a
  // process of its own, so the test keeps to its two: a day with fresh values
  // and a night, six minutes on, with stale ones.
  const chosen = [
    "home--day-all-fresh-uv-chart.json",
    "home--night-everything-stale.json",
  ];
  const names = await copyScenarios(join(dataDir, "scenarios"), (name) =>
    chosen.includes(name),
  );
  assert.equal(names.length, chosen.length);
  const out = join(dataDir, "frames");
  const result = await run([
    "--scene",
    target,
    "--scenario",
    join(dataDir, "scenarios"),
    "--out",
    out,
  ]);
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => line.name),
    names,
    "one line per scenario, in name order",
  );
  for (const name of names) {
    const expected = await decodePng(
      await readFile(join(FRAMES_DIR, `${name}.png`)),
    );
    const png = await decodePng(await readFile(join(out, `${name}.png`)));
    assert.deepEqual(png, expected, `${name}: PNG equals the golden frame`);
    assert.deepEqual(
      new Uint8Array(await readFile(join(out, `${name}.rgb`))),
      expected.rgb,
      `${name}: raw RGB equals the golden frame`,
    );
  }
  // The links a scene's ../../lib and ../../assets imports need were created.
  assert.ok((await lstat(join(dataDir, "lib"))).isSymbolicLink());
  assert.ok((await lstat(join(dataDir, "assets"))).isSymbolicLink());
});

test("render-scene: an Ulanzi scene writes the AWTRIX payload next to its picture", async (t) => {
  const { dataDir, target } = await foreignScene(t, "ulanzi/clock.js", "mine");
  const name = "clock--default-with-seconds";
  const out = join(dataDir, "frames");
  const result = await run([
    "--scene",
    target,
    "--scenario",
    join(FIXTURES_DIR, `${name}.json`),
    "--out",
    out,
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(await readFile(join(out, `${name}.json`), "utf8")),
    JSON.parse(await readFile(join(FRAMES_DIR, `${name}.json`), "utf8")),
  );
  assert.deepEqual(
    await decodePng(await readFile(join(out, `${name}.png`))),
    await decodePng(await readFile(join(FRAMES_DIR, `${name}.png`))),
  );
});

test("render-scene: wrong arguments exit 2; a bad scene place, a broken scene and a bad scenario exit 1 and say why", async (t) => {
  const { dataDir, target } = await foreignScene(t, "pixoo/home.js", "foreign");
  const scenario = join(FIXTURES_DIR, "home--day-all-fresh-uv-chart.json");
  const out = join(dataDir, "frames");

  const missing = await run(["--scene", target]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--scene, --scenario and --out are required/);

  const unknown = await run(["--nope"]);
  assert.equal(unknown.code, 2);

  const absent = await run([
    "--scene",
    join(dataDir, "scenes/foreign/none.js"),
    "--scenario",
    scenario,
    "--out",
    out,
  ]);
  assert.equal(absent.code, 1);
  assert.match(absent.stderr, /none\.js/);

  const shallow = await run([
    "--scene",
    "/home.js",
    "--scenario",
    scenario,
    "--out",
    out,
  ]);
  assert.equal(shallow.code, 1);
  assert.match(shallow.stderr, /two directories below a data directory/);

  const broken = join(dataDir, "scenes/foreign/broken.js");
  await copyFile(target, broken);
  const { appendFile, writeFile } = await import("node:fs/promises");
  await appendFile(broken, "\nthis is not javascript(\n");
  const syntax = await run([
    "--scene",
    broken,
    "--scenario",
    scenario,
    "--out",
    out,
  ]);
  assert.equal(syntax.code, 1);
  assert.match(syntax.stderr, /^render-scene: /);

  const bad = join(dataDir, "bad.json");
  await writeFile(bad, JSON.stringify({ name: "x", scene: "home" }));
  const invalid = await run([
    "--scene",
    target,
    "--scenario",
    bad,
    "--out",
    out,
  ]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /"deviceType" is required/);
});

/** A data directory with small scenes written for one test.
 * @param {import("node:test").TestContext} t @param {Record<string, string>} files name → source, below scenes/mine/
 */
async function ownScenes(t, files) {
  const { mkdir: makeDir, writeFile } = await import("node:fs/promises");
  await makeDir(OUT_DIR, { recursive: true });
  const dataDir = await mkdtemp(join(OUT_DIR, "render-scene-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sceneDir = join(dataDir, "scenes", "mine");
  await makeDir(sceneDir, { recursive: true });
  for (const [name, source] of Object.entries(files))
    await writeFile(join(sceneDir, name), source);
  /** @param {string} name @param {Record<string, unknown>} [extra] */
  const scenario = async (name, extra = {}) => {
    const dir = join(dataDir, "scenarios");
    await makeDir(dir, { recursive: true });
    await writeFile(
      join(dir, `${name}.json`),
      JSON.stringify({
        name,
        scene: "mine",
        deviceType: "pixoo",
        now: "2026-11-29T12:00:00+01:00",
        timeZone: "Europe/Vienna",
        ...extra,
      }),
    );
    return join(dir, `${name}.json`);
  };
  return { dataDir, sceneDir, scenario };
}

test("render-scene: a scene that waits on the frozen clock, or never gives control back, is a failure with its reason, never exit 0 without a frame", async (t) => {
  const { dataDir, sceneDir, scenario } = await ownScenes(t, {
    "waits.js": `export default {
  name: "mine",
  deviceType: "pixoo",
  async init() {
    await new Promise((resolve) => setTimeout(resolve, 10));
  },
  async render(device) {
    await device.clear();
    await device.push();
    return 1000;
  },
};
`,
    // Never gives control back: only a deadline held from outside ends it.
    "hangs.js": `export default {
  name: "mine",
  deviceType: "pixoo",
  async render() {
    for (;;) {}
  },
};
`,
  });
  const out = join(dataDir, "frames");
  const file = await scenario("stalled");

  const waits = await run([
    "--scene",
    join(sceneDir, "waits.js"),
    "--scenario",
    file,
    "--out",
    out,
  ]);
  assert.equal(waits.code, 1, waits.stderr);
  assert.match(waits.stderr, /ended before a frame was written/);
  assert.match(waits.stderr, /clock is frozen/);
  assert.equal(waits.stdout, "");
  assert.deepEqual(await readdir(out), [], "no frame file");

  const hangs = await run([
    "--scene",
    join(sceneDir, "hangs.js"),
    "--scenario",
    file,
    "--out",
    out,
    "--timeout-ms",
    "400",
  ]);
  assert.equal(hangs.code, 1, hangs.stderr);
  assert.match(hangs.stderr, /not finished after 400 ms; ended/);
  assert.deepEqual(await readdir(out), [], "no frame file");

  const badTimeout = await run([
    "--scene",
    join(sceneDir, "waits.js"),
    "--scenario",
    file,
    "--out",
    out,
    "--timeout-ms",
    "soon",
  ]);
  assert.equal(badTimeout.code, 2);
});

test("render-scene: scenarios of a directory do not share module state; one failing scenario fails the run and the others are still rendered", async (t) => {
  const { dataDir, sceneDir, scenario } = await ownScenes(t, {
    "counter.js": `let count = 0;
export const next = () => ++count;
`,
    // The helper is imported once per process, whatever the scene's own cache key is.
    "counts.js": `import { next } from "./counter.js";
export default {
  name: "mine",
  deviceType: "pixoo",
  settingsSchema: { fail: { type: "boolean", default: false } },
  init(context) {
    this.fail = context.settings.get("fail");
  },
  async render(device) {
    if (this.fail) throw new Error("this scenario fails on purpose");
    await device.clear();
    device._setPixel(next(), 0, 255, 255, 255);
    await device.push();
    return 1000;
  },
};
`,
  });
  const out = join(dataDir, "frames");
  await scenario("a-first");
  await scenario("b-broken", { settings: { fail: true } });
  await scenario("c-third");
  const result = await run([
    "--scene",
    join(sceneDir, "counts.js"),
    "--scenario",
    join(dataDir, "scenarios"),
    "--out",
    out,
  ]);
  assert.equal(result.code, 1, "a failed scenario fails the run");
  assert.match(result.stderr, /1 of 3 scenario\(s\) failed/);
  assert.deepEqual(
    result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).name),
    ["a-first", "c-third"],
  );
  const first = await readFile(join(out, "a-first.rgb"));
  const third = await readFile(join(out, "c-third.rgb"));
  assert.deepEqual(third, first, "same inputs, same frame, wherever it runs");
  assert.equal(first[3], 255, "the helper counted from 1 in its own process");
});

test("PIXD-131: a result line far above what a pipe takes at once reaches the reader whole, and the process still exits 0", async () => {
  const module = new URL("../../tools/write-all.js", import.meta.url).href;
  const size = 1_000_000;
  // A scene that logs opens process.stdout, and libuv then sets the pipe
  // non-blocking: a single writeSync writes what fits and returns.
  const script = `void process.stdout; import { writeAll } from ${JSON.stringify(module)}; writeAll(1, JSON.stringify({ brightness: "x".repeat(${size}) }) + "\\n");`;
  const stdout = await new Promise((done, fail) =>
    execFile(process.execPath, ["--input-type=module", "-e", script], { maxBuffer: 4 * size, encoding: "utf8" }, (error, out) =>
      error ? fail(error) : done(out),
    ),
  );
  assert.ok(stdout.endsWith("\n"), `the line ends: ${stdout.length} bytes read`);
  assert.equal(JSON.parse(stdout).brightness.length, size);
});

test("PIXD-131 (gate LOW): render-scene writes every line through writeAll, never with a single writeSync", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../../tools/render-scene.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\bwriteSync\s*\(/, "a single writeSync can cut a line on a pipe");
  assert.match(source, /writeAll\(\s*1,\s*`\$\{JSON\.stringify\(\{ name: scenario\.name/, "the result line goes through writeAll");
});
