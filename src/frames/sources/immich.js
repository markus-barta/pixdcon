/**
 * Immich shared link.
 *
 * ASSUMPTION, verify live against the server's `/api/server/version`.
 * Supported range: 1.106 through 1.250 (thumbnail `size=preview` and
 * `GET /api/shared-links/me`). Flow:
 *   GET /api/server/version → { major, minor, patch }
 *   GET /api/shared-links/me?key=<share key>
 *   when `album` is set, GET /api/albums/<id>?key= (else the `assets` on `me`)
 *   a page whose `assets` is `{ items, nextPage }` is followed with `page`
 *   GET /api/assets/<id>/original?key=          variant "full"
 *   GET /api/assets/<id>/thumbnail?size=preview&key=   variant "large"
 * An optional API key is sent only as the `x-api-key` header, and only to
 * the host of the share link. The share key stays in the query because that
 * is how this API names the link; it is never logged and never put in an
 * error. Originals are refused when `allowDownload` is false.
 */

import { Readable } from "node:stream";
import { credentialPresent, readSecret } from "./credentials.js";
import { requireDeps } from "./deps.js";
import { SourceError } from "./errors.js";
import { readBody, safeFetch } from "./http.js";
import { matchesImmich, redactShareLink } from "./links.js";
import { safeText } from "./redact.js";

const LABEL = "Immich";
const JSON_CAP = 20 * 1024 * 1024;
const PAGE_CAP = 100;
const MIN_MINOR = 106;
const MAX_MINOR = 250;

/**
 * @typedef {object} ImmichItem
 * @property {string} guid
 * @property {string | null} taken
 * @property {number} width
 * @property {number} height
 * @property {"photo" | "video"} kind
 * @property {string} mime
 * @property {number} [size]
 * @property {string} [etag]
 */

/**
 * @typedef {object} ImmichConfig
 * @property {string} [link]
 * @property {import("./credentials.js").CredentialRef} [credential]
 */

/** @type {{ id: string, label: string, matches: (link: unknown) => boolean, create: (config: ImmichConfig, deps: import("./deps.js").SourceDeps) => ImmichSource }} */
const immich = {
  id: "immich",
  label: LABEL,
  matches: matchesImmich,
  create(config, deps) {
    return new ImmichSource(config, requireDeps(deps));
  },
};

export default immich;

class ImmichSource {
  /**
   * @param {ImmichConfig} config
   * @param {import("./deps.js").SourceDeps} deps
   */
  constructor(config, deps) {
    const link = typeof config?.link === "string" ? config.link.trim() : "";
    if (!matchesImmich(link)) {
      throw new SourceError(`${LABEL}: the link is not a shared link`, { code: "link" });
    }
    const url = new URL(link);
    if (url.username !== "" || url.password !== "") {
      throw new SourceError(`${LABEL}: the link must not contain a password`, { code: "link" });
    }
    const key = /^\/share\/([A-Za-z0-9_-]{8,128})\/?$/.exec(url.pathname)?.[1];
    if (key == null) {
      throw new SourceError(`${LABEL}: the link is not a shared link`, { code: "link" });
    }
    this.#deps = deps;
    this.#origin = url.origin;
    this.#loopback = url.protocol === "http:";
    this.#shareKey = key;
    this.#credential = config.credential;
    this.#display = redactShareLink(link, "immich");
    this.#allowDownload = true;
    /** @type {{ major: number, minor: number } | null} */
    this.#version = null;
    /** @type {Set<string>} */
    this.#known = new Set();
    const configured = config.credential == null || credentialPresent(deps, config.credential);
    this.#status = configured ? "ready" : "auth-missing";
  }

  #deps;
  #origin;
  #loopback;
  #shareKey;
  #credential;
  #display;
  #allowDownload;
  /** @type {{ major: number, minor: number } | null} */
  #version;
  #known;
  #status;

  describe() {
    return {
      id: immich.id,
      label: LABEL,
      link: this.#display,
      status: this.#status,
    };
  }

  /** @param {{ signal?: AbortSignal }} [options] */
  async list(options = {}) {
    const secrets = [this.#shareKey];
    try {
      const headers = await this.#headers(secrets);
      await this.#loadVersion(headers, secrets, options.signal);
      const me = await this.#getJson("/api/shared-links/me", {}, headers, secrets, options.signal);
      if (!isRecord(me)) throw this.#problem(secrets, "the shared link format changed", "format");
      this.#allowDownload = me.allowDownload !== false;
      /** @type {ImmichItem[]} */
      let items;
      if (me.album != null) {
        if (!isRecord(me.album) || typeof me.album.id !== "string" || !assetId(me.album.id)) {
          throw this.#problem(secrets, "the shared link format changed", "format");
        }
        items = await this.#pages(
          `/api/albums/${me.album.id}`,
          headers,
          secrets,
          options.signal,
        );
      } else {
        items = await this.#pages("/api/shared-links/me", headers, secrets, options.signal, me);
      }
      this.#known = new Set(items.map((item) => item.guid));
      this.#status = "ready";
      this.#deps.log.info(`immich: listed ${String(items.length)} items`);
      return { items, complete: true };
    } catch (error) {
      throw this.#fail(error, secrets);
    }
  }

