/** Legacy iCloud Public Website protocol.
 *   - listing: POST https://pNN-sharedstreams.icloud.com/<token>/sharedstreams/webstream
 *     with {"streamCtag": null}. NN is the album's partition, read from the
 *     token in base 62 (the 2nd character when the token starts with "A",
 *     else the 2nd and 3rd). When the album lives on another partition Apple
 *     answers 330 with {"X-Apple-MMe-Host": "<host>"} and the listing is asked
 *     there again; at most 3 hosts, then the sync fails.
 *   - per photo the largest derivative (width x height) that has a checksum.
 *     Videos (mediaAssetType "video") are skipped; so is an item without a
 *     usable photoGuid or derivative. dateCreated, else batchDateCreated, is
 *     the taken date; it also becomes the file's modification time.
 *   - links: POST <same host>/<token>/sharedstreams/webasseturls with
 *     {"photoGuids": [...]}, 25 photos per call. The answer maps derivative
 *     checksums to {url_location, url_path}; the image is
 *     https://<url_location><url_path>.
 */
import { isObject, SyncError } from "./album-source.js";
/** @typedef {import("./album-source.js").Derivative} Derivative */
/** @typedef {import("./album-source.js").Transport} Transport */

const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const TOKEN = /^[0-9A-Za-z_;-]{10,128}$/;
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const HEADERS = {
  "Content-Type": "text/plain",
  Origin: "https://www.icloud.com",
  "User-Agent": "Mozilla/5.0",
};
const HOSTS = 3;

/**
 * The album token of a share link (https://www.icloud.com/sharedalbum/#<token>,
 * also with a locale in the path) or of a bare token.
 *
 * @param {unknown} url
 * @returns {string}
 */
export function parseAlbumToken(url) {
  const invalid = () => new Error("invalid album link");
  if (typeof url !== "string") throw invalid();
  const text = url.trim();
  const hash = text.indexOf("#");
  let token = text;
  if (hash >= 0) {
    token = text.slice(hash + 1);
    const page = text.slice(0, hash);
    if (page !== "" && !isAlbumPage(page)) throw invalid();
  }
  token = token.trim().replace(/^\/+|\/+$/g, "");
  if (!TOKEN.test(token)) throw invalid();
  if (![...partitionDigits(token)].every((char) => ALPHABET.includes(char)))
    throw invalid();
  return token;
}

/**
 * The sharedstreams host the album is asked on first.
 *
 * @param {string} token a token from parseAlbumToken
 * @returns {string}
 */
export function partitionHost(token) {
  let partition = 0;
  for (const char of partitionDigits(token))
    partition = partition * 62 + ALPHABET.indexOf(char);
  return `p${String(partition).padStart(2, "0")}-sharedstreams.icloud.com`;
}

/** @param {string} token */
function partitionDigits(token) {
  return token[0] === "A" ? token.slice(1, 2) : token.slice(1, 3);
}

/** @param {string} page the part of a link before "#" */
function isAlbumPage(page) {
  let link;
  try {
    link = new URL(page);
  } catch {
    return false;
  }
  return (
    (link.protocol === "https:" || link.protocol === "http:") &&
    /^(www\.)?icloud\.com$/i.test(link.hostname) &&
    link.username === "" &&
    link.password === "" &&
    link.pathname.startsWith("/sharedalbum")
  );
}

/** @param {unknown} value */
function toInt(value) {
  const number =
    typeof value === "number"
      ? value
      : Number.parseInt(String(value ?? ""), 10);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

/** @param {Record<string, unknown>} item @returns {number|null} epoch ms */
function createdAt(item) {
  for (const stamp of [item.dateCreated, item.batchDateCreated]) {
    if (typeof stamp !== "string" || stamp === "") continue;
    const ms = Date.parse(stamp);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * The item's derivatives that have a checksum, largest area first; equal
 * areas keep the album's order (the script takes the first of those).
 *
 * @param {Record<string, unknown>} item
 * @returns {Derivative[]}
 */
function candidatesOf(item) {
  if (!isObject(item.derivatives)) return [];
  /** @type {Derivative[]} */
  const list = [];
  for (const derivative of Object.values(item.derivatives)) {
    if (!isObject(derivative)) continue;
    const { checksum } = derivative;
    if (typeof checksum !== "string" || checksum === "") continue;
    list.push({
      checksum,
      width: toInt(derivative.width),
      height: toInt(derivative.height),
    });
  }
  return list.sort((a, b) => b.width * b.height - a.width * a.height);
}

/** @param {unknown} url @returns {import("./album-source.js").Source|null} */
export function sharedstreams(url) {
  let token;
  try {
    token = parseAlbumToken(url);
  } catch {
    return null;
  }
  return {
    source: "sharedstreams",
    label: "iCloud (legacy)",
    token,
    identity: token,
    url: `https://www.icloud.com/sharedalbum/#${token}`,
    list: (transport) => list(transport, token),
  };
}

/** @param {Transport} transport @param {string} token @returns {Promise<import("./album-source.js").Listing>} */
async function list(transport, token) {
  /** @param {string} host @param {string} endpoint @param {unknown} payload */
  const post = (host, endpoint, payload) =>
    transport.post(
      `${transport.originFor(host)}/${token}/sharedstreams/${endpoint}`,
      HEADERS,
      payload,
    );
  let host = partitionHost(token);
  for (let hop = 0; hop < HOSTS; hop++) {
    const { status, body } = await post(host, "webstream", {
      streamCtag: null,
    });
    if (status === 330) {
      const next = body["X-Apple-MMe-Host"];
      if (typeof next !== "string" || !HOST.test(next))
        throw new SyncError("album listing moved to an unusable host");
      host = next;
      continue;
    }
    if (status !== 200) {
      const hint =
        status === 401 || status === 403 || status === 404
          ? " (is the album shared as a public website?)"
          : "";
      throw new SyncError(`album listing answered HTTP ${status}${hint}`);
    }
    if (!Array.isArray(body.photos))
      throw new SyncError("album listing has no photo list");
    return {
      items: body.photos.map((item) => {
        if (!isObject(item)) return null;
        if (item.mediaAssetType === "video") return "video";
        if (typeof item.photoGuid !== "string") return null;
        return {
          guid: item.photoGuid,
          candidates: candidatesOf(item),
          created: createdAt(item),
        };
      }),
      async downloadUrls(guids) {
        const links = new Map();
        const answer = await post(host, "webasseturls", { photoGuids: guids });
        if (answer.status !== 200 || !isObject(answer.body.items)) {
          transport.warn(`HTTP ${answer.status}`);
          return links;
        }
        for (const [checksum, link] of Object.entries(answer.body.items)) {
          if (!isObject(link)) continue;
          const { url_location: location, url_path: path } = link;
          if (typeof location !== "string" || !HOST.test(location)) continue;
          if (
            typeof path !== "string" ||
            !path.startsWith("/") ||
            /\s/.test(path)
          )
            continue;
          links.set(checksum, transport.originFor(location) + path);
        }
        return links;
      },
    };
  }
  throw new SyncError("album listing kept moving to other hosts");
}
