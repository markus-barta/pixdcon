/** Public Photos shared collections (photos3 2646Build24). All capabilities
 * are local to one listing. Never put a signed URL or a CloudKit reason in
 * an exception, log, index or source config. */
import { createHash } from "node:crypto";
import { ExpiredAccess, isObject, SyncError } from "./album-source.js";

/** @typedef {import("./album-source.js").Transport} Transport */
/** @typedef {import("./album-source.js").Item} Item */
/** @typedef {Record<string,unknown>} Row */

const CONTAINER = "com.apple.photos.cloud";
const ROOT = `/database/1/${CONTAINER}/production`;
const HOST = "ckdatabasews.icloud.com";
const LOGIN_HINT =
  "Album verlangt Anmeldung – in den Freigabeoptionen ‚Alle mit dem Link‘ wählen";
const SLOTS = ["JPEGFull", "Original", "JPEGLarge", "JPEGMed", "JPEGThumb"];
// Leave filenames, location, faces and companion movies out of the response.
const DESIRED_KEYS = [
  "masterRef",
  "dataClassType",
  "assetDate",
  "assetDateEnc",
  "addedDate",
  "originalCreationDate",
  "originalCreationDateEnc",
  ...SLOTS.flatMap((slot) => [
    ...["Width", "Height", "FileType", "Res"].map((key) => "res" + slot + key),
    `dynamic_res${slot}ResScaledTemplate`,
  ]),
];
const HEADERS = {
  "Content-Type": "text/plain",
  Origin: "https://photos.icloud.com",
  "User-Agent": "Mozilla/5.0",
};

/** @param {unknown} url @returns {import("./album-source.js").Source|null} */
export function photosSharedAlbum(url) {
  if (typeof url !== "string" || !URL.canParse(url.trim())) return null;
  const link = new URL(url.trim());
  if (link.origin !== HEADERS.Origin || link.username || link.password)
    return null;
  const token = /^\/shared\/album\/([A-Za-z0-9_-]{10,128})\/?$/.exec(
    link.pathname,
  )?.[1];
  if (!token) return null;
  return {
    source: "photos-shared-album",
    label: "iCloud (2026ff)",
    token,
    url: `${link.origin}/shared/album/${token}`,
    identity: `photos-shared-album:${token}`,
    stageReplacement: true,
    verifyDecode: true,
    signedRequests: true,
    list: (transport) => list(transport, token),
  };
}

/** @param {unknown} code @param {boolean} [resolving] */
function failure(code, resolving = false) {
  if (code === "AUTHENTICATION_REQUIRED" || code === "ACCESS_DENIED")
    return resolving
      ? new SyncError(LOGIN_HINT)
      : new ExpiredAccess(LOGIN_HINT);
  // Invite-only shares can look exactly like a missing link to anonymous callers.
  if (code === "NOT_FOUND")
    return new SyncError(
      resolving
        ? `${LOGIN_HINT} (NOT_FOUND). Auch den Link prüfen.`
        : "iCloud could not find this album (NOT_FOUND). Check its public link.",
    );
  if (code === "THROTTLED")
    return new SyncError("iCloud rate limit reached. Try again later.");
  return new SyncError(
    "iCloud could not read this shared album. Check that the link is public.",
  );
}

