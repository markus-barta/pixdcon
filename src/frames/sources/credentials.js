/**
 * A password or API key is read at request time from one configured place:
 * an env var name, or an absolute file path. It is not stored on the source
 * object, not returned, and not placed in an error.
 */

import { readNamedEnv } from "./deps.js";
import { SourceError } from "./errors.js";

/**
 * @typedef {object} CredentialRef
 * @property {string} [env] name of one environment variable
 * @property {string} [file] absolute path; the file's text is the secret
 */

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {CredentialRef | undefined} ref
 * @param {string} label source label used in the safe error
 * @returns {Promise<string>}
 */
export async function readSecret(deps, ref, label) {
  const missing = () =>
    new SourceError(`${label}: authentication is required`, { code: "auth" });
  if (ref == null || (ref.env == null && ref.file == null)) throw missing();
  if (ref.env != null && ref.file != null) throw missing();
  if (ref.env != null) {
    const value = readNamedEnv(deps, ref.env);
    if (typeof value !== "string" || value.length === 0) throw missing();
    return value;
  }
  const file = ref.file;
  if (typeof file !== "string" || !deps.path.isAbsolute(file) || file.includes("\0"))
    throw missing();
  let bytes;
  try {
    bytes = await deps.fs.readFile(file);
  } catch {
    throw missing();
  }
  const text = Buffer.isBuffer(bytes)
    ? bytes.toString("utf8")
    : typeof bytes === "string"
      ? bytes
      : "";
  const secret = text.replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
  if (secret.length === 0 || secret.trim() === "") throw missing();
  return secret;
}

/**
 * Whether a reference is present. File existence is not checked here
 * (`describe` is synchronous). An env var is present only when it is non-empty.
 * The value is not returned.
 *
 * @param {import("./deps.js").SourceDeps} deps
 * @param {CredentialRef | undefined} ref
 * @returns {boolean}
 */
export function credentialPresent(deps, ref) {
  if (ref == null) return false;
  if (ref.env != null && ref.file != null) return false;
  if (typeof ref.env === "string") {
    const value = readNamedEnv(deps, ref.env);
    return typeof value === "string" && value.length > 0;
  }
  return typeof ref.file === "string" && deps.path.isAbsolute(ref.file);
}
