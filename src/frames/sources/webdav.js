/**
 * WebDAV folder listing. PROPFIND Depth 1, then one PROPFIND per child
 * collection. There is no paging. Pixel size and EXIF come from a bounded
 * prefix GET (the properties do not carry them). ASSUMPTION, verify live:
 * a collection is an element with a `collection` child, or an href that
 * ends in `/`; files use `getcontentlength`, `getcontenttype`,
 * `getlastmodified` and `getetag`. Href values that leave the configured
 * collection, including `..` and any other origin, are ignored.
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
const XML_CAP = 8_000_000;
const PREFIX = 512 * 1024;
const RESPONSE_RE = /<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response>/gi;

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
 * @param {import("./deps.js").SourceDeps} deps
 * @param {URL} root collection URL, already https or loopback http
 * @param {{ username: string, credential: import("./credentials.js").CredentialRef | undefined }} auth
 * @param {AbortSignal | undefined} signal
 */
export async function listWebdav(deps, root, auth, signal) {
  const { headers, secrets } = await basicAuth(deps, auth);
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
      if (entry.collection) {
        if (!seen.has(entry.path)) {
          seen.add(entry.path);
          queue.push(entry.path);
        }
        continue;
      }
      const relative = relativeTo(root, entry.path);
      const ext = extensionOf(relative);
      if (relative == null || !acceptable(ext, entry.mime)) continue;
      if (files.has(relative)) continue;
      if (files.size >= FILE_CAP) throw problem(secrets, "the folder is too large", "http");
      files.set(relative, {
        href: new URL(entry.path, root.origin).toString(),
        relative,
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
    const file = files.get(relative);
    if (file == null) continue;
    const details = await prefixMeta(deps, file.href, policy, signal).catch((error) => {
      if (error instanceof SourceError && (error.code === "auth" || error.code === "redirect")) {
        throw error;
      }
      detailsFailed = true;
      return null;
    });
    const mime = details?.mime ?? file.headerMime ?? mimeFromExt(extensionOf(relative));
    if (mime == null || !mime.startsWith("image/")) continue;
    const mtimeTaken = isoMs(file.mtimeMs);
    /** @type {{ guid: string, taken: string | null, width: number, height: number, kind: "photo", mime: string, size?: number, etag?: string }} */
    const item = {
      guid: fileGuid(relative, file.size, file.mtimeMs),
      taken: details?.taken ?? mtimeTaken,
      width: details?.width ?? 0,
      height: details?.height ?? 0,
      kind: "photo",
      mime,
    };
    if (file.size > 0) item.size = file.size;
    if (file.etag != null) item.etag = file.etag;
    items.push(item);
    /** @type {WebdavFile} */
    const stored = { href: file.href, mime };
    if (file.size > 0) stored.size = file.size;
    openable.set(item.guid, stored);
  }
  if (detailsFailed) deps.log.warn("Ordner: some image details could not be read");
  return { items, openable };
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {URL} root
 * @param {{ username: string, credential: import("./credentials.js").CredentialRef | undefined }} auth
 * @param {WebdavFile} file
 * @param {{ signal?: AbortSignal, variant?: string }} options
 */
export async function openWebdav(deps, root, auth, file, options) {
  if (options.variant !== "full" && options.variant !== "large") {
    throw new SourceError(`${LABEL}: the photo size is not known`, { code: "link" });
  }
  const { headers, secrets } = await basicAuth(deps, auth);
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
 * @param {{ username: string, credential: import("./credentials.js").CredentialRef | undefined }} auth
 */
async function basicAuth(deps, auth) {
  if (
    typeof auth.username !== "string" ||
    auth.username === "" ||
    auth.username.includes(":") ||
    /[\r\n\0]/.test(auth.username)
  ) {
    throw new SourceError(`${LABEL}: authentication is required`, { code: "auth" });
  }
  const password = await readSecret(deps, auth.credential, LABEL);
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
  const blocks = [...xml.matchAll(RESPONSE_RE)];
  if (blocks.length === 0) return null;
  if (blocks.every((block) => textOf(block[1] ?? "", "href") == null)) return null;
  const base = collectionPath(root);
  /** @type {Array<{ path: string, relation: "self" | "inside" | "ignore", collection: boolean, size: number, mtimeMs: number, mime: string | null, etag: string | null }>} */
  const entries = [];
  for (const block of blocks) {
    const body = block[1] ?? "";
    const href = textOf(body, "href");
    if (href == null) continue;
    const located = locate(root, href);
    if (located == null) {
      entries.push({
        path: "",
        relation: "ignore",
        collection: false,
        size: 0,
        mtimeMs: 0,
        mime: null,
        etag: null,
      });
      continue;
    }
    const relation =
      located === base ? "self" : located.startsWith(`${base}/`) ? "inside" : "ignore";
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
    if (part === "..") return null;
    parts.push(part);
  }
  return `/${parts.join("/")}`;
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
  const match = new RegExp(
    `<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${name}>`,
    "i",
  ).exec(block);
  if (match?.[1] == null) return null;
  const text = decodeXml(match[1]).trim();
  return text === "" ? null : text;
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
 * @param {string} path
 */
function directoryUrl(root, path) {
  const url = new URL(path, root.origin);
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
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