  /**
   * @param {{ guid?: string }} item
   * @param {{ signal?: AbortSignal, variant?: string }} options
   */
  async open(item, options) {
    const secrets = [this.#shareKey];
    try {
      const guid = typeof item?.guid === "string" ? item.guid : "";
      if (!this.#known.has(guid) || !assetId(guid)) {
        throw this.#problem(secrets, "the photo is not in the last listing", "link");
      }
      if (options.variant !== "full" && options.variant !== "large") {
        throw this.#problem(secrets, "the photo size is not known", "link");
      }
      if (options.variant === "full" && !this.#allowDownload) {
        throw this.#problem(
          secrets,
          "this shared link does not allow original downloads",
          "link",
        );
      }
      const headers = await this.#headers(secrets);
      if (this.#version == null) await this.#loadVersion(headers, secrets, options.signal);
      const path =
        options.variant === "full"
          ? `/api/assets/${guid}/original`
          : `/api/assets/${guid}/thumbnail`;
      /** @type {Record<string, string>} */
      const query = options.variant === "large" ? { size: "preview" } : {};
      const { response } = await this.#request(path, query, headers, secrets, options.signal);
      if (response.status !== 200 || response.body == null) {
        await cancel(response);
        throw this.#problem(secrets, "the photo could not be read", "http");
      }
      const mime =
        response.headers.get("content-type")?.split(";")[0]?.trim() ||
        "application/octet-stream";
      const length = Number(response.headers.get("content-length") ?? "NaN");
      /** @type {{ stream: import("node:stream").Readable, mime: string, size?: number }} */
      const opened = { stream: Readable.fromWeb(response.body), mime };
      if (Number.isFinite(length) && length >= 0) opened.size = length;
      return opened;
    } catch (error) {
      throw this.#fail(error, secrets);
    }
  }

  /**
   * @param {string[]} secrets
   * @returns {Promise<Record<string, string>>}
   */
  async #headers(secrets) {
    if (this.#credential == null) return {};
    const apiKey = await readSecret(this.#deps, this.#credential, LABEL);
    secrets.push(apiKey);
    return { "x-api-key": apiKey };
  }

  /**
   * @param {Record<string, string>} headers
   * @param {string[]} secrets
   * @param {AbortSignal | undefined} signal
   */
  async #loadVersion(headers, secrets, signal) {
    const body = await this.#getJson("/api/server/version", {}, headers, secrets, signal, false);
    const version = parseVersion(body);
    if (version == null) {
      throw this.#problem(secrets, "the server version format changed", "format");
    }
    if (version.major !== 1 || version.minor < MIN_MINOR || version.minor > MAX_MINOR) {
      throw this.#problem(
        secrets,
        `server version ${String(version.major)}.${String(version.minor)} is not supported`,
        "unsupported",
      );
    }
    this.#version = version;
  }

