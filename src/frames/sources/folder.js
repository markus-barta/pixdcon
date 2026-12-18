/**
 * Ordner: a directory on the host, or a WebDAV collection over HTTPS.
 * FTP, SFTP and SMB are not spoken here — mount them on the host (nixcfg)
 * and pass the local path. The WebDAV password is a credential reference
 * (`{ name }`, bound to the origin), never part of the link, the description,
 * a log line or an error. The page cannot choose the env var, the file, or
 * which local directory is walked: `localRoots` is host config, and a link
 * of `/` or `file:///` is refused unless that path is inside the list.
 *
 * A local guid is the hash of the relative path, size and mtime. `taken`
 * is the EXIF date when sharp can read one, otherwise the mtime. Symlinks
 * are followed only when their real path stays inside the real root, and
 * open() refuses a path that has since left that root (`O_NOFOLLOW`).
 */

import { constants } from "node:fs";
import { credentialPresent, credentialRef } from "./credentials.js";
import { requireDeps } from "./deps.js";
import { SourceError } from "./errors.js";
import { fileGuid } from "./guid.js";
import { imageMeta } from "./image-meta.js";
import { asUrl, isLoopbackHost, matchesFolder } from "./links.js";
import { safeText } from "./redact.js";
import { isSkippedName, listWebdav, openWebdav } from "./webdav.js";

const LABEL = "Ordner";
const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp"]);
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
const MAX_BYTES = 64 * 1024 * 1024;
const PREFIX = 512 * 1024;
const DEPTH_CAP = 40;
const DIR_CAP = 2000;
const FILE_CAP = 20000;

/**
 * @typedef {object} FolderConfig
 * @property {string} [link]
 * @property {string} [root]
 * @property {string} [username]
 * @property {unknown} [credential] `{ name }` only; `env` and `file` are rejected
 */

/**
 * @typedef {object} LocalHit
 * @property {string} real
 * @property {string} mime
 * @property {number} size
 */

/** @type {{ id: string, label: string, matches: (link: unknown) => boolean, create: (config: FolderConfig, deps: import("./deps.js").SourceDeps) => FolderSource }} */
const folder = {
  id: "folder",
  label: LABEL,
  matches: matchesFolder,
  create(config, deps) {
    return new FolderSource(config, requireDeps(deps));
  },
};

export default folder;

