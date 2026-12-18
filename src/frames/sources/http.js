/**
 * Fetch that stays on the configured origin. HTTPS only, except loopback
 * http when the source was created for a test. Redirects to any other
 * origin are refused, so a credential header is never sent there.
 * `redirect: "manual"` — we do not use the platform's follow.
 */

import { SourceError } from "./errors.js";
import { isLoopbackHost } from "./links.js";
import { safeText } from "./redact.js";

const HOPS = 5;

/**
 * @typedef {object} FetchPolicy
 * @property {string} label
 * @property {string} origin protocol, host and port of this source
 * @property {ReadonlySet<string>} [allowHosts] public hosts a redirect may visit with no credential
 * @property {Record<string, string>} [credentialHeaders] sent only while the URL origin is `origin`
 * @property {readonly string[]} secrets
 * @property {boolean} [allowLoopbackHttp]
 */

/**
 * @param {import("./deps.js").SourceDeps} deps
 * @param {string} urlString
 * @param {{ method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal }} options
 * @param {FetchPolicy} policy
 * @returns {Promise<{ response: Response, url: URL }>}
 */
export async function safeFetch(deps, urlString, options, policy) {
  let current = parseUrl(urlString, policy);
  const method = options.method ?? "GET";
  const body = options.body;
  for (let hop = 0; hop <= HOPS; hop++) {
    assertPermitted(current, policy);
    const headers = { ...(options.headers ?? {}) };
    delete headers.Authorization;
    delete headers.authorization;
    delete headers["X-Api-Key"];
    delete headers["x-api-key"];
    delete headers["x-immich-share-token"];
    delete headers["X-Immich-Share-Token"];
    delete headers.cookie;
    delete headers.Cookie;
    if (current.origin === policy.origin && policy.credentialHeaders) {
      Object.assign(headers, policy.credentialHeaders);
    }
    let response;
    try {
      response = await deps.fetch(current.toString(), {
        method,
        headers,
        body,
        redirect: "manual",
        signal: options.signal,
      });
    } catch {
      throw fail(policy, `${policy.label}: the request failed`, "http");
    }
    if (!isRedirect(response.status)) return { response, url: current };
    const location = response.headers.get("location");
    await drain(response);
    if (location == null || location === "") {
      throw fail(policy, `${policy.label}: the server redirected without a destination`, "redirect");
    }
    let next;
    try {
      next = new URL(location, current);
    } catch {
      throw fail(policy, `${policy.label}: the server redirected to another host`, "redirect");
    }
    if (next.origin !== policy.origin) {
      const publicHost =
        policy.allowHosts?.has(next.hostname.toLowerCase()) === true &&
        next.protocol === "https:";
      if (!publicHost) {
        throw fail(policy, `${policy.label}: the server redirected to another host`, "redirect");
      }
    }
    if (hop === HOPS) {
      throw fail(policy, `${policy.label}: the server redirected too many times`, "redirect");
    }
    // Same method and body are kept. A WebDAV collection often answers 301
    // only to add a trailing slash; switching that to GET would drop PROPFIND.
    current = next;
  }
  throw fail(policy, `${policy.label}: the server redirected too many times`, "redirect");
}

/**
 * @param {Response} response
 * @param {number} maxBytes
 * @param {FetchPolicy} policy
 * @returns {Promise<Buffer>}
 */
export async function readBody(response, maxBytes, policy) {
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // The oversized body is unused.
    }
    throw fail(policy, `${policy.label}: the response was too large`, "http");
  }
  if (response.body == null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw fail(policy, `${policy.label}: the response was too large`, "http");
    }
    chunks.push(Buffer.from(step.value));
  }
  return Buffer.concat(chunks);
}

/**
 * @param {FetchPolicy} policy
 * @param {string} message
 * @param {import("./errors.js").SourceError["code"]} code
 * @returns {SourceError}
 */
export function fail(policy, message, code) {
  return new SourceError(safeText(policy.label, message, policy.secrets), {
    code,
  });
}

/** @param {string} urlString @param {FetchPolicy} policy */
function parseUrl(urlString, policy) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    throw fail(policy, `${policy.label}: the link is not usable`, "link");
  }
  if (url.username !== "" || url.password !== "") {
    throw fail(policy, `${policy.label}: the link must not contain a password`, "link");
  }
  return url;
}

/** @param {URL} url @param {FetchPolicy} policy */
function assertPermitted(url, policy) {
  if (!permitted(url, policy)) {
    throw fail(policy, `${policy.label}: the link must use HTTPS`, "link");
  }
  if (url.origin === policy.origin) return;
  if (
    policy.allowHosts?.has(url.hostname.toLowerCase()) === true &&
    url.protocol === "https:"
  ) {
    return;
  }
  throw fail(policy, `${policy.label}: the request left the configured host`, "redirect");
}

/** @param {URL} url @param {FetchPolicy} policy */
function permitted(url, policy) {
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    policy.allowLoopbackHttp === true &&
    isLoopbackHost(url.hostname)
  );
}

/** @param {number} status */
function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** @param {Response} response */
async function drain(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The redirect body is unused.
  }
}
