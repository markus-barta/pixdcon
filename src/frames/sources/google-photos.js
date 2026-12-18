/**
 * Google Fotos public shared album.
 *
 * ASSUMPTION, verify live (the page is undocumented). The first response is
 * HTML. One `AF_initDataCallback({ ... data: <json>, sideChannel:` block
 * holds the album node. Two shapes are accepted (ASSUMPTION, verify live):
 *   [albumId, title, null, items, nextToken | null]
 *   [albumId, items, nextToken | null]
 * The second shape must contain at least one item. An empty
 * `[text, [], null]` is not a last page. Later pages must use the album
 * id from page 1.
 *   item = [guid, [lh3Url, width, height], takenUnix | null, _, _, _, [mime]]
 *   or the same guid and lh3 triple with a mime string anywhere in the item.
 * `takenUnix` is microseconds when >= 1e14, milliseconds when >= 1e11,
 * otherwise seconds. A further page is POST
 * `/_/PhotosUi/data/batchexecute?rpcids=snAcKc` (no `rt=c`) with `f.req`
 * `[albumId, nextToken, null, key]`. The answer is prefixed with `)]}'`
 * and is either one JSON document or length-prefixed chunks. It contains
 * the next album node as a JSON string. The `at` value, when present, is
 * the `"SNlM0e"` string in the first page.
 * Full bytes are the lh3 URL before the first `=`, plus `=d`. Large is
 * the same base plus `=w2048-h2048`. Those URLs carry no share key.
 * Nothing here is logged with the key still in it.
 */

import { requireDeps } from "./deps.js";
import { SourceError } from "./errors.js";
import { readBody, safeFetch } from "./http.js";
import { matchesGoogle, redactShareLink } from "./links.js";
import { safeText } from "./redact.js";

const LABEL = "Google Fotos";
const PAGE_CAP = 50;
const HTML_CAP = 8_000_000;
const LARGE = "w2048-h2048";
const CALLBACK = "AF_initDataCallback(";
const MEDIA_HOST = "lh3.googleusercontent.com";
const PUBLIC_HOSTS = new Set(["photos.google.com", "photos.app.goo.gl"]);

/**
 * @typedef {object} GoogleItem
 * @property {string} guid
 * @property {string | null} taken
 * @property {number} width
 * @property {number} height
 * @property {"photo" | "video"} kind
 * @property {string} mime
 */

/**
 * @typedef {object} ParsedAlbum
 * @property {string} id
 * @property {GoogleItem[]} items
 * @property {string | null} next
 */

/** @type {{ id: string, label: string, matches: (link: unknown) => boolean, create: (config: { link?: string }, deps: import("./deps.js").SourceDeps) => GoogleSource }} */
const googlePhotos = {
  id: "google-photos",
  label: LABEL,
  matches: matchesGoogle,
  create(config, deps) {
    return new GoogleSource(config, requireDeps(deps));
  },
};

export default googlePhotos;

class GoogleSource {
  /**
   * @param {{ link?: string }} config
   * @param {import("./deps.js").SourceDeps} deps
   */
  constructor(config, deps) {
    const link = typeof config?.link === "string" ? config.link.trim() : "";
    if (!matchesGoogle(link)) {
      throw new SourceError(`${LABEL}: the link is not a public shared album`, {
        code: "link",
      });
    }
    const url = new URL(link);
    if (url.username !== "" || url.password !== "") {
      throw new SourceError(`${LABEL}: the link must not contain a password`, {
        code: "link",
      });
    }
    this.#deps = deps;
    this.#link = link;
    this.#display = redactShareLink(link, "google");
    /** @type {Map<string, string>} */
    this.#bases = new Map();
    this.#status = "ready";
  }

  #deps;
  #link;
  #display;
  #bases;
  #status;

  describe() {
    return {
      id: googlePhotos.id,
      label: LABEL,
      link: this.#display,
      status: this.#status,
    };
  }

