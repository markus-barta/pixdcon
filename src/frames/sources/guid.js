/**
 * Stable identity of one file in a folder or WebDAV collection.
 * The same relative path, size and mtime always hash to the same guid.
 */

import { createHash } from "node:crypto";

/**
 * @param {string} relativePosix path under the root, `/` separators, no leading slash
 * @param {number} size
 * @param {number} mtimeMs
 * @returns {string}
 */
export function fileGuid(relativePosix, size, mtimeMs) {
  return createHash("sha256")
    .update(relativePosix)
    .update("\0")
    .update(String(size))
    .update("\0")
    .update(String(mtimeMs))
    .digest("hex");
}
