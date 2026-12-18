/**
 * WebDAV folder listing. PROPFIND Depth 1, then one PROPFIND per child
 * collection. There is no paging. Pixel size and EXIF come from a bounded
 * prefix GET the first time a guid is seen; a later listing reuses that
 * metadata when the path, size and mtime (the guid) are unchanged. A prefix
 * read that fails is tried on the next three listings, then once a day.
 * An aborted listing throws and does not store the probes it did not finish.
 * Hidden names are judged on the path relative to the collection, so a root
 * such as `/.photos/` still lists its children.
 * ASSUMPTION, verify live: a collection is an element with a `collection`
 * child, or an href that ends in `/`; files use `getcontentlength`,
 * `getcontenttype`, `getlastmodified` and `getetag`. Href values that leave
 * the configured collection, including `..` and a second decode of `%2e%2e`,
 * are ignored. Request paths are built from encoded segments, never by
 * handing a decoded path to the URL parser (`#`, `?` and `%` stay in the path).
 */

import { Readable } from "node:stream";
import { readSecret } from "./credentials.js";
import { fileGuid } from "./guid.js";
import { readBody, safeFetch } from "./http.js";
import { imageMeta } from "./image-meta.js";
import { SourceError } from "./errors.js";
import { safeText } from "./redact.js";

const LABEL = "Ordner";
const DIR_CAP = 2000;
const FILE_CAP = 20000;
const RESPONSE_CAP = 20001;
const XML_CAP = 8_000_000;
const PREFIX = 512 * 1024;
/** This failure plus the next three listings still probe. Then once a day. */
const PROBE_BURST = 3;
const PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getcontenttype/>
    <d:getlastmodified/>
    <d:getetag/>
  </d:prop>