  /**
   * @param {{ signal?: AbortSignal }} [options]
   */
  async list(options = {}) {
    /** @type {string[]} */
    const secrets = [];
    try {
      const first = await this.#firstPage(options.signal, secrets);
      /** @type {GoogleItem[]} */
      const items = [...first.album.items];
      let next = first.album.next;
      const seen = new Set();
      let pages = 0;
      while (next != null && next !== "") {
        if (seen.has(next) || pages >= PAGE_CAP) {
          throw this.#problem(secrets, "the shared album page format changed", "format");
        }
        seen.add(next);
        pages += 1;
        const album = await this.#nextPage(first, next, options.signal, secrets);
        if (album.id !== first.album.id) {
          throw this.#problem(secrets, "the shared album page format changed", "format");
        }
        items.push(...album.items);
        next = album.next;
      }
      this.#bases.clear();
      /** @type {GoogleItem[]} */
      const unique = [];
      const guids = new Set();
      for (const item of items) {
        if (guids.has(item.guid)) continue;
        guids.add(item.guid);
        unique.push(item);
        const base = itemBase(item);
        if (base == null) {
          throw this.#problem(secrets, "the shared album page format changed", "format");
        }
        this.#bases.set(item.guid, base);
      }
      this.#status = "ready";
      this.#deps.log.info(`google-photos: listed ${String(unique.length)} items`);
      return {
        items: unique.map(publicItem),
        complete: true,
      };
    } catch (error) {
      throw this.#fail(error, secrets);
    }
  }

  /**
   * @param {{ guid?: string }} item
   * @param {{ signal?: AbortSignal, variant?: string }} options
   */
  async open(item, options) {
    if (options?.signal?.aborted) {
      throw new SourceError(`${LABEL}: the request failed`, { code: "http" });
    }
    const guid = typeof item?.guid === "string" ? item.guid : "";
    const base = this.#bases.get(guid);
    if (base == null) {
      throw new SourceError(`${LABEL}: the photo is not in the last listing`, {
        code: "link",
      });
    }
    const suffix =
      options?.variant === "full" ? "d" : options?.variant === "large" ? LARGE : "";
    if (suffix === "") {
      throw new SourceError(`${LABEL}: the photo size is not known`, { code: "link" });
    }
    return {
      url: `${base}=${suffix}`,
      expiresAt: new Date(this.#deps.clock.now() + 60 * 60 * 1000).toISOString(),
    };
  }

  /**
   * @param {AbortSignal | undefined} signal
   * @param {string[]} secrets
   */
  async #firstPage(signal, secrets) {
    const start = new URL(this.#link);
    const policy = this.#policy(start.origin, secrets);
    const { response, url } = await safeFetch(this.#deps, start.toString(), { signal }, policy);
    if (response.status !== 200) {
      await drain(response);
      throw this.#problem(
        secrets,
        `the shared album could not be read (HTTP ${String(response.status)})`,
        "http",
      );
    }
    const html = (await readBody(response, HTML_CAP, policy)).toString("utf8");
    const share = shareParts(url);
    if (share == null) {
      throw this.#problem(secrets, "the link is not a public shared album", "link");
    }
    secrets.push(share.id, share.key);
    const album = pickAlbum(htmlAlbums(html));
    if (album == null) {
      throw this.#problem(secrets, "the shared album page format changed", "format");
    }
    const at = atToken(html);
    if (at != null) secrets.push(at);
    return { album, share, at, origin: url.origin };
  }

  /**
   * @param {{ album: { id: string }, share: { id: string, key: string }, at: string | null, origin: string }} first
   * @param {string} token
   * @param {AbortSignal | undefined} signal
   * @param {string[]} secrets
   */
  async #nextPage(first, token, signal, secrets) {
    let pagingHost = "";
    try {
      pagingHost = new URL(first.origin).hostname;
    } catch {
      pagingHost = "";
    }
    if (pagingHost !== "photos.google.com") {
      throw this.#problem(secrets, "the shared album page format changed", "format");
    }
    const page = new URL("/_/PhotosUi/data/batchexecute", first.origin);
    page.searchParams.set("rpcids", "snAcKc");
    page.searchParams.set("source-path", `/share/${first.share.id}`);
    page.searchParams.set("hl", "en");
    const inner = [first.share.id, token, null, first.share.key];
    const envelope = [[["snAcKc", JSON.stringify(inner), null, "generic"]]];
    const form = new URLSearchParams();
    form.set("f.req", JSON.stringify(envelope));
    if (first.at != null) form.set("at", first.at);
    const policy = this.#policy(first.origin, secrets);
    const { response } = await safeFetch(
      this.#deps,
      page.toString(),
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: form.toString(),
        signal,
      },
      policy,
    );
    if (response.status !== 200) {
      await drain(response);
      throw this.#problem(
        secrets,
        `the shared album could not be read (HTTP ${String(response.status)})`,
        "http",
      );
    }
    const body = (await readBody(response, HTML_CAP, policy)).toString("utf8");
    const album = pickAlbum(batchAlbums(body), first.album.id);
    if (album == null) {
      throw this.#problem(secrets, "the shared album page format changed", "format");
    }
    return album;
  }

  /**
   * @param {string} origin
   * @param {string[]} secrets
   */
  #policy(origin, secrets) {
    return {
      label: LABEL,
      origin,
      allowHosts: PUBLIC_HOSTS,
      secrets,
    };
  }

  /**
   * @param {string[]} secrets
   * @param {string} message
   * @param {SourceError["code"]} code
   */
  #problem(secrets, message, code) {
    return new SourceError(safeText(LABEL, `${LABEL}: ${message}`, secrets), { code });
  }

  /**
   * @param {unknown} error
   * @param {string[]} secrets
   */
  #fail(error, secrets) {
    const wrapped =
      error instanceof SourceError
        ? error
        : this.#problem(secrets, "the request failed", "http");
    this.#status = "error";
    this.#deps.log.error(safeText(LABEL, wrapped.message, secrets));
    if (wrapped.message !== safeText(LABEL, wrapped.message, secrets)) {
      throw this.#problem(secrets, "the request failed", "http");
    }
    throw wrapped;
  }
}

