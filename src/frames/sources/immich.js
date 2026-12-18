/**
 * Immich shared link.
 *
 * ASSUMPTION, verify live against the server's `/api/server/version`.
 * The version is a floor, not a ceiling: 1.106+ and any later major
 * (2.x and after) are accepted. Whether the server can actually serve the
 * share is decided by the endpoints this adapter calls
 * (`/api/shared-links/me`, `/api/albums/:id`, `/api/assets/:id/original`,
 * `/api/assets/:id/thumbnail?size=preview`). A shape that is not the one
 * below is "format changed", not "not supported".
 * A configured password is confirmed on the host before any request. If it
 * is missing, nothing is sent and the error is "authentication is required".
 * Flow:
 *   GET /api/server/version → { major, minor, patch }   (no share key, no secret)
 *   a `/s/<slug>` link is `GET /api/shared-links/me?slug=` and the body must
 *   include `key` (ASSUMPTION)
 *   a password, when configured, is `POST /api/shared-links/me?key=` with
 *   JSON `{ password }` (never an account API key, never a query value).
 *   The body must include `token`. Later calls send `x-immich-share-token`
 *   and only to this host (ASSUMPTION, verify live).
 *   GET /api/shared-links/me?key=<share key>
 *   when `album` is set, GET /api/albums/<id>?key= (else the `assets` on `me`)
 *   a page whose `assets` is `{ items, nextPage }` is followed with `page`
 *   GET /api/assets/<id>/original?key=          variant "full"
 *   GET /api/assets/<id>/thumbnail?size=preview&key=   variant "large"
 * The share key stays in the query because that is how this API names the
 * link; it is never logged and never put in an error. Originals are refused
 * when `allowDownload` is false. AUDIO and OTHER assets are skipped and
 * still count toward `assetCount`.
 */

import { Readable } from "node:stream";
import { credentialPresent, credentialRef, readSecret } from "./credentials.js";
import { requireDeps } from "./deps.js";
import { SourceError } from "./errors.js";
import { readBody, safeFetch } from "./http.js";
import { matchesImmich, redactShareLink } from "./links.js";
import { safeText } from "./redact.js";

