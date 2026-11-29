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
 * Per scenario <name> it writes <name>.png (the last frame, lossless) and
 * <name>.rgb (its raw RGB bytes, row by row); for an Ulanzi scene also
 * <name>.json, the AWTRIX payload. One line of JSON per scenario goes to
 * stdout. Exit code 0: every scenario rendered. 1: a scenario or the scene
 * failed (message on stderr). 2: wrong arguments.
 *
 * Nothing is contacted: MQTT, HTTP(S) and ping are answered from the scenario.
 * The clock is the scenario's, so the same inputs give the same bytes.
 */

import { readFile, readdir, mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { parseArgs } from "node:util";
import { mock } from "node:test";
import { ensureDataLinks } from "../src/scenes/v1-shared.js";
import { encodePng, renderScenario } from "./scenario/render.js";
import { silentLogger } from "./scenario/scene-context.js";

/** @param {string} message @returns {never} */
function usage(message) {
  process.stderr.write(
    `render-scene: ${message}\nusage: node tools/render-scene.js --scene <scene.js> --scenario <file.json|dir> --out <dir>\n`,
  );
  process.exit(2);
}

/** @param {string} path */
async function scenarioFiles(path) {
  if (!(await stat(path)).isDirectory()) return [path];
  return (await readdir(path))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(path, name));
}

async function main() {
  /** @type {{scene?: string, scenario?: string, out?: string}} */
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        scene: { type: "string" },
        scenario: { type: "string" },
        out: { type: "string" },
      },
    }));
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  if (!values.scene || !values.scenario || !values.out)
    usage("--scene, --scenario and --out are required");

  const sceneFile = resolve(values.scene);
  const sceneDir = dirname(sceneFile);
  const dataDir = resolve(sceneDir, "../..");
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
  const files = await scenarioFiles(resolve(values.scenario));
  if (files.length === 0)
    throw new Error(`${values.scenario}: no *.json scenario`);

  for (const file of files) {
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
    const { frame, payload, brightness } = await renderScenario(
      mock,
      scenario,
      {
        sceneFile,
        workDir: join(tmpdir(), "pixdcon2-render"),
        hookDirs: [sceneDir],
      },
    );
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
    process.stdout.write(
      `${JSON.stringify({ name: scenario.name, width: frame.width, height: frame.height, brightness, files: written })}\n`,
    );
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(
      `render-scene: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  },
);