/** @param {Transport} transport @param {string} token @returns {Promise<import("./album-source.js").Listing>} */
async function list(transport, token) {
  const params = new URLSearchParams({
    remapEnums: "true",
    getCurrentSyncToken: "true",
    sharing_url_key: token,
  });
  /** @param {string} path @param {Row} payload */
  async function request(path, payload) {
    let answer;
    try {
      answer = await transport.post(
        `${transport.originFor(HOST)}${ROOT}/${path}?${params}`,
        HEADERS,
        payload,
      );
    } catch (error) {
      if (
        error instanceof SyncError &&
        /^(timeout after \d+ ms|HTTP \d{3})$/.test(error.message)
      )
        throw error;
      throw new SyncError("iCloud album request failed");
    }
    const { status, body } = answer;
    const resolving = path === "public/records/resolve";
    if (ExpiredAccess.matches(status))
      throw new ExpiredAccess(`${LOGIN_HINT} (HTTP ${status})`);
    if (status === 429) throw failure("THROTTLED");
    if (status !== 200)
      throw new SyncError(
        `iCloud album answered HTTP ${status}. Check its public link or try again later.`,
      );
    if (body.serverErrorCode) throw failure(body.serverErrorCode, resolving);
    return body;
  }
  const { results } = await request("public/records/resolve", {
    shortGUIDs: [{ value: token }],
  });
  const result =
    Array.isArray(results) && results.length === 1 ? results[0] : null;
  if (!isObject(result)) throw failure(null);
  if (result.serverErrorCode) throw failure(result.serverErrorCode, true);
  if (
    result.requireAppleLogin ||
    result.minimallyResolved ||
    !result.anonymousPublicAccess
  )
    throw new SyncError(LOGIN_HINT);
  const {
    containerIdentifier,
    zoneID,
    databaseScope,
    anonymousPublicAccess: access,
  } = result;
  const scope =
    typeof databaseScope === "string" ? databaseScope.toLowerCase() : "";
  if (
    containerIdentifier !== CONTAINER ||
    !isObject(zoneID) ||
    typeof zoneID.zoneName !== "string" ||
    !zoneID.zoneName.startsWith("SharedCollection") ||
    !["shared", "public", "private"].includes(scope)
  )
    throw failure(null);
  if (
    !isObject(access) ||
    typeof access.token !== "string" ||
    !access.token ||
    typeof access.databasePartition !== "string"
  )
    throw failure(null);
  // The global endpoint routes the token to its partition. Never send
  // credentials to a host taken from the response, even on a redirect.
  if (
    !/^https:\/\/(?:p\d+-)?ckdatabasews\.icloud\.com(?::443)?\/?$/.test(
      access.databasePartition,
    )
  )
    throw new SyncError("Unexpected iCloud database partition");
  params.set("publicAccessAuthToken", access.token);

  /** @param {string} recordType @param {Row[]} filterBy @param {number} [resultsLimit] */
  async function query(recordType, filterBy, resultsLimit) {
    const { records } = await request(`${scope}/records/query`, {
      zoneID,
      query: { recordType, filterBy },
      resultsLimit,
      desiredKeys: resultsLimit ? DESIRED_KEYS : undefined,
    });
    if (!Array.isArray(records))
      throw new SyncError("Missing iCloud record list");
    for (const record of records) {
      if (!isObject(record) || record.serverErrorCode)
        throw failure(record?.serverErrorCode);
    }
    return /** @type {Row[]} */ (records);
  }

  // Rank counts assets, not the interleaved asset + master records. Bound
  // each response, keep only the fields needed for downloads, fail closed on
  // a truncated/repeated page instead of treating its tail as deletions.
  const counts = await query("HyperionIndexCountLookup", [
    {
      fieldName: "indexCountID",
      comparator: "IN",
      fieldValue: { value: ["CPLAssetByAddedDate"], type: "STRING_LIST" },
    },
  ]);
  const count = field(counts[0], "itemCount");
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > 100_000
  )
    throw new SyncError("Invalid iCloud album count");
  /** @type {Item[]} */
  const items = [];
  const seen = new Set();
  /** @type {Map<string,string>} */
  const links = new Map();
  while (items.length < count) {
    const records = await query(
      "CPLAssetAndMasterByAddedDate",
      [
        {
          fieldName: "direction",
          comparator: "EQUALS",
          fieldValue: { value: "ASCENDING", type: "STRING" },
        },
        {
          fieldName: "startRank",
          comparator: "EQUALS",
          fieldValue: { value: items.length, type: "INT64" },
        },
      ],
      50,
    );
    const masters = new Map(
      records
        .filter((r) => r.recordType === "CPLMaster")
        .map((r) => [r.recordName, r]),
    );
    const assets = records.filter((r) => r.recordType === "CPLAsset");
    if (!assets.length || items.length + assets.length > count)
      throw new SyncError("Incomplete iCloud album listing");
    for (const asset of assets) {
      const name = asset.recordName;
      if (typeof name !== "string" || !name || seen.has(name))
        throw new SyncError("Missing or repeated iCloud asset ID");
      seen.add(name);
      const ref = field(asset, "masterRef");
      const master = isObject(ref) ? masters.get(ref.recordName) : undefined;
      if (!master)
        throw new SyncError("Incomplete iCloud asset and master pair");
      items.push(photo(name, asset, master, links, transport));
    }
  }
  return { items, downloadUrls: async () => links };
}