/** @param {GoogleItem} item */
function publicItem(item) {
  return {
    guid: item.guid,
    taken: item.taken,
    width: item.width,
    height: item.height,
    kind: item.kind,
    mime: item.mime,
  };
}

/** @param {GoogleItem & { base?: string }} item */
function itemBase(item) {
  const base = /** @type {{ base?: string }} */ (item).base;
  return typeof base === "string" ? base : null;
}

/**
 * @param {string} html
 * @returns {ParsedAlbum[]}
 */
function htmlAlbums(html) {
  /** @type {ParsedAlbum[]} */
  const found = [];
  let from = 0;
  while (found.length < 20) {
    const start = html.indexOf(CALLBACK, from);
    if (start < 0) break;
    const dataAt = html.indexOf("data:", start);
    if (dataAt < 0) break;
    const jsonAt = skipSpace(html, dataAt + "data:".length);
    const parsed = jsonAt < 0 ? null : sliceJson(html, jsonAt);
    if (parsed != null) collectAlbums(parsed.value, 0, found);
    from = parsed?.end ?? start + CALLBACK.length;
  }
  return found;
}

/**
 * @param {string} body
 * @returns {ParsedAlbum[]}
 */
function batchAlbums(body) {
  const cleaned = body.replace(/^\)\]\}'\s*/, "");
  /** @type {ParsedAlbum[]} */
  const found = [];
  for (const chunk of batchChunks(cleaned)) {
    let value;
    try {
      value = JSON.parse(chunk);
    } catch {
      continue;
    }
    collectAlbums(value, 0, found);
    for (const text of jsonStrings(value, 0)) {
      try {
        collectAlbums(JSON.parse(text), 0, found);
      } catch {
        // A string in the envelope is not always JSON.
      }
    }
  }
  return found;
}

/**
 * One JSON document, or `rt=c` length-prefixed chunks (`<len>\\n<body>`).
 * A chunk that is not JSON is skipped so a tail cannot fail the first page.
 *
 * @param {string} text
 * @returns {string[]}
 */