</d:propfind>`;

const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp"]);

/**
 * @typedef {object} WebdavFile
 * @property {string} href path and query-free URL on the configured origin
 * @property {string} mime
 * @property {number} [size]
 */

/**
 * Metadata remembered from the last prefix read. Keyed by guid.
 * @typedef {object} CachedMeta
 * @property {string | null} taken
 * @property {number} width
 * @property {number} height
 * @property {string} mime
 * @property {number} [failures] consecutive failed probes; absent after a success
 * @property {number} [retryAt] earliest `clock.now()` for another probe
 */

/**
 * NAS index, snapshot and recycle names, plus dotfiles. `..Urlaub` is a
 * real folder name (it is not the parent segment) and is kept.
 * @param {string} name
 * @returns {boolean}
 */
export function isSkippedName(name) {
  if (name === "" || name === "." || name === "..") return true;
  if (name.startsWith("@") || name.startsWith("#")) return true;
  if (name.startsWith(".")) {
    if (/^\.\.[^./\\]/.test(name)) return false;
    return true;
  }
  return false;
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {URL} root collection URL, already https or loopback http
 * @param {{ username: string, credential: import("./credentials.js").CredentialRef | null | undefined }} auth
 * @param {AbortSignal | undefined} signal
 * @param {Map<string, CachedMeta>} [cache]
 */
export async function listWebdav(deps, root, auth, signal, cache = new Map()) {
  const { headers, secrets } = await basicAuth(deps, auth, root.origin);
  const policy = {
    label: LABEL,
    origin: root.origin,
    credentialHeaders: headers,
    secrets,
    allowLoopbackHttp: root.protocol === "http:",
  };
  /** @type {Map<string, { href: string, relative: string, size: number, mtimeMs: number, headerMime: string | null, etag: string | null }>} */
  const files = new Map();
  /** @type {string[]} */
  const queue = [collectionPath(root)];
  const seen = new Set(queue);
  let directories = 0;
  while (queue.length > 0) {
    if (signal?.aborted) throw problem(secrets, "the request failed", "http");
    const path = queue.shift();
    if (path == null) break;
    directories += 1;
    if (directories > DIR_CAP) throw problem(secrets, "the folder is too large", "http");
    const url = directoryUrl(root, path);
    const { response } = await safeFetch(
      deps,
      url.toString(),
      {
        method: "PROPFIND",
        headers: {
          Depth: "1",
          "Content-Type": "application/xml; charset=utf-8",
        },
        body: PROPFIND_BODY,
        signal,
      },
      policy,
    );
    if (response.status === 401 || response.status === 403) {
      await cancel(response);
      throw problem(secrets, "the server refused the credential", "auth");
    }
    if (response.status !== 207) {
      await cancel(response);
      throw problem(
        secrets,
        response.status === 200
          ? "the WebDAV answer format changed"
          : `the folder could not be read (HTTP ${String(response.status)})`,
        response.status === 200 ? "format" : "http",
      );
    }
    const xml = (await readBody(response, XML_CAP, policy)).toString("utf8");
    const entries = parseMultistatus(xml, root);
    if (entries == null) throw problem(secrets, "the WebDAV answer format changed", "format");
    for (const entry of entries) {
      if (entry.relation !== "inside") continue;
      const relativePath = relativeTo(root, entry.path);
      // The collection's own segments are not hidden names. `/.photos/`
      // still lists `vacation/a.jpg`; a child `.cache` does not.
      if (relativePath == null || skippedPath(relativePath)) continue;
      if (entry.collection) {
        if (!seen.has(entry.path)) {
          seen.add(entry.path);
          queue.push(entry.path);
        }
        continue;
      }
      const ext = extensionOf(relativePath);
      if (!acceptable(ext, entry.mime)) continue;
      if (files.has(relativePath)) continue;
      if (files.size >= FILE_CAP) throw problem(secrets, "the folder is too large", "http");
      const hrefUrl = new URL(root.origin);
      hrefUrl.pathname = requestPath(entry.path);
      files.set(relativePath, {
        href: hrefUrl.toString(),
        relative: relativePath,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        headerMime: entry.mime,
        etag: entry.etag,
      });
    }
  }

  /** @type {Map<string, WebdavFile>} */
  const openable = new Map();
  /** @type {Array<{ guid: string, taken: string | null, width: number, height: number, kind: "photo", mime: string, size?: number, etag?: string }>} */
  const items = [];
  let detailsFailed = false;
  const relatives = [...files.keys()].sort();
  for (const relative of relatives) {
    if (signal?.aborted) throw problem(secrets, "the request failed", "http");
    const file = files.get(relative);
    if (file == null) continue;
    const guid = fileGuid(relative, file.size, file.mtimeMs);
    const remembered = cache.get(guid);
    const probe = shouldProbe(remembered, deps.clock.now());
    /** @type {{ mime?: string, width?: number, height?: number, taken?: string | null } | null} */
    let details = !probe && remembered != null && (remembered.failures ?? 0) === 0 ? remembered : null;
    if (probe) {
      details = await prefixMeta(deps, file.href, policy, signal).catch((error) => {
        if (signal?.aborted) {
          throw error instanceof SourceError
            ? error
            : problem(secrets, "the request failed", "http");
        }
        if (error instanceof SourceError && (error.code === "auth" || error.code === "redirect")) {
          throw error;
        }
        detailsFailed = true;
        return null;
      });
    }
    const mime = chooseMime(details?.mime ?? null, file.headerMime, extensionOf(relative));
    if (mime == null || !mime.startsWith("image/")) continue;
    const mtimeTaken = isoMs(file.mtimeMs);
    /** @type {{ guid: string, taken: string | null, width: number, height: number, kind: "photo", mime: string, size?: number, etag?: string }} */
    const item = {
      guid,
      taken: details?.taken ?? mtimeTaken,
      width: details?.width ?? 0,
      height: details?.height ?? 0,
      kind: "photo",
      mime,
    };
    if (file.size > 0) item.size = file.size;
    if (file.etag != null) item.etag = file.etag;
    items.push(item);
    // A failed probe is remembered. The next three listings try again, then
    // once a day, so an unreadable file is not fetched on every sync.
    // An aborted probe is not a failure.
    if (probe && details != null) {
      cache.set(guid, { taken: item.taken, width: item.width, height: item.height, mime });
    } else if (probe) {
      if (signal?.aborted) throw problem(secrets, "the request failed", "http");
      const failures = (remembered?.failures ?? 0) + 1;
      const now = deps.clock.now();
      cache.set(guid, {
        taken: item.taken,
        width: item.width,
        height: item.height,
        mime,
        failures,
        retryAt: failures <= PROBE_BURST ? now : now + PROBE_INTERVAL_MS,
      });
    }
    /** @type {WebdavFile} */
    const stored = { href: file.href, mime };
    if (file.size > 0) stored.size = file.size;
    openable.set(item.guid, stored);
  }
  const live = new Set(items.map((item) => item.guid));
  for (const key of cache.keys()) {
    if (!live.has(key)) cache.delete(key);
  }
  if (detailsFailed) deps.log.warn("Ordner: some image details could not be read");
  return { items, openable };
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {URL} root
 * @param {{ username: string, credential: import("./credentials.js").CredentialRef | null | undefined }} auth
 * @param {WebdavFile} file
 * @param {{ signal?: AbortSignal, variant?: string }} options
 */
export async function openWebdav(deps, root, auth, file, options) {
  if (options.variant !== "full" && options.variant !== "large") {
    throw new SourceError(`${LABEL}: the photo size is not known`, { code: "link" });
  }
  const { headers, secrets } = await basicAuth(deps, auth, root.origin);
  const policy = {
    label: LABEL,
    origin: root.origin,
    credentialHeaders: headers,
    secrets,
    allowLoopbackHttp: root.protocol === "http:",
  };
  let target;
  try {
    target = new URL(file.href);
  } catch {
    throw problem(secrets, "the photo is not in the last listing", "link");
  }
  if (target.origin !== root.origin) {
    throw problem(secrets, "the path leaves the folder", "link");
  }
  const { response } = await safeFetch(deps, target.toString(), { signal: options.signal }, policy);
  if (response.status === 401 || response.status === 403) {
    await cancel(response);
    throw problem(secrets, "the server refused the credential", "auth");
  }
  if (response.status !== 200 || response.body == null) {
    await cancel(response);
    throw problem(secrets, "the photo could not be read", "http");
  }
  const mimeHeader = response.headers.get("content-type")?.split(";")[0]?.trim();
  const length = Number(response.headers.get("content-length") ?? "NaN");
  /** @type {{ stream: import("node:stream").Readable, mime: string, size?: number }} */
  const opened = {
    stream: Readable.fromWeb(response.body),
    mime: mimeHeader != null && mimeHeader.startsWith("image/") ? mimeHeader : file.mime,
  };
  if (Number.isFinite(length) && length >= 0) opened.size = length;
  else if (file.size != null) opened.size = file.size;
  return opened;
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {{ username: string, credential: import("./credentials.js").CredentialRef | null | undefined }} auth
 * @param {string} origin configured origin; the secret is not read for any other
 */
async function basicAuth(deps, auth, origin) {
  if (
    typeof auth.username !== "string" ||
    auth.username === "" ||
    auth.username.includes(":") ||
    /[\r\n\0]/.test(auth.username)
  ) {
    throw new SourceError(`${LABEL}: authentication is required`, { code: "auth" });
  }
  const password = await readSecret(deps, auth.credential, LABEL, origin);
  const token = Buffer.from(`${auth.username}:${password}`, "utf8").toString("base64");
  return {
    headers: { Authorization: `Basic ${token}` },
    secrets: [password, token],
  };
}

/**
 * @param {string} xml
 * @param {URL} root
 * @returns {Array<{ path: string, relation: "self" | "inside" | "ignore", collection: boolean, size: number, mtimeMs: number, mime: string | null, etag: string | null }> | null}
 */
export function parseMultistatus(xml, root) {
  const blocks = responseBlocks(xml);
  if (blocks == null || blocks.length === 0) return null;
  if (blocks.every((block) => textOf(block, "href") == null)) return null;
  const base = collectionPath(root);
  /** @type {Array<{ path: string, relation: "self" | "inside" | "ignore", collection: boolean, size: number, mtimeMs: number, mime: string | null, etag: string | null }>} */
  const entries = [];
  for (const body of blocks) {
    const href = textOf(body, "href");
    if (href == null) continue;
    const located = locate(root, href);
    if (located == null) {
      entries.push(emptyEntry());
      continue;
    }
    const inside = base === "/" ? located !== "/" : located.startsWith(`${base}/`);
    const relation = located === base ? "self" : inside ? "inside" : "ignore";
    const collection =
      /<(?:[\w.-]+:)?collection\b/i.test(body) || /\/\s*$/.test(decodeXml(href));
    const length = Number(textOf(body, "getcontentlength") ?? "NaN");
    const modified = Date.parse(textOf(body, "getlastmodified") ?? "");
    const mime = textOf(body, "getcontenttype");
    const etag = textOf(body, "getetag");
    entries.push({
      path: located,
      relation,
      collection: relation !== "ignore" && collection,
      size: Number.isFinite(length) && length >= 0 ? Math.trunc(length) : 0,
      mtimeMs: Number.isFinite(modified) ? Math.trunc(modified) : 0,
      mime: mime == null ? null : mime.split(";")[0].trim().toLowerCase(),
      etag: etag == null ? null : etag.replace(/^"|"$/g, "").slice(0, 200),
    });
  }
  return entries;
}

/** @returns {{ path: string, relation: "ignore", collection: false, size: 0, mtimeMs: 0, mime: null, etag: null }} */
function emptyEntry() {
  return { path: "", relation: "ignore", collection: false, size: 0, mtimeMs: 0, mime: null, etag: null };
}

/**
 * Linear scan. An unclosed `<response>` refuses the whole body (null),
 * so a cut listing is not reported as complete. More than RESPONSE_CAP
 * responses is refused the same way.
 *
 * @param {string} xml
 * @returns {string[] | null}
 */
function responseBlocks(xml) {
  /** @type {string[]} */
  const blocks = [];
  let from = 0;
  while (from < xml.length) {
    const open = findOpen(xml, "response", from);
    if (open == null) break;
    if (blocks.length >= RESPONSE_CAP) return null;
    if (open.selfClosing) {
      from = open.end;
      continue;
    }
    const close = findClose(xml, "response", open.end);
    if (close == null) return null;
    blocks.push(xml.slice(open.end, close.start));
    from = close.end;
  }
  return blocks;
}

/**
 * @param {URL} root
 * @returns {string}
 */
function collectionPath(root) {
  const path = normalizePath(root.pathname);
  if (path == null || path === "/") return path ?? "/";
  return path;
}

/**
 * Decoded path, or null when it would leave the collection. A segment that
 * is still percent-encoded `..` (`%2e%2e` from `%252e%252e`) is rejected so
 * the URL parser cannot treat it as a parent step later.
 *
 * @param {string} pathname
 * @returns {string | null}
 */
function normalizePath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  /** @type {string[]} */
  const parts = [];
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." || decodesToDotDot(part)) return null;
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/**
 * @param {string} part
 * @returns {boolean}
 */
function decodesToDotDot(part) {
  if (!/%[0-9A-Fa-f]{2}/.test(part)) return false;
  try {
    const again = decodeURIComponent(part);
    if (again === ".." || again === ".") return true;
    return again.split("/").includes("..");
  } catch {
    return true;
  }
}

/**
 * @param {string} decoded absolute decoded path (`/` or `/a/b`)
 * @returns {string}
 */
function requestPath(decoded) {
  if (decoded === "/") return "/";
  const parts = decoded.split("/").filter((part) => part !== "");
  return `/${parts.map((part) => encodeURIComponent(part)).join("/")}`;
}

/** @param {string} decoded */
function skippedPath(decoded) {
  return decoded.split("/").some((part) => part !== "" && isSkippedName(part));
}

/**
 * @param {URL} root
 * @param {string} href
 * @returns {string | null}
 */
function locate(root, href) {
  let url;
  try {
    url = new URL(decodeXml(href.trim()), root);
  } catch {
    return null;
  }
  if (url.origin !== root.origin || url.username !== "" || url.password !== "") return null;
  return normalizePath(url.pathname);
}

/**
 * @param {URL} root
 * @param {string} path
 * @returns {string | null}
 */
function relativeTo(root, path) {
  const base = collectionPath(root);
  if (base !== "/" && path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  if (base === "/" && path.startsWith("/")) return path.slice(1);
  return null;
}

/** @param {string | null} relative */
function extensionOf(relative) {
  if (relative == null) return "";
  const dot = relative.lastIndexOf(".");
  const slash = relative.lastIndexOf("/");
  if (dot <= slash) return "";
  return relative.slice(dot).toLowerCase();
}

/**
 * @param {string} ext
 * @param {string | null} mime
 */
function acceptable(ext, mime) {
  if (!IMAGE_EXT.has(ext)) return false;
  if (mime == null || mime === "" || mime === "application/octet-stream") return true;
  return mime.startsWith("image/");
}

/**
 * Bytes win. An `application/octet-stream` header does not beat the extension,
 * or a JPEG is dropped from a listing that is still complete.
 *
 * @param {string | null} fromBytes
 * @param {string | null} headerMime
 * @param {string} ext
 * @returns {string | null}
 */
function chooseMime(fromBytes, headerMime, ext) {
  if (fromBytes != null && fromBytes.startsWith("image/")) return fromBytes;
  const fromExt = mimeFromExt(ext);
  if (headerMime == null || headerMime === "" || headerMime === "application/octet-stream") return fromExt;
  if (headerMime.startsWith("image/")) return headerMime;
  return fromExt;
}

/** @param {string} ext */
function mimeFromExt(ext) {
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".heic" || ext === ".heif") return "image/heic";
  return null;
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} href
 * @param {import("./http.js").FetchPolicy} policy
 * @param {AbortSignal | undefined} signal
 */
async function prefixMeta(deps, href, policy, signal) {
  const { response } = await safeFetch(
    deps,
    href,
    { headers: { Range: `bytes=0-${String(PREFIX - 1)}` }, signal },
    policy,
  );
  if (response.status === 401 || response.status === 403) {
    await cancel(response);
    throw problem(policy.secrets, "the server refused the credential", "auth");
  }
  if (response.status !== 200 && response.status !== 206) {
    await cancel(response);
    return null;
  }
  const bytes = await readBody(response, PREFIX, policy);
  return imageMeta(bytes);
}

/**
 * @param {readonly string[]} secrets
 * @param {string} message
 * @param {SourceError["code"]} code
 */
function problem(secrets, message, code) {
  return new SourceError(safeText(LABEL, `${LABEL}: ${message}`, secrets), { code });
}

/**
 * A success stays. A failure is probed again on the next three listings,
 * then not until `retryAt`.
 *
 * @param {CachedMeta | undefined} entry
 * @param {number} now
 */
function shouldProbe(entry, now) {
  if (entry == null) return true;
  if ((entry.failures ?? 0) === 0) return false;
  return now >= (entry.retryAt ?? 0);
}

/** @param {number} ms */
function isoMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/**
 * @param {string} block
 * @param {string} name
 * @returns {string | null}
 */
function textOf(block, name) {
  const open = findOpen(block, name, 0);
  if (open == null || open.selfClosing) return null;
  const close = findClose(block, name, open.end);
  if (close == null) return null;
  const text = decodeXml(block.slice(open.end, close.start)).trim();
  return text === "" ? null : text;
}

/**
 * @param {string} xml
 * @param {string} name
 * @param {number} from
 * @returns {{ end: number, selfClosing: boolean } | null}
 */
function findOpen(xml, name, from) {
  const needle = name.toLowerCase();
  let i = from;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0 || lt + 1 >= xml.length) return null;
    const mark = xml[lt + 1];
    if (mark === "/" || mark === "!" || mark === "?") {
      i = lt + 2;
      continue;
    }
    let j = lt + 1;
    while (j < xml.length && /[A-Za-z0-9_.:-]/.test(xml[j] ?? "")) j += 1;
    if (j === lt + 1) {
      i = lt + 1;
      continue;
    }
    let tag = xml.slice(lt + 1, j).toLowerCase();
    const colon = tag.lastIndexOf(":");
    if (colon >= 0) tag = tag.slice(colon + 1);
    const boundary = xml[j] ?? "";
    if (tag === needle && (boundary === ">" || boundary === "/" || /\s/.test(boundary))) {
      const gt = xml.indexOf(">", j);
      if (gt < 0) return null;
      return { end: gt + 1, selfClosing: xml[gt - 1] === "/" };
    }
    i = j;
  }
  return null;
}

/**
 * @param {string} xml
 * @param {string} name
 * @param {number} from
 * @returns {{ start: number, end: number } | null}
 */
function findClose(xml, name, from) {
  const needle = name.toLowerCase();
  let i = from;
  while (i < xml.length) {
    const lt = xml.indexOf("</", i);
    if (lt < 0) return null;
    let j = lt + 2;
    while (j < xml.length && /[A-Za-z0-9_.:-]/.test(xml[j] ?? "")) j += 1;
    let tag = xml.slice(lt + 2, j).toLowerCase();
    const colon = tag.lastIndexOf(":");
    if (colon >= 0) tag = tag.slice(colon + 1);
    if (tag === needle && ((xml[j] ?? "") === ">" || /\s/.test(xml[j] ?? ""))) {
      const gt = xml.indexOf(">", j);
      if (gt < 0) return null;
      return { start: lt, end: gt + 1 };
    }
    i = j;
  }
  return null;
}

/** @param {string} value */
function decodeXml(value) {
  return value
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

/**
 * @param {URL} root
 * @param {string} path decoded collection path
 */
function directoryUrl(root, path) {
  const url = new URL(root.origin);
  const encoded = requestPath(path);
  url.pathname = encoded === "/" ? "/" : `${encoded}/`;
  return url;
}

/** @param {Response} response */
async function cancel(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The body is not shown.
  }
}
