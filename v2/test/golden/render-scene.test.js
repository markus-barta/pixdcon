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

test("render-scene: a Pixoo scene outside the repository tree renders every scenario of a directory to the stored golden frames", async (t) => {
  requireNetGuard();
  const { dataDir, target } = await foreignScene(
    t,
    "pixoo/funkeykid.js",
    "funkeykid",
  );
  const names = await copyScenarios(join(dataDir, "scenarios"), (name) =>
    name.startsWith("funkeykid--"),
  );
  assert.ok(names.length >= 19, "all funkeykid scenarios");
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
  const { dataDir, target } = await foreignScene(
    t,
    "pixoo/funkeykid.js",
    "funkeykid",
  );
  const scenario = join(FIXTURES_DIR, "funkeykid--status-ready.json");
  const out = join(dataDir, "frames");

  const missing = await run(["--scene", target]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--scene, --scenario and --out are required/);

  const unknown = await run(["--nope"]);
  assert.equal(unknown.code, 2);

  const absent = await run([
    "--scene",
    join(dataDir, "scenes/funkeykid/none.js"),
    "--scenario",
    scenario,
    "--out",
    out,
  ]);
  assert.equal(absent.code, 1);
  assert.match(absent.stderr, /none\.js/);

  const shallow = await run([
    "--scene",
    "/funkeykid.js",
    "--scenario",
    scenario,
    "--out",
    out,
  ]);
  assert.equal(shallow.code, 1);
  assert.match(shallow.stderr, /two directories below a data directory/);

  const broken = join(dataDir, "scenes/funkeykid/broken.js");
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
  await writeFile(bad, JSON.stringify({ name: "x", scene: "funkeykid" }));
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
