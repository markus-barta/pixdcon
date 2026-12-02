/**
 * The one seam to the files the scenes share with the controller.
 *
 * Scenes keep the v1 scene contract and are loaded unchanged. They, and the
 * few helpers they import, sit next to src/ and are read-only for the
 * controller:
 *
 *   scenes/                 the scene modules (repo, and /data/scenes on the mount)
 *   lib/pixoo-image.js      loadPixooImage, drawPixooImage (imported by the Pixoo scenes; needs `sharp`)
 *   lib/pixoo-font.js       the 3×5 bitmap font (the Pixoo scene surface draws text with it)
 *   lib/collectors/*.js     ping and RPC collectors (imported by scenes/pixoo/health.js)
 *   lib/version.js          the validator of the release coordinate (A-104)
 *   assets/                 sprites the scenes resolve relative to their own file
 *   version.json            the release coordinate (inspr-calver-3), one per repository
 *   vendor/inspr-versioning the pinned version presentation bundle served to the UI
 *
 * No other module under src/ names these paths. The repository checkout and
 * the image have the same layout: <repo>/src/scenes/v1-shared.js and
 * /app/src/scenes/v1-shared.js, shared root <repo> or /app (the Dockerfile
 * copies the shared files next to src/). PIXDCON2_SHARED_ROOT overrides it.
 * Until PIXD-135 the controller lived in v2/ beside v1's runtime at the root.
 *
 * Owner: fixtures + edge lane worker.
 */

import { readFileSync } from "node:fs";
import { createRequire, isBuiltin, registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lstat, mkdir, symlink } from "node:fs/promises";

const here = dirname(fileURLToPath(import.meta.url));

/** Directory that holds package.json and node_modules: the repository root, or /app in the image. */
export const V2_ROOT = resolve(here, "../..");

/**
 * @returns {{root: string, scenesDir: string, libDir: string, assetsDir: string, versionFile: string, versioningDir: string}}
 */
export function sharedPaths() {
  const override = process.env.PIXDCON2_SHARED_ROOT;
  const root = override ? resolve(override) : V2_ROOT;
  return {
    root,
    scenesDir: resolve(root, "scenes"),
    libDir: resolve(root, "lib"),
    assetsDir: resolve(root, "assets"),
    versionFile: resolve(root, "version.json"),
    versioningDir: resolve(root, "vendor/inspr-versioning"),
  };
}

let hookInstalled = false;
/** @type {Set<string>} */
const sharedPrefixes = new Set();

/**
 * Make the shared files use the controller's packages.
 *
 * lib/pixoo-image.js imports `sharp`. A scene on the data mount (and a file
 * in a directory passed as `extraDirs`) sits outside the package, where Node's
 * default lookup finds no node_modules. This hook resolves every bare import
 * from a shared file or such a scene against the package's own node_modules
 * first, and falls back to the default lookup. So only one copy of the native
 * image library is loaded (two copies in one process make macOS warn about
 * duplicate classes and can crash). For lib/ and scenes/ in the checkout and
 * in the image the hook changes nothing.
 *
 * Idempotent. Call once before the first scene import: main.js and the test
 * helpers do.
 *
 * @param {{extraDirs?: string[]}} [options] more directories whose files are treated like shared files, e.g. the data directory
 */
export function installSharedResolution(options = {}) {
  const paths = sharedPaths();
  for (const dir of [
    paths.libDir,
    paths.scenesDir,
    ...(options.extraDirs ?? []),
  ])
    sharedPrefixes.add(pathToFileURL(`${resolve(dir)}/`).href);
  if (hookInstalled) return;
  hookInstalled = true;
  const anchor = pathToFileURL(resolve(V2_ROOT, "package.json")).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const bare = !/^(\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(specifier);
      const parent = context.parentURL ?? "";
      if (
        isBuiltin(specifier) ||
        !bare ||
        ![...sharedPrefixes].some((prefix) => parent.startsWith(prefix))
      ) {
        return nextResolve(specifier, context);
      }
      try {
        return nextResolve(specifier, { ...context, parentURL: anchor });
      } catch (error) {
        const notFound =
          error instanceof Error &&
          /** @type {{code?: string}} */ (error).code ===
            "ERR_MODULE_NOT_FOUND";
        if (notFound) return nextResolve(specifier, context);
        throw error;
      }
    },
  });
}

const requireShared = createRequire(import.meta.url);

/**
 * Check a version record with v1's own validator (lib/version.js): scheme
 * exactly "inspr-calver-3", version YYMMDDhhmmss.0.0 with years 10 to 99,
 * a real month, day, hour, minute and second, and a date that exists in the
 * calendar (matrix A-104). One validator for the one release coordinate of
 * the repository: v2 keeps no copy of the grammar that could drift.
 *
 * Loading lib/version.js also makes it read <shared root>/version.json
 * itself and fail closed for a bad record, with v1's message.
 *
 * @param {unknown} record parsed content of a version.json
 * @returns {{version: string, version_scheme: string}}
 * @throws {Error} "Invalid version.json: …", v1's wording
 */
export function validateVersionRecord(record) {
  const { libDir } = sharedPaths();
  const v1 = requireShared(resolve(libDir, "version.js"));
  const valid = v1.validateVersion(record);
  return { version: valid.version, version_scheme: valid.scheme };
}

/**
 * The release coordinate of the repository. Fails closed like v1 (matrix
 * A-001, A-104): no valid version record, no start.
 *
 * @returns {{version: string, version_scheme: string}}
 */
export function readVersion() {
  const { versionFile } = sharedPaths();
  let record;
  try {
    record = JSON.parse(readFileSync(versionFile, "utf8"));
  } catch (error) {
    throw new Error(
      `Invalid version.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validateVersionRecord(record);
}

/**
 * The v1 bitmap font, for the Pixoo scene surface.
 *
 * @returns {Promise<{FONT_SPECS: {WIDTH: number, HEIGHT: number, SPACING: number}, BITMAP_FONT: Record<string, number[]>, measureText: (text: string) => {width: number, height: number}}>}
 */
export async function loadV1Font() {
  const { libDir } = sharedPaths();
  return import(pathToFileURL(resolve(libDir, "pixoo-font.js")).href);
}

/**
 * Scenes on the data mount import `../../lib/…` and `../../assets/…` relative
 * to their own file, which is <data dir>/lib and <data dir>/assets. v1's image
 * provides them as symlinks next to the mount points; with v2's directory
 * mount they must exist inside the mounted directory. Creates the two links
 * when they are missing and leaves anything that is already there alone.
 *
 * @param {string} dataDir directory of config.json
 * @param {import("../types.js").Logger} logger
 * @returns {Promise<{created: string[]}>}
 */
export async function ensureDataLinks(dataDir, logger) {
  await mkdir(dataDir, { recursive: true });
  const paths = sharedPaths();
  const created = [];
  for (const [name, source] of [
    ["lib", paths.libDir],
    ["assets", paths.assetsDir],
  ]) {
    const target = resolve(dataDir, name);
    try {
      await lstat(target);
      continue;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT")
        throw error;
    }
    try {
      await symlink(source, target, "dir");
      created.push(target);
      logger.info(`Shared scene link created: ${name}`);
    } catch (error) {
      // Another startup can create the link between lstat and symlink.
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST")
        throw error;
    }
  }
  return { created };
}