function batchChunks(text) {
  let index = 0;
  while (index < text.length && /\s/.test(text[index] ?? "")) index += 1;
  if (index >= text.length || !/\d/.test(text[index] ?? "")) {
    const start = text.indexOf("[");
    return start < 0 ? [] : [text.slice(start)];
  }
  /** @type {string[]} */
  const chunks = [];
  while (index < text.length && chunks.length < 50) {
    while (index < text.length && /\s/.test(text[index] ?? "")) index += 1;
    if (index >= text.length || !/\d/.test(text[index] ?? "")) break;
    let end = index;
    while (end < text.length && /\d/.test(text[end] ?? "")) end += 1;
    if (text[end] !== "\n") break;
    const length = Number(text.slice(index, end));
    const start = end + 1;
    if (!Number.isInteger(length) || length < 2 || start + length > text.length) break;
    chunks.push(text.slice(start, start + length));
    index = start + length;
  }
  return chunks;
}

/**
 * @param {ParsedAlbum[]} found
 * @param {string} [albumId] page 1's id; a later page may not switch albums
 * @returns {ParsedAlbum | null}
 */
function pickAlbum(found, albumId) {
  const scoped = albumId == null ? found : found.filter((album) => album.id === albumId);
  if (scoped.length === 0) return null;
  const nonempty = scoped.filter((album) => album.items.length > 0);
  const pool = nonempty.length > 0 ? nonempty : scoped;
  const first = pool[0];
  if (first == null) return null;
  const same = pool.every(
    (album) =>
      album.next === first.next &&
      album.items.length === first.items.length &&
      album.items.every((item, index) => item.guid === first.items[index]?.guid),
  );
  return same ? first : null;
}

/**
 * @param {unknown} value
 * @param {number} depth
 * @param {ParsedAlbum[]} found
 */
function collectAlbums(value, depth, found) {
  if (depth > 12) return;
  const album = asAlbum(value);
  if (album != null) {
    found.push(album);
    return;
  }
  if (!Array.isArray(value)) return;
  for (const entry of value) collectAlbums(entry, depth + 1, found);
}

/**
 * @param {unknown} value
 * @param {number} depth
 * @returns {string[]}
 */
function jsonStrings(value, depth) {
  if (depth > 8) return [];
  if (typeof value === "string") {
    const text = value.trim();
    return text.startsWith("[") || text.startsWith("{") ? [text] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => jsonStrings(entry, depth + 1));
}

/**
 * @param {unknown} value
 * @returns {ParsedAlbum | null}
 */
function asAlbum(value) {
  return asAlbumAt(value, 3, 4, false) ?? asAlbumAt(value, 1, 2, true);
}

/**
 * @param {unknown} value
 * @param {number} itemsAt
 * @param {number} nextAt
 * @param {boolean} loose items may carry the mime somewhere other than `[6]`
 * @returns {ParsedAlbum | null}
 */
function asAlbumAt(value, itemsAt, nextAt, loose) {
  if (!Array.isArray(value) || value.length <= nextAt) return null;
  if (typeof value[0] !== "string" || value[0].length < 4) return null;
  if (!loose && typeof value[1] !== "string") return null;
  const rawItems = value[itemsAt];
  const next = value[nextAt];
  if (!Array.isArray(rawItems)) return null;
  if (!(next === null || typeof next === "string")) return null;
  /** @type {GoogleItem[]} */
  const items = [];
  for (const entry of rawItems) {
    const item = asItem(entry) ?? (loose ? asItemLoose(entry) : null);
    if (item == null) return null;
    items.push(item);
  }
  // `[text, [], null]` is not an empty last page. A real empty album uses
  // the strict shape. A loose node with no items must not end the listing.
  if (loose && items.length === 0) return null;
  return { id: value[0], items, next: next === "" ? null : next };
}

/**
 * @param {unknown} value
 * @returns {(GoogleItem & { base: string }) | null}
 */
function asItem(value) {
  if (!Array.isArray(value) || value.length < 7) return null;
  if (typeof value[0] !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(value[0])) return null;
  const media = value[1];
  if (!Array.isArray(media) || typeof media[0] !== "string") return null;
  const base = mediaBase(media[0]);
  if (base == null || !positive(media[1]) || !positive(media[2])) return null;
  if (!(value[2] === null || (typeof value[2] === "number" && Number.isFinite(value[2])))) {
    return null;
  }
  const kind = value[6];
  if (!Array.isArray(kind) || typeof kind[0] !== "string") return null;
  const mime = kind[0];
  if (!mime.startsWith("image/") && !mime.startsWith("video/")) return null;
  return {
    guid: value[0],
    taken: value[2] == null ? null : takenFromUnix(value[2]),
    width: media[1],
    height: media[2],
    kind: mime.startsWith("video/") ? "video" : "photo",
    mime,
    base,
  };
}