class FolderSource {
  /**
   * @param {FolderConfig} config
   * @param {import("./deps.js").SourceDeps} deps
   */
  constructor(config, deps) {
    this.#deps = deps;
    const target = resolveTarget(config, deps.path);
    this.#localRoot = target.localRoot;
    this.#webdav = target.webdav;
    this.#username = target.username;
    this.#credential = target.webdav == null ? null : credentialRef(target.credential);
    this.#credentialRejected =
      target.webdav != null && target.credential != null && this.#credential == null;
    this.#origin = target.webdav?.origin ?? "";
    this.#display = target.display;
    this.#localDenied = target.localRoot != null && !rootPermitted(deps, target.localRoot);
    /** @type {Map<string, LocalHit>} */
    this.#local = new Map();
    /** @type {Map<string, import("./webdav.js").WebdavFile>} */
    this.#remote = new Map();
    /** @type {Map<string, import("./webdav.js").CachedMeta>} */
    this.#meta = new Map();
    /** @type {string | null} */
    this.#rootReal = null;
    const authed =
      target.webdav == null ||
      (!this.#credentialRejected &&
        usableUser(target.username) &&
        credentialPresent(deps, this.#credential, this.#origin));
    this.#status = this.#localDenied ? "error" : authed ? "ready" : "auth-missing";
  }

  #deps;
  #localRoot;
  #webdav;
  #username;
  /** @type {import("./credentials.js").CredentialRef | null} */
  #credential;
  #credentialRejected;
  #origin;
  #localDenied;
  #display;
  #local;
  #remote;
  #meta;
  /** @type {string | null} */
  #rootReal;
  #status;

  describe() {
    return {
      id: folder.id,
      label: LABEL,
      link: this.#display,
      status: this.#status,
      ...(this.#credential == null
        ? {}
        : {
            credential: {
              name: this.#credential.name,
              present: credentialPresent(this.#deps, this.#credential, this.#origin),
            },
          }),
    };
  }

  /** @param {{ signal?: AbortSignal }} [options] */
  async list(options = {}) {
    try {
      if (this.#webdav) {
        const listed = await listWebdav(
          this.#deps,
          this.#webdav,
          { username: this.#username ?? "", credential: this.#credential },
          options.signal,
          this.#meta,
        );
        this.#remote = listed.openable;
        this.#status = "ready";
        this.#deps.log.info(`folder: listed ${String(listed.items.length)} items`);
        return { items: listed.items, complete: true };
      }
      if (this.#localDenied) {
        throw new SourceError(`${LABEL}: the folder is not allowed`, { code: "link" });
      }
      const listed = await listLocal(this.#deps, this.#localRoot ?? "", options.signal, this.#meta);
      this.#local = listed.hits;
      this.#rootReal = listed.rootReal;
      this.#status = "ready";
      this.#deps.log.info(`folder: listed ${String(listed.items.length)} items`);
      return { items: listed.items, complete: true };
    } catch (error) {
      const wrapped =
        error instanceof SourceError
          ? error
          : new SourceError(`${LABEL}: the folder could not be read`, { code: "http" });
      this.#status = wrapped.code === "auth" ? "auth-missing" : "error";
      const message = safeText(LABEL, wrapped.message, []);
      this.#deps.log.error(message);
      throw new SourceError(message, { code: wrapped.code });
    }
  }

  /**
   * @param {{ guid?: string }} item
   * @param {{ signal?: AbortSignal, variant?: string }} options
   */
  async open(item, options) {
    const guid = typeof item?.guid === "string" ? item.guid : "";
    try {
      if (this.#webdav) {
        const file = this.#remote.get(guid);
        if (file == null) {
          throw new SourceError(`${LABEL}: the photo is not in the last listing`, {
            code: "link",
          });
        }
        return await openWebdav(
          this.#deps,
          this.#webdav,
          { username: this.#username ?? "", credential: this.#credential },
          file,
          options,
        );
      }
      const hit = this.#local.get(guid);
      const rootReal = this.#rootReal;
      if (hit == null || rootReal == null) {
        throw new SourceError(`${LABEL}: the photo is not in the last listing`, {
          code: "link",
        });
      }
      return await openLocal(this.#deps, rootReal, hit, options);
    } catch (error) {
      const wrapped =
        error instanceof SourceError
          ? error
          : new SourceError(`${LABEL}: the photo could not be read`, { code: "http" });
      if (wrapped.code === "auth") this.#status = "auth-missing";
      const message = safeText(LABEL, wrapped.message, []);
      this.#deps.log.error(message);
      throw new SourceError(message, { code: wrapped.code });
    }
  }
}

/**
 * @param {FolderConfig} config
 * @param {import("./deps.js").SourcePath} pathApi
 */
function resolveTarget(config, pathApi) {
  if (typeof config?.root === "string" && config.root.trim() !== "") {
    const root = absoluteRoot(config.root.trim(), pathApi);
    return {
      localRoot: root,
      webdav: null,
      username: undefined,
      credential: undefined,
      display: root,
    };
  }
  const link = typeof config?.link === "string" ? config.link.trim() : "";
  if (link.startsWith("/") && !link.startsWith("//")) {
    const root = absoluteRoot(link, pathApi);
    return {
      localRoot: root,
      webdav: null,
      username: undefined,
      credential: undefined,
      display: root,
    };
  }
  const url = asUrl(link);
  if (url == null) {
    throw new SourceError(`${LABEL}: the folder path is not usable`, { code: "link" });
  }
  if (url.username !== "" || url.password !== "") {
    throw new SourceError(`${LABEL}: the link must not contain a password`, { code: "link" });
  }
  if (url.protocol === "file:") {
    if (url.hostname !== "" && url.hostname.toLowerCase() !== "localhost") {
      throw new SourceError(`${LABEL}: the folder path is not usable`, { code: "link" });
    }
    let pathname = url.pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new SourceError(`${LABEL}: the folder path is not usable`, { code: "link" });
    }
    const root = absoluteRoot(pathname, pathApi);
    return {
      localRoot: root,
      webdav: null,
      username: undefined,
      credential: undefined,
      display: root,
    };
  }
  const mounted =
    url.protocol === "ftp:" ||
    url.protocol === "ftps:" ||
    url.protocol === "sftp:" ||
    url.protocol === "smb:" ||
    url.protocol === "nfs:";
  if (mounted) {
    throw new SourceError(
      `${LABEL}: mount FTP, SFTP or SMB on the host and use the local folder path`,
      { code: "link" },
    );
  }
  const webdav = webdavUrl(url);
  webdav.search = "";
  webdav.hash = "";
  const display = new URL(webdav.toString());
  display.username = "";
  display.password = "";
  return {
    localRoot: null,
    webdav,
    username: config.username,
    credential: config.credential,
    display: display.toString(),
  };
}

/**
 * Lexical absolute path. `..` is resolved before the allowlist compare, so
 * `/mnt/photos/../../etc` does not pass a string prefix check and the
 * missing-versus-present difference is never observed.
 *
 * @param {string} root
 * @param {import("./deps.js").SourcePath} pathApi
 */
function absoluteRoot(root, pathApi) {
  if (!root.startsWith("/") || root.includes("\0")) {
    throw new SourceError(`${LABEL}: the folder path must be absolute`, { code: "link" });
  }
  const resolved = pathApi.resolve(root);
  if (!resolved.startsWith("/") || resolved.includes("\0")) {
    throw new SourceError(`${LABEL}: the folder path must be absolute`, { code: "link" });
  }
  return resolved;
}

/**
 * `webdavs` and `davs` become https. Plain `webdav` and `dav` become http,
 * and only on loopback. Assigning `url.protocol` cannot move a non-special
 * scheme onto https, so the URL is rebuilt from the rest of `href`.
 *
 * @param {URL} url
 */
function webdavUrl(url) {
  const secure = url.protocol === "https:" || url.protocol === "webdavs:" || url.protocol === "davs:";
  const plain = url.protocol === "http:" || url.protocol === "webdav:" || url.protocol === "dav:";
  if (!secure && !(plain && isLoopbackHost(url.hostname))) {
    throw new SourceError(`${LABEL}: WebDAV requires HTTPS`, { code: "link" });
  }
  const scheme = secure ? "https:" : "http:";
  let copy;
  try {
    copy = new URL(scheme + url.href.slice(url.protocol.length));
  } catch {
    // An opaque host such as `a%00b` parses for webdavs and throws when rebuilt as https.
    throw new SourceError(`${LABEL}: the folder path is not usable`, { code: "link" });
  }
  if (copy.protocol !== scheme || (scheme === "http:" && !isLoopbackHost(copy.hostname))) {
    throw new SourceError(`${LABEL}: WebDAV requires HTTPS`, { code: "link" });
  }
  return copy;
}

/** @param {string | undefined} username */
function usableUser(username) {
  return (
    typeof username === "string" &&
    username !== "" &&
    !username.includes(":") &&
    !/[\r\n\0]/.test(username)
  );
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} root
 * @param {AbortSignal | undefined} signal
 * @param {Map<string, import("./webdav.js").CachedMeta>} cache
 */
async function listLocal(deps, root, signal, cache) {
  let rootReal;
  try {
    rootReal = await deps.fs.realpath(root);
    const stat = await deps.fs.stat(rootReal);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError(`${LABEL}: the folder could not be read`, { code: "link" });
  }
  if (!(await realRootAllowed(deps, rootReal))) {
    throw new SourceError(`${LABEL}: the folder is not allowed`, { code: "link" });
  }
  /** @type {Map<string, LocalHit>} */
  const hits = new Map();
  /** @type {Array<{ guid: string, taken: string | null, width: number, height: number, kind: "photo", mime: string, size: number, etag?: string }>} */
  const items = [];
  const seen = new Set([rootReal]);
  let skipped = false;
  const budget = { directories: 0, files: 0 };
  await walk(deps, rootReal, rootReal, "", 0, seen, hits, items, signal, cache, budget, () => {
    skipped = true;
  });
  const live = new Set(items.map((item) => item.guid));
  for (const key of cache.keys()) {
    if (!live.has(key)) cache.delete(key);
  }
  if (skipped) deps.log.warn("Ordner: skipped an unreadable image or a link that leaves the folder");
  items.sort((a, b) => a.guid.localeCompare(b.guid));
  return { items, hits, rootReal };
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} rootReal
 * @param {string} dirReal
 * @param {string} logical
 * @param {number} depth
 * @param {Set<string>} seen
 * @param {Map<string, LocalHit>} hits
 * @param {Array<{ guid: string, taken: string | null, width: number, height: number, kind: "photo", mime: string, size: number, etag?: string }>} items
 * @param {AbortSignal | undefined} signal
 * @param {Map<string, import("./webdav.js").CachedMeta>} cache
 * @param {{ directories: number, files: number }} budget
 * @param {() => void} skip
 */
async function walk(deps, rootReal, dirReal, logical, depth, seen, hits, items, signal, cache, budget, skip) {
  if (signal?.aborted) throw new SourceError(`${LABEL}: the request failed`, { code: "http" });
  if (depth > DEPTH_CAP) throw new SourceError(`${LABEL}: the folder is nested too deeply`, { code: "http" });
  budget.directories += 1;
  if (budget.directories > DIR_CAP) {
    throw new SourceError(`${LABEL}: the folder is too large`, { code: "http" });
  }
  let entries;
  try {
    entries = await deps.fs.readdir(dirReal);
  } catch {
    throw new SourceError(`${LABEL}: the folder could not be read`, { code: "link" });
  }
  const ordered = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of ordered) {
    const name = entry.name;
    if (name.includes("/") || name.includes("\\") || name.includes("\0") || isSkippedName(name)) {
      continue;
    }
    const logicalChild = logical === "" ? name : `${logical}/${name}`;
    const joined = deps.path.resolve(dirReal, name);
    if (!inside(deps.path, rootReal, joined) && !entry.isSymbolicLink()) {
      skip();
      continue;
    }
    let real;
    try {
      real = await deps.fs.realpath(joined);
    } catch {
      skip();
      continue;
    }
    if (!inside(deps.path, rootReal, real)) {
      skip();
      continue;
    }
    if (seen.has(real)) continue;
    let stat;
    try {
      stat = await deps.fs.stat(real);
    } catch {
      skip();
      continue;
    }
    if (stat.isDirectory()) {
      seen.add(real);
      await walk(
        deps,
        rootReal,
        real,
        logicalChild,
        depth + 1,
        seen,
        hits,
        items,
        signal,
        cache,
        budget,
        skip,
      );
      continue;
    }
    if (!stat.isFile()) continue;
    const ext = deps.path.extname(name).toLowerCase();
    if (!IMAGE_EXT.has(ext)) continue;
    budget.files += 1;
    if (budget.files > FILE_CAP) {
      throw new SourceError(`${LABEL}: the folder is too large`, { code: "http" });
    }
    seen.add(real);
    const added = await addLocal(deps, real, logicalChild, stat, signal, cache);
    if (added == null) {
      skip();
      continue;
    }
    hits.set(added.item.guid, added.hit);
    items.push(added.item);
  }
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} real
 * @param {string} logical
 * @param {import("node:fs").Stats} stat
 * @param {AbortSignal | undefined} signal
 * @param {Map<string, import("./webdav.js").CachedMeta>} cache
 */
async function addLocal(deps, real, logical, stat, signal, cache) {
  if (stat.size > MAX_BYTES || stat.size < 1) return null;
  const mtimeMs = Number.isFinite(stat.mtimeMs) ? Math.trunc(stat.mtimeMs) : 0;
  const guid = fileGuid(logical, stat.size, mtimeMs);
  const remembered = cache.get(guid);
  if (remembered != null) {
    return {
      item: {
        guid,
        taken: remembered.taken,
        width: remembered.width,
        height: remembered.height,
        kind: /** @type {"photo"} */ ("photo"),
        mime: remembered.mime,
        size: stat.size,
      },
      hit: { real, mime: remembered.mime, size: stat.size },
    };
  }
  let handle;
  try {
    handle = await deps.fs.open(real, READ_FLAGS);
  } catch {
    return null;
  }
  try {
    if (signal?.aborted) return null;
    const prefix = await readSome(handle, Math.min(stat.size, PREFIX));
    let meta = await imageMeta(prefix);
    if (meta == null && stat.size > prefix.length) {
      const full = await readSome(handle, stat.size);
      meta = await imageMeta(full);
    }
    if (meta == null) return null;
    const item = {
      guid,
      taken: meta.taken ?? isoMs(mtimeMs),
      width: meta.width,
      height: meta.height,
      kind: /** @type {"photo"} */ ("photo"),
      mime: meta.mime,
      size: stat.size,
    };
    cache.set(guid, { taken: item.taken, width: item.width, height: item.height, mime: item.mime });
    return { item, hit: { real, mime: meta.mime, size: stat.size } };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * @param {import("node:fs/promises").FileHandle} handle
 * @param {number} length
 */
async function readSome(handle, length) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} rootReal
 * @param {LocalHit} hit
 * @param {{ signal?: AbortSignal, variant?: string }} options
 */
async function openLocal(deps, rootReal, hit, options) {
  if (options.variant !== "full" && options.variant !== "large") {
    throw new SourceError(`${LABEL}: the photo size is not known`, { code: "link" });
  }
  let real;
  try {
    real = await deps.fs.realpath(hit.real);
  } catch {
    throw new SourceError(`${LABEL}: the photo could not be read`, { code: "link" });
  }
  if (!inside(deps.path, rootReal, real)) {
    throw new SourceError(`${LABEL}: the path leaves the folder`, { code: "link" });
  }
  let handle;
  try {
    handle = await deps.fs.open(real, READ_FLAGS);
  } catch {
    throw new SourceError(`${LABEL}: the photo could not be read`, { code: "link" });
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a file");
    if (options.signal?.aborted) throw new Error("aborted");
    const stream = handle.createReadStream();
    const signal = options.signal;
    if (signal && !signal.aborted) {
      const abort = () => stream.destroy();
      signal.addEventListener("abort", abort, { once: true });
      stream.once("close", () => signal.removeEventListener("abort", abort));
    }
    return { stream, mime: hit.mime, size: stat.size };
  } catch (error) {
    await handle.close().catch(() => {});
    if (error instanceof SourceError) throw error;
    throw new SourceError(`${LABEL}: the photo could not be read`, { code: "link" });
  }
}

/**
 * @param {import("./deps.js").SourcePath} path
 * @param {string} root
 * @param {string} target
 */
function inside(path, root, target) {
  const rel = path.relative(root, target);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).includes("..");
}

/**
 * Lexical check used before any read. `/` and `file:///` fail closed when
 * the host did not allow them. A sibling such as `/mnt/photos-evil` is not
 * inside `/mnt/photos`.
 *
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} root
 */
function rootPermitted(deps, root) {
  const allowed = allowlist(deps);
  if (allowed == null) return false;
  return allowed.some((entry) => nested(entry, root));
}

/**
 * The real path must stay inside a real allowlist entry. A symlink at the
 * requested root that points at `/` does not, unless the host allowlisted
 * that same path.
 *
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} rootReal
 */
async function realRootAllowed(deps, rootReal) {
  const allowed = allowlist(deps);
  if (allowed == null) return false;
  for (const entry of allowed) {
    try {
      const real = await deps.fs.realpath(entry);
      if (inside(deps.path, real, rootReal)) return true;
    } catch {
      // An allowlist entry that cannot be resolved does not grant access.
    }
  }
  return false;
}

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @returns {string[] | null}
 */
function allowlist(deps) {
  const roots = deps.localRoots;
  if (!Array.isArray(roots) || roots.length === 0) return null;
  /** @type {string[]} */
  const clean = [];
  for (const entry of roots) {
    if (typeof entry !== "string" || !entry.startsWith("/") || entry.includes("\0")) return null;
    clean.push(entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry);
  }
  return clean;
}

/**
 * @param {string} root allowlist entry, absolute, no trailing slash except `/`
 * @param {string} target requested root
 */
function nested(root, target) {
  const wanted = target.length > 1 && target.endsWith("/") ? target.slice(0, -1) : target;
  if (wanted === root) return true;
  return root !== "/" ? wanted.startsWith(`${root}/`) : wanted.startsWith("/");
}

/** @param {number} ms */
function isoMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