/** @param {Row|undefined} record @param {string} key */
function field(record, key) {
  const fields = key.startsWith("dynamic_")
    ? record?.pluginFields
    : record?.fields;
  const entry = isObject(fields) ? fields[key] : undefined;
  return isObject(entry) ? entry.value : undefined;
}

/** @param {string} name @param {Row} asset @param {Row} master @param {Map<string,string>} links @param {Transport} transport @returns {Item} */
function photo(name, asset, master, links, transport) {
  const kind = field(master, "dataClassType");
  if (kind === 2) return "video";
  if (kind !== 1) return null;
  const stamp =
    field(asset, "assetDateEnc") ??
    field(asset, "assetDate") ??
    field(master, "originalCreationDateEnc") ??
    field(master, "originalCreationDate") ??
    field(asset, "addedDate");
  const created =
    typeof stamp === "number" && Number.isFinite(new Date(stamp).getTime())
      ? stamp
      : null;
  // Record names may be case-sensitive, contain underscores or end in a
  // type suffix. Frame IDs must survive case folding and dash removal.
  const guid = createHash("sha256")
    .update("CPLAsset:")
    .update(name)
    .digest("hex")
    .slice(0, 32)
    .toUpperCase();
  /** @type {import("./album-source.js").Derivative[]} */
  const candidates = [];
  for (const record of [asset, master]) {
    for (const slot of SLOTS) {
      const prefix = "res" + slot;
      const type = field(record, prefix + "FileType");
      const width = field(record, prefix + "Width");
      const height = field(record, prefix + "Height");
      if (
        typeof width !== "number" ||
        typeof height !== "number" ||
        width <= 0 ||
        height <= 0
      )
        continue;
      const raw = field(record, prefix + "Res");
      const template = field(record, `dynamic_${prefix}ResScaledTemplate`);
      const native =
        type === "public.jpeg" ||
        type === "public.png" ||
        (!type && slot !== "Original");
      const direct = native && isObject(raw) ? raw.downloadURL : null;
      const value = direct ?? template;
      if (typeof value !== "string") continue;
      const path = value
        .replaceAll(
          "${f}",
          direct && type === "public.png" ? "photo.png" : "photo.jpg",
        )
        .replaceAll("${m}", String(Math.min(4096, Math.max(width, height))));
      if (!URL.canParse(path)) continue;
      const url = new URL(path);
      if (
        url.protocol !== "https:" ||
        url.port ||
        url.username ||
        url.password ||
        !url.hostname.endsWith(".icloud-content.com")
      )
        continue;
      const checksum = `${guid}:${record.recordType}:${slot}`;
      links.set(
        checksum,
        transport.originFor(url.hostname) + url.pathname + url.search,
      );
      candidates.push({ checksum, width, height });
    }
    // An edited asset takes precedence over its unedited master.
    if (candidates.length) break;
  }
  candidates.sort((a, b) => b.width * b.height - a.width * a.height);
  return { guid, created, candidates };
}
