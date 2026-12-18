/**
 * Which pasted string belongs to which adapter. Folder is the remainder
 * (local path, webdav(s), or https that is not Google and not an Immich
 * share) so the registry must try Google and Immich first.
 */

const GOOGLE_SHARE = /^\/share\/[A-Za-z0-9_-]{4,128}\/?$/;
const GOOGLE_SHORT = /^\/[A-Za-z0-9_-]{4,128}\/?$/;
const IMMICH_SHARE = /^\/share\/[A-Za-z0-9_-]{8,128}\/?$/;
const IMMICH_SLUG = /^\/s\/[A-Za-z0-9_-]{1,128}\/?$/;

/**
 * @param {unknown} link
 * @returns {URL | null}
 */
export function asUrl(link) {
  if (typeof link !== "string" || link.trim() === "") return null;
  try {
    return new URL(link.trim());
  } catch {
    return null;
  }
}

/** @param {string} hostname */
export function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/** @param {string} hostname */
export function isGoogleHost(hostname) {
  const host = hostname.toLowerCase();
  return host === "photos.google.com" || host === "photos.app.goo.gl";
}

/** @param {string} hostname */
export function isIcloudHost(hostname) {
  const host = hostname.toLowerCase();
  return host === "icloud.com" || host === "www.icloud.com";
}

/** @param {unknown} link */
export function matchesGoogle(link) {
  const url = asUrl(link);
  if (url == null || url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "photos.app.goo.gl") return GOOGLE_SHORT.test(url.pathname);
  if (host === "photos.google.com") return GOOGLE_SHARE.test(url.pathname);
  return false;
}

/** @param {unknown} link */
export function matchesImmich(link) {
  const url = asUrl(link);
  if (url == null) return false;
  const https = url.protocol === "https:";
  const loopback = url.protocol === "http:" && isLoopbackHost(url.hostname);
  if (!https && !loopback) return false;
  if (isGoogleHost(url.hostname)) return false;
  return IMMICH_SHARE.test(url.pathname) || IMMICH_SLUG.test(url.pathname);
}

/** @param {unknown} link */
export function matchesFolder(link) {
  if (typeof link !== "string") return false;
  const text = link.trim();
  if (text.startsWith("/") && !text.startsWith("//")) return true;
  const url = asUrl(text);
  if (url == null) return false;
  if (url.protocol === "file:") return url.pathname.startsWith("/");
  if (url.protocol === "webdavs:" || url.protocol === "davs:") return true;
  if (
    (url.protocol === "webdav:" || url.protocol === "dav:") &&
    isLoopbackHost(url.hostname)
  ) {
    return true;
  }
  const https = url.protocol === "https:";
  const loopback = url.protocol === "http:" && isLoopbackHost(url.hostname);
  if (!https && !loopback) return false;
  if (isGoogleHost(url.hostname) || isIcloudHost(url.hostname)) return false;
  if (matchesImmich(text)) return false;
  return true;
}

/**
 * Display form of a share link: scheme, host, and a placeholder where the
 * capability token was. No query string.
 *
 * @param {string} link
 * @param {"google" | "immich"} kind
 * @returns {string}
 */
export function redactShareLink(link, kind) {
  const url = asUrl(link);
  if (url == null) return "…";
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  if (kind === "google" && url.hostname.toLowerCase() === "photos.app.goo.gl") {
    url.pathname = "/redacted";
    return url.toString();
  }
  const parts = url.pathname.split("/").filter((part, index) => part !== "" || index === 0);
  if (parts.length >= 3 && (parts[1] === "share" || parts[1] === "s")) parts[2] = "redacted";
  url.pathname = parts.join("/") || "/";
  return url.toString();
}