const LABEL = "Immich";
const JSON_CAP = 20 * 1024 * 1024;
const PAGE_CAP = 100;
const MIN_MINOR = 106;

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
 * @property {unknown} [credential] `{ name }` only; `env` and `file` are rejected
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
    const key = /^\/share\/([A-Za-z0-9_-]{8,128})\/?$/.exec(url.pathname)?.[1] ?? null;
    const slug = /^\/s\/([A-Za-z0-9_-]{1,128})\/?$/.exec(url.pathname)?.[1] ?? null;
    if (key == null && slug == null) {
      throw new SourceError(`${LABEL}: the link is not a shared link`, { code: "link" });
    }
    this.#deps = deps;
    this.#origin = url.origin;
    this.#hostname = url.hostname;
    this.#loopback = url.protocol === "http:";
    /** @type {string | null} */
    this.#shareKey = key;
    /** @type {string | null} */
    this.#slug = slug;
    this.#credential = credentialRef(config.credential);
    this.#credentialRejected = config.credential != null && this.#credential == null;
    this.#display = redactShareLink(link, "immich");
    this.#allowDownload = true;
    /** @type {{ major: number, minor: number } | null} */
    this.#version = null;
    /** @type {string | null} */
    this.#token = null;
    /** @type {Record<string, unknown> | undefined} */
    this.#unlocked = undefined;
    /** @type {Set<string>} */
    this.#known = new Set();
    const configured =
      !this.#credentialRejected &&
      (this.#credential == null || credentialPresent(deps, this.#credential, url.hostname));
    this.#status = configured ? "ready" : "auth-missing";
  }

  #deps;
  #origin;
  #hostname;
  #loopback;
  /** @type {string | null} */
  #shareKey;
  /** @type {string | null} */
  #slug;
  /** @type {import("./credentials.js").CredentialRef | null} */
  #credential;
  #credentialRejected;
  #display;
  #allowDownload;
  /** @type {{ major: number, minor: number } | null} */
  #version;
  /** @type {string | null} */
  #token;
  /** @type {Record<string, unknown> | undefined} */
  #unlocked;
  #known;
  #status;

  describe() {
    return {
      id: immich.id,
      label: LABEL,
      link: this.#display,
      status: this.#status,
      ...(this.#credential == null
        ? {}
        : {
            credential: {
              name: this.#credential.name,
              present: credentialPresent(this.#deps, this.#credential, this.#hostname),
            },
          }),
    };
  }

  /** @param {{ signal?: AbortSignal }} [options] */
  async list(options = {}) {
    /** @type {string[]} */
    const secrets = [];
    if (this.#shareKey != null) secrets.push(this.#shareKey);
    if (this.#slug != null) secrets.push(this.#slug);
    try {
      if (this.#credentialRejected) {
        throw this.#problem(secrets, "authentication is required", "auth");
      }
      if (this.#credential != null) {
        // Confirm the secret exists before any request. Do not keep it;
        // the unlock request reads it again.
        await readSecret(this.#deps, this.#credential, LABEL, this.#hostname);
      }
      await this.#loadVersion(secrets, options.signal);
      const headers = await this.#authHeaders(secrets, options.signal);
      const me =
        this.#unlocked ??
        (await this.#getJson(
          "/api/shared-links/me",
          this.#shareKey == null ? { slug: this.#slug ?? "" } : {},
          headers,
          secrets,
          options.signal,
          this.#shareKey != null,
        ));
      this.#unlocked = undefined;
      if (this.#shareKey == null) this.#adoptKey(me, secrets);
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
    /** @type {string[]} */
    const secrets = [];
    if (typeof this.#shareKey === "string") secrets.push(this.#shareKey);
    if (this.#token != null) secrets.push(this.#token);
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
      const headers = this.#tokenHeaders();
      if (this.#version == null) await this.#loadVersion(secrets, options.signal);
      if (this.#shareKey == null) {
        throw this.#problem(secrets, "the photo is not in the last listing", "link");
      }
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
   * Password-protected shares: POST the password, keep the returned token.
   * The password is not stored. No account API key is sent.
   *
   * @param {string[]} secrets
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<Record<string, string>>}
   */
  async #authHeaders(secrets, signal) {
    if (this.#credential == null) return {};
    const password = await readSecret(this.#deps, this.#credential, LABEL, this.#hostname);
    secrets.push(password);
    /** @type {Record<string, string>} */
    const query = {};
    if (this.#shareKey != null) query.key = this.#shareKey;
    else if (this.#slug != null) query.slug = this.#slug;
    const url = new URL("/api/shared-links/me", this.#origin);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const { response } = await safeFetch(
      this.#deps,
      url.toString(),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
        signal,
      },
      this.#policy(secrets, {}),
    );
    if (response.status === 401 || response.status === 403) {
      await cancel(response);
      throw this.#problem(secrets, "the server refused the credential", "auth");
    }
    if (response.status !== 200) {
      await cancel(response);
      throw this.#problem(
        secrets,
        `the shared link could not be read (HTTP ${String(response.status)})`,
        "http",
      );
    }
    const bytes = await readBody(response, JSON_CAP, this.#policy(secrets, {}));
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw this.#problem(secrets, "the shared link format changed", "format");
    }
    if (!isRecord(parsed) || typeof parsed.token !== "string" || parsed.token.length < 8 || parsed.token.length > 512) {
      throw this.#problem(secrets, "the shared link format changed", "format");
    }
    secrets.push(parsed.token);
    this.#token = parsed.token;
    if (typeof parsed.key === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(parsed.key)) {
      if (this.#shareKey == null) secrets.push(parsed.key);
      this.#shareKey = parsed.key;
    }
    if (parsed.album != null || parsed.assets != null || parsed.allowDownload != null) {
      this.#unlocked = parsed;
    }
    return { "x-immich-share-token": parsed.token };
  }

  /** @returns {Record<string, string>} */
  #tokenHeaders() {
    if (this.#token == null) return {};
    return { "x-immich-share-token": this.#token };
  }

  /**
   * @param {unknown} me
   * @param {string[]} secrets
   */
  #adoptKey(me, secrets) {
    if (!isRecord(me) || typeof me.key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(me.key)) {
      throw this.#problem(secrets, "the shared link format changed", "format");
    }
    this.#shareKey = me.key;
    secrets.push(me.key);
  }

  /**
   * @param {string[]} secrets
   * @param {AbortSignal | undefined} signal
   */
  async #loadVersion(secrets, signal) {
    const body = await this.#getJson("/api/server/version", {}, {}, secrets, signal, false);
    const version = parseVersion(body);
    if (version == null) {
      throw this.#problem(secrets, "the server version format changed", "format");
    }
    // No upper bound. 1.106+ and every later major are accepted; a server
    // that does not speak the endpoints below fails as "format changed".
    if (version.major < 1 || (version.major === 1 && version.minor < MIN_MINOR)) {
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
    let accounted = 0;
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
        accounted += 1;
        if (parsed === "skip" || seen.has(parsed.guid)) continue;
        seen.add(parsed.guid);
        items.push(parsed);
      }
      if (batch.next == null) {
        if (batch.count != null && batch.count > accounted) {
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
    if (includeKey) {
      if (this.#shareKey == null) {
        throw this.#problem(secrets, "the shared link format changed", "format");
      }
      url.searchParams.set("key", this.#shareKey);
    }
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const sentCredential = headers["x-immich-share-token"] != null;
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
      credentialHeaders:
        headers["x-immich-share-token"] == null
          ? undefined
          : { "x-immich-share-token": headers["x-immich-share-token"] },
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