/**
 * A guid plus an lh3 url, pixel size and a mime, without requiring mime at `[6]`.
 * Used only for the `[albumId, items, next]` shape.
 *
 * @param {unknown} value
 * @returns {(GoogleItem & { base: string }) | null}
 */
function asItemLoose(value) {
  if (!Array.isArray(value) || typeof value[0] !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(value[0])) {
    return null;
  }
  /** @type {string | null} */
  let base = null;
  let width = 0;
  let height = 0;
  /** @type {string | null} */
  let mime = null;
  /** @type {number | null} */
  let taken = null;
  const visit = (/** @type {unknown} */ node, /** @type {number} */ depth) => {
    if (depth > 6 || node == null) return;
    if (typeof node === "string") {
      if (base == null) {
        const found = mediaBase(node);
        if (found != null) base = found;
      }
      if (mime == null && (node.startsWith("image/") || node.startsWith("video/"))) mime = node;
      return;
    }
    if (typeof node === "number" && taken == null && Number.isFinite(node) && node > 1e8) taken = node;
    if (!Array.isArray(node)) return;
    if (
      base == null &&
      typeof node[0] === "string" &&
      positive(node[1]) &&
      positive(node[2])
    ) {
      const found = mediaBase(node[0]);
      if (found != null) {
        base = found;
        width = node[1];
        height = node[2];
      }
    }
    for (const entry of node) visit(entry, depth + 1);
  };
  visit(value, 0);
  if (base == null || width < 1 || height < 1) return null;
  const kind = String(mime ?? "").startsWith("video/") ? "video" : "photo";
  return {
    guid: value[0],
    taken: taken == null ? null : takenFromUnix(taken),
    width,
    height,
    kind,
    mime: mime ?? (kind === "video" ? "video/mp4" : "image/jpeg"),
    base,
  };
}

/**
 * @param {string} url
 * @returns {string | null}
 */
function mediaBase(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== MEDIA_HOST) return null;
  const href = parsed.href;
  const eq = href.indexOf("=");
  return eq === -1 ? href : href.slice(0, eq);
}

/**
 * @param {URL} url
 * @returns {{ id: string, key: string } | null}
 */
function shareParts(url) {
  if (url.protocol !== "https:" || url.hostname !== "photos.google.com") return null;
  const match = /^\/share\/([A-Za-z0-9_-]{4,128})\/?$/.exec(url.pathname);
  if (match == null) return null;
  const key = url.searchParams.get("key");
  if (key == null || key.length < 4 || key.length > 256) return null;
  return { id: match[1] ?? "", key };
}

/**
 * @param {string} html
 * @returns {string | null}
 */
function atToken(html) {
  const match = /"SNlM0e":"([^"\\]{8,512})"/.exec(html);
  return match?.[1] ?? null;
}

/**
 * @param {number} value
 * @returns {string | null}
 */
function takenFromUnix(value) {
  if (!Number.isFinite(value) || value <= 0) return null;
  let ms = value;
  if (value >= 1e14) ms = value / 1000;
  else if (value < 1e11) ms = value * 1000;
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (Number.isNaN(date.getTime()) || year < 1970 || year > 2100) return null;
  return date.toISOString();
}

/** @param {unknown} value @returns {value is number} */
function positive(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * @param {string} text
 * @param {number} index
 */
function skipSpace(text, index) {
  let cursor = index;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  const char = text[cursor];
  return char === "[" || char === "{" ? cursor : -1;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {{ value: unknown, end: number } | null}
 */
function sliceJson(text, start) {
  const open = text[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) {
        try {
          return { value: JSON.parse(text.slice(start, index + 1)), end: index + 1 };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** @param {Response} response */
async function drain(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Unused error bodies stay off the log.
  }
}
