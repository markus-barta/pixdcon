/**
 * Injected dependencies for every album source. Tests pass these; adapters
 * do not call global fetch, fs, path, Date.now, or process.env themselves
 * except the single named env read below when `deps.env` is omitted.
 *
 * @typedef {object} SourceFs
 * @property {(dir: string) => Promise<import("node:fs").Dirent[]>} readdir with file types
 * @property {(path: string) => Promise<import("node:fs").Stats>} stat
 * @property {(path: string) => Promise<import("node:fs").Stats>} lstat
 * @property {(path: string) => Promise<string>} realpath
 * @property {(path: string) => Promise<Buffer | string>} readFile
 * @property {(path: string, flags: number) => Promise<import("node:fs/promises").FileHandle>} open
 *
 * @typedef {object} SourcePath
 * @property {(...parts: string[]) => string} join
 * @property {(...parts: string[]) => string} resolve
 * @property {(from: string, to: string) => string} relative
 * @property {(path: string) => boolean} isAbsolute
 * @property {(path: string) => string} basename
 * @property {(path: string) => string} extname
 * @property {(path: string) => string} dirname
 * @property {string} sep
 *
 * @typedef {object} SourceDeps
 * @property {typeof fetch} fetch
 * @property {SourceFs} fs
 * @property {SourcePath} path
 * @property {import("../../types.js").Logger} log
 * @property {{ now: () => number }} clock
 * @property {{ get: (name: string) => string | undefined }} [env] one named variable; never the whole environment
 * @property {string} [secretsDir] absolute host directory of `pixdcon-<name>` files; never from the page
 * @property {Readonly<Record<string, string | readonly string[]>>} [credentialHosts] reference name → origin (scheme, host and port) the secret may be sent to
 * @property {readonly string[]} [localRoots] absolute directories a local folder may sit inside; never from the page
 */

import { SourceError } from "./errors.js";

/**
 * @param {SourceDeps} deps
 * @returns {SourceDeps}
 */
export function requireDeps(deps) {
  if (
    deps == null ||
    typeof deps.fetch !== "function" ||
    deps.fs == null ||
    typeof deps.fs.readdir !== "function" ||
    typeof deps.fs.stat !== "function" ||
    typeof deps.fs.lstat !== "function" ||
    typeof deps.fs.realpath !== "function" ||
    typeof deps.fs.readFile !== "function" ||
    typeof deps.fs.open !== "function" ||
    deps.path == null ||
    typeof deps.path.relative !== "function" ||
    deps.log == null ||
    typeof deps.log.error !== "function" ||
    deps.clock == null ||
    typeof deps.clock.now !== "function"
  ) {
    throw new SourceError("album source: dependencies are incomplete", {
      code: "link",
    });
  }
  return deps;
}

/**
 * The value of one named variable. `deps.env` wins so tests never touch the
 * process environment. Absent `deps.env`, only that one name is read.
 *
 * @param {SourceDeps} deps
 * @param {string} name
 * @returns {string | undefined}
 */
export function readNamedEnv(deps, name) {
  if (!/^[_A-Za-z][_A-Za-z0-9]{0,80}$/.test(name)) return undefined;
  try {
    if (deps.env) return deps.env.get(name);
    return process.env[name];
  } catch {
    return undefined;
  }
}
