#!/usr/bin/env node
/**
 * Render a scene file with scenario files and write the frames (PIXD-129).
 *
 * For scenes that live outside this repository: their repository keeps the
 * scene, its scenarios and its reference pictures, and renders with the
 * pixdcon2 image it pins, so the scene is tested against the runtime that
 * runs it.
 *
 *   docker run --rm --network none \
 *     -v "$PWD/pixoo:/data/scenes/funkeykid:ro" -v "$PWD/test:/work" \
 *     ghcr.io/markus-barta/pixdcon2@sha256:… \
 *     node /app/tools/render-scene.js \
 *       --scene /data/scenes/funkeykid/funkeykid.js \
 *       --scenario /work/scenarios --out /work/frames
 *
 *   --scene     the scene module. It must sit two directories below a data
 *               directory (…/scenes/<folder>/<scene>.js), as on the display
 *               host, because scenes import ../../lib/pixoo-font.js and
 *               ../../lib/pixoo-image.js. Missing lib and assets links are
 *               created in that data directory, as the controller does.
 *   --scenario  a scenario file, or a directory: every *.json in it, by name.
 *               The format is tools/scenario/render.js `Scenario` (the format
 *               of pixdcon's own test/golden/fixtures).
 *   --out       directory for the results; created when missing.
 *
 *   --timeout-ms  real time one scenario may take, default 20000. The
 *               scenario's process is killed when it is over, also when the
 *               scene never gives control back (an endless loop).
 *
 * Per scenario <name> it writes <name>.png (the last frame, lossless) and
 * <name>.rgb (its raw RGB bytes, row by row); for an Ulanzi scene also
 * <name>.json, the AWTRIX payload. One line of JSON per scenario goes to
 * stdout. Exit code 0: every scenario rendered. 1: a scenario or the scene
 * failed (message on stderr; with a directory the others are still rendered).
 * 2: wrong arguments.
 *
 * Every scenario runs in a process of its own, so a scenario in a directory
 * gives the same frame as the same scenario alone: no module state, time zone
 * or cache is carried from one to the next.
 *
 * The clock is the scenario's: frozen at `now`, moved only by `elapsedMs`. A
 * scene that waits for a timer in init() or render() therefore never
 * continues; that is reported as a failure (exit 1), never as success.
 *
 * Network: MQTT messages come from the scenario; fetch() and https.request()
 * are answered from its `http` list. Everything else is refused by the
 * network guard this command loads first (dev/net-guard.js, the one
 * pixdcon's tests run under): TCP, TLS, UDP and DNS beyond loopback fail with
 * ENETGUARD, and no program but Node can be started. Run the container with
 * `--network none` as well; then the kernel refuses what a scene might try
 * in a way the guard does not know.
 */

