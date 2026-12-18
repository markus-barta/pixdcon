/**
 * A password is read at request time from one host-configured place derived
 * from a reference name: the env var `PIXDCON_SRC_<NAME>`, or the regular
 * file `<secretsDir>/pixdcon-<name>`. The page cannot name an env var or a
 * path. The name is `^[a-z0-9-]{1,40}$`. `secretsDir` and the origin binding
 * come from deps (host config), never from the page. A binding is an origin
 * (`https://nas.example` or `https://nas.example:8443`), not a bare hostname.
 * The file is opened with `O_NOFOLLOW` and at most 4097 bytes are read from
 * that handle. The secret is not stored on the source, not returned to the
 * page, and not placed in an error.
 */

import { constants } from "node:fs";
import { readNamedEnv } from "./deps.js";
import { SourceError } from "./errors.js";

const NAME = /^[a-z0-9-]{1,40}$/;
const SECRET_CAP = 4096;
// O_NOFOLLOW closes the gap between a name check and a later open.
// O_NONBLOCK keeps a FIFO from stalling the read.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * @typedef {object} CredentialRef
 * @property {string} name reference name; not an env var and not a path
 */

/**
 * The page body must not carry a credential, a secret, or a place to read
 * one. The album route accepts a link only.
 *
 * @param {unknown} body
 * @returns {boolean}
 */
export function pageSetsCredential(body) {
  if (body == null || typeof body !== "object" || Array.isArray(body)) return false;
  return ["credential", "password", "username", "env", "file", "secretsDir", "token", "apiKey", "apikey"].some(
    (key) => Object.prototype.hasOwnProperty.call(body, key),
  );
}

/**
 * A usable reference, or null when the value names an env var, a path, or
 * anything other than `name`. Null is not read.
 *
 * @param {unknown} value
 * @returns {CredentialRef | null}
 */
export function credentialRef(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  if ("env" in value || "file" in value || "path" in value || "secretsDir" in value) return null;
  const name = /** @type {{ name?: unknown }} */ (value).name;
  if (typeof name !== "string" || !NAME.test(name)) return null;
  return { name };
}

/**
 * The secret is bound to an origin (scheme, host and port), not a hostname.
 * `https://nas.example:8443` does not match `https://nas.example`. A bare
 * hostname does not match anything.
 *
 * @param {import("./deps.js").SourceDeps} deps
 * @param {CredentialRef | null | undefined} ref
 * @param {string} origin
 * @returns {boolean}
 */
export function credentialAllowed(deps, ref, origin) {
  const wanted = originOf(origin);
  if (ref == null || wanted == null) return false;
  const table = deps.credentialHosts;
  if (table == null || typeof table !== "object") return false;
  const allowed = table[ref.name];
  const entries = typeof allowed === "string" ? [allowed] : Array.isArray(allowed) ? allowed : [];
  return entries.some((entry) => originOf(entry) === wanted);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function originOf(value) {
  if (typeof value !== "string" || value === "") return null;
  try {
    const url = new URL(value);
    if (url.username !== "" || url.password !== "") return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Whether the derived env var is set. File existence is not checked here
 * (`describe` is synchronous). A file-backed name is "present" only when
 * host config also set an absolute `secretsDir` and bound the name to this host.
 * The value is not returned.
 *
 * @param {import("./deps.js").SourceDeps} deps
 * @param {CredentialRef | null | undefined} ref
 * @param {string} origin configured origin; a file-backed name is not "present" for any other
 * @returns {boolean}
 */
export function credentialPresent(deps, ref, origin) {
  if (!credentialAllowed(deps, ref, origin) || ref == null) return false;
  const variable = envName(ref.name);
  if (variable == null) return false;
  const value = readNamedEnv(deps, variable);
  if (typeof value === "string" && value.length > 0) return true;
  return typeof deps.secretsDir === "string" && deps.path.isAbsolute(deps.secretsDir);
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {CredentialRef | null | undefined} ref
 * @param {string} label
 * @param {string} origin configured origin; the secret is not read for any other
 * @returns {Promise<string>}
 */
export async function readSecret(deps, ref, label, origin) {
  const missing = () => new SourceError(`${label}: authentication is required`, { code: "auth" });
  if (!credentialAllowed(deps, ref, origin) || ref == null) throw missing();
  const variable = envName(ref.name);
  if (variable == null) throw missing();
  const fromEnv = readNamedEnv(deps, variable);
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  return readSecretFile(deps, ref.name, missing);
}

/**
 * `nas` → `PIXDCON_SRC_NAS`. `immich-share` → `PIXDCON_SRC_IMMICH_SHARE`.
 * @param {string} name
 * @returns {string | null}
 */
function envName(name) {
  const variable = `PIXDCON_SRC_${name.toUpperCase().replaceAll("-", "_")}`;
  return /^PIXDCON_SRC_[A-Z0-9_]{1,40}$/.test(variable) ? variable : null;
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} name
 * @param {() => SourceError} missing
 * @returns {Promise<string>}
 */
async function readSecretFile(deps, name, missing) {
  if (typeof deps.secretsDir !== "string" || !deps.path.isAbsolute(deps.secretsDir) || deps.secretsDir.includes("\0")) {
    throw missing();
  }
  const candidate = deps.path.join(deps.secretsDir, `pixdcon-${name}`);
  let rootReal;
  try {
    rootReal = await deps.fs.realpath(deps.secretsDir);
  } catch {
    throw missing();
  }
  let handle;
  try {
    handle = await deps.fs.open(candidate, READ_FLAGS);
  } catch {
    throw missing();
  }
  try {
    const info = await handle.stat();
    if (typeof info.isFile !== "function" || !info.isFile()) throw missing();
    if (typeof info.isSymbolicLink === "function" && info.isSymbolicLink()) throw missing();
    if (typeof info.size === "number" && info.size > SECRET_CAP) throw missing();
    let real;
    try {
      real = await deps.fs.realpath(candidate);
    } catch {
      throw missing();
    }
    if (!within(deps.path, rootReal, real)) throw missing();
    const bytes = Buffer.alloc(SECRET_CAP + 1);
    const read = await handle.read(bytes, 0, SECRET_CAP + 1, 0);
    const count = typeof read?.bytesRead === "number" ? read.bytesRead : 0;
    if (count > SECRET_CAP) throw missing();
    const text = bytes.subarray(0, count).toString("utf8");
    const secret = text.replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
    if (secret.length === 0 || secret.trim() === "") throw missing();
    return secret;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw missing();
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * @param {import("./deps.js").SourcePath} path
 * @param {string} root
 * @param {string} target
 */
function within(path, root, target) {
  const rel = path.relative(root, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).includes("..");
}