  /**
   * @param {string} path
   * @param {Record<string, string>} headers
   * @param {string[]} secrets
   * @param {AbortSignal | undefined} signal
   * @param {Record<string, unknown>} [firstBody] the me document, when the first page was already loaded
   */
  async #pages(path, headers, secrets, signal, firstBody) {
    /** @type {ImmichItem[]} */
    const items = [];
    const seen = new Set();
    /** @type {string | null} */
    let page = null;
    let guard = 0;
    let body = firstBody;
    for (;;) {
      if (body == null) {
        /** @type {Record<string, string>} */
        const query = {};
        if (page != null) query.page = page;
        const loaded = await this.#getJson(path, query, headers, secrets, signal);
        if (!isRecord(loaded)) throw this.#problem(secrets, "the shared link format changed", "format");
        body = loaded;
      }
      const batch = assetBatch(body);
      if (batch == null) throw this.#problem(secrets, "the shared link format changed", "format");
      for (const raw of batch.raw) {
        const parsed = parseAsset(raw);
        if (parsed === "bad") throw this.#problem(secrets, "the shared link format changed", "format");
        if (parsed === "skip" || seen.has(parsed.guid)) continue;
        seen.add(parsed.guid);
        items.push(parsed);
      }
      if (batch.next == null) {
        if (batch.count != null && batch.count > items.length) {
          throw this.#problem(secrets, "the shared link format changed", "format");
        }
        return items;
      }
      guard += 1;
      if (guard > PAGE_CAP || batch.next === page) {
        throw this.#problem(secrets, "the shared link format changed", "format");
      }
      page = batch.next;
      body = undefined;
    }
  }

  /**
   * @param {string} path
   * @param {Record<string, string>} query
   * @param {Record<string, string>} headers
   * @param {string[]} secrets
   * @param {AbortSignal | undefined} signal
   */
  async #getJson(path, query, headers, secrets, signal, includeKey = true) {
    const { response } = await this.#request(path, query, headers, secrets, signal, includeKey);
    if (response.status !== 200) {
      await cancel(response);
      throw this.#problem(
        secrets,
        `the shared link could not be read (HTTP ${String(response.status)})`,
        "http",
      );
    }
    const bytes = await readBody(response, JSON_CAP, this.#policy(secrets, headers));
    try {
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      throw this.#problem(secrets, "the shared link format changed", "format");
    }
  }

  /**
   * @param {string} path
   * @param {Record<string, string>} query
   * @param {Record<string, string>} headers
   * @param {string[]} secrets
   * @param {AbortSignal | undefined} signal
   */
  async #request(path, query, headers, secrets, signal, includeKey = true) {
    const url = new URL(path, this.#origin);
    if (includeKey) url.searchParams.set("key", this.#shareKey);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const sentCredential = headers["x-api-key"] != null;
    const { response } = await safeFetch(
      this.#deps,
      url.toString(),
      { headers, signal },
      this.#policy(secrets, headers),
    );
    if (response.status === 401 || response.status === 403) {
      await cancel(response);
      throw this.#problem(
        secrets,
        sentCredential ? "the server refused the credential" : "authentication is required",
        "auth",
      );
    }
    return { response };
  }

  /**
   * @param {string[]} secrets
   * @param {Record<string, string>} headers
   */
  #policy(secrets, headers) {
    return {
      label: LABEL,
      origin: this.#origin,
      credentialHeaders: headers["x-api-key"] == null ? undefined : { "x-api-key": headers["x-api-key"] },
      secrets,
      allowLoopbackHttp: this.#loopback,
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
    this.#status = wrapped.code === "auth" ? "auth-missing" : "error";
    const message = safeText(LABEL, wrapped.message, secrets);
    this.#deps.log.error(message);
    throw new SourceError(message, { code: wrapped.code });
  }
}

/**
 * @param {unknown} value
 * @returns {{ major: number, minor: number } | null}
 */
function parseVersion(value) {
  if (!isRecord(value)) return null;
  const { major, minor, patch } = value;
  if (typeof major !== "number" || typeof minor !== "number") return null;
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return null;
  if (patch != null && (typeof patch !== "number" || !Number.isInteger(patch))) return null;
  return { major, minor };
}

/**
 * @param {Record<string, unknown>} body
 * @returns {{ raw: unknown[], next: string | null, count: number | null } | null}
 */
function assetBatch(body) {
  const assets = body.assets;
  const count = typeof body.assetCount === "number" ? body.assetCount : null;
  if (Array.isArray(assets)) return { raw: assets, next: null, count };
  if (!isRecord(assets) || !Array.isArray(assets.items)) return null;
  const next = pageToken(assets.nextPage);
  if (next === undefined) return null;
  return { raw: assets.items, next, count };
}

/**
 * @param {unknown} value
 * @returns {string | null | undefined}
 */
function pageToken(value) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && value.length < 500) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

/**
 * @param {unknown} raw
 * @returns {ImmichItem | "skip" | "bad"}
 */
function parseAsset(raw) {
  if (!isRecord(raw) || typeof raw.id !== "string" || !assetId(raw.id)) return "bad";
  if (raw.type !== "IMAGE" && raw.type !== "VIDEO") return "skip";
  const exif = isRecord(raw.exifInfo) ? raw.exifInfo : {};
  const width = positive(exif.exifImageWidth) ?? 0;
  const height = positive(exif.exifImageHeight) ?? 0;
  const mime =
    typeof raw.originalMimeType === "string" && raw.originalMimeType.length < 100
      ? raw.originalMimeType
      : raw.type === "VIDEO"
        ? "video/mp4"
        : "image/jpeg";
  /** @type {ImmichItem} */
  const item = {
    guid: raw.id,
    taken: iso(exif.dateTimeOriginal) ?? iso(raw.fileCreatedAt),
    width,
    height,
    kind: raw.type === "VIDEO" ? "video" : "photo",
    mime,
  };
  const size = positive(exif.fileSizeInByte);
  if (size != null) item.size = size;
  if (typeof raw.checksum === "string" && raw.checksum.length > 0 && raw.checksum.length < 200) {
    item.etag = raw.checksum;
  }
  return item;
}

/** @param {string} value */
function assetId(value) {
  return /^[A-Za-z0-9-]{8,80}$/.test(value);
}

/** @param {unknown} value */
function positive(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** @param {unknown} value */
function iso(value) {
  if (typeof value !== "string" || value.length > 40) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {Response} response */
async function cancel(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Error bodies are not shown.
  }
}