// First: from here on only loopback is reachable, also for child processes.
import "../dev/net-guard.js";
import { spawn } from "node:child_process";
import { writeAll } from "./write-all.js";
import { readFile, readdir, mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { mock } from "node:test";
import { ensureDataLinks } from "../src/scenes/v1-shared.js";
import { encodePng, renderScenario } from "./scenario/render.js";
import { silentLogger } from "./scenario/scene-context.js";

const SELF = fileURLToPath(import.meta.url);

/** @param {string} message @returns {never} */
function usage(message) {
  process.stderr.write(
    `render-scene: ${message}\nusage: node tools/render-scene.js --scene <scene.js> --scenario <file.json|dir> --out <dir> [--timeout-ms <n>]\n`,
  );
  process.exit(2);
}

/**
 * The worker: one scenario in this process, which it then ends. A scenario
 * owns its process's clock, time zone and module cache.
 * @param {string} sceneFile @param {string} file @param {string} outDir
 */
async function renderOne(sceneFile, file, outDir) {
  let finished = false;
  // A scene that waits on the frozen clock leaves Node nothing to do: it
  // would end with code 0 and no frame.
  process.on("exit", (code) => {
    if (finished || code !== 0) return;
    process.exitCode = 1;
    writeAll(
      2,
      `render-scene: ${file}: ended before a frame was written. The scene waits for a timer or an answer that never comes: the clock is frozen at the scenario's "now" and moves only by "elapsedMs".\n`,
    );
  });

  /** @type {import("./scenario/render.js").Scenario} */
  const scenario = JSON.parse(await readFile(file, "utf8"));
  for (const key of ["name", "scene", "deviceType", "now", "timeZone"]) {
    if (typeof (/** @type {any} */ (scenario)[key]) !== "string")
      throw new Error(`${file}: "${key}" is required`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(scenario.name))
    throw new Error(
      `${file}: "name" becomes a file name; use letters, digits, . _ -`,
    );
  if (Number.isNaN(Date.parse(scenario.now)))
    throw new Error(`${file}: "now" is not a time`);
  const { frame, payload, brightness } = await renderScenario(mock, scenario, {
    sceneFile,
    workDir: join(tmpdir(), "pixdcon2-render"),
    hookDirs: [dirname(sceneFile)],
  });
  const written = [`${scenario.name}.png`, `${scenario.name}.rgb`];
  await writeFile(join(outDir, written[0]), await encodePng(frame));
  await writeFile(join(outDir, written[1]), frame.rgb);
  if (payload) {
    written.push(`${scenario.name}.json`);
    await writeFile(
      join(outDir, written[2]),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
  }
  // Synchronous and whole: the line is out before this process ends,
  // whatever reads it, also when it is larger than a pipe takes at once
  // (PIXD-131).
  writeAll(
    1,
    `${JSON.stringify({ name: scenario.name, width: frame.width, height: frame.height, brightness, files: written })}\n`,
  );
  finished = true;
}

/**
 * The supervisor's part: run one scenario in a worker process and hold it to
 * the deadline from outside, so a scene that never gives control back (an
 * endless loop) is ended too. The worker writes to this process's stdout and
 * stderr directly; nothing is buffered here.
 * @param {string} sceneFile @param {string} file @param {string} outDir @param {number} timeoutMs
 * @returns {Promise<boolean>} rendered
 */
function supervise(sceneFile, file, outDir, timeoutMs) {
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      [
        SELF,
        "--worker",
        "--scene",
        sceneFile,
        "--scenario",
        file,
        "--out",
        outDir,
      ],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    let late = false;
    const deadline = setTimeout(() => {
      late = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(deadline);
      process.stderr.write(`render-scene: ${file}: ${error.message}\n`);
      done(false);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(deadline);
      if (late)
        process.stderr.write(
          `render-scene: ${file}: not finished after ${timeoutMs} ms; ended\n`,
        );
      else if (signal)
        process.stderr.write(`render-scene: ${file}: ended by ${signal}\n`);
      done(!late && code === 0);
    });
  });
}

async function main() {
  /** @type {{scene?: string, scenario?: string, out?: string, "timeout-ms"?: string, worker?: boolean}} */
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        scene: { type: "string" },
        scenario: { type: "string" },
        out: { type: "string" },
        "timeout-ms": { type: "string" },
        // Internal: this process is the worker for one scenario file.
        worker: { type: "boolean" },
      },
    }));
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  if (!values.scene || !values.scenario || !values.out)
    usage("--scene, --scenario and --out are required");
  if (values.worker) {
    // Explicit ends: nothing a scene left behind may keep the worker alive.
    try {
      await renderOne(values.scene, values.scenario, values.out);
    } catch (error) {
      writeAll(
        2,
        `render-scene: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    }
    process.exit(0);
  }
  const timeoutMs = Number(values["timeout-ms"] ?? 20000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1)
    usage("--timeout-ms must be a whole number of milliseconds");

  const sceneFile = resolve(values.scene);
  const dataDir = resolve(dirname(sceneFile), "../..");
  if (dataDir === parse(dataDir).root)
    throw new Error(
      `${sceneFile}: a scene must sit two directories below a data directory, e.g. /data/scenes/<folder>/<scene>.js`,
    );
  await stat(sceneFile);
  await ensureDataLinks(dataDir, silentLogger);
  await stat(join(dataDir, "lib/pixoo-font.js")).catch(() => {
    throw new Error(
      `${dataDir}/lib does not lead to pixdcon's lib; the scene's ../../lib imports would fail`,
    );
  });

  const outDir = resolve(values.out);
  await mkdir(outDir, { recursive: true });
  const scenario = resolve(values.scenario);
  const isDir = (await stat(scenario)).isDirectory();
  const files = isDir
    ? (await readdir(scenario))
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => join(scenario, name))
    : [scenario];
  if (files.length === 0) throw new Error(`${scenario}: no *.json scenario`);
  let failed = 0;
  for (const file of files)
    if (!(await supervise(sceneFile, file, outDir, timeoutMs))) failed++;
  if (failed) {
    process.exitCode = 1;
    if (isDir)
      process.stderr.write(
        `render-scene: ${failed} of ${files.length} scenario(s) failed\n`,
      );
  }
}

// The supervisor ends by itself when its output is written. Its workers
// write to stdout and stderr directly.
main().catch((error) => {
  process.exitCode = 1;
  process.stderr.write(
    `render-scene: ${error instanceof Error ? error.message : String(error)}\n`,
  );
});
