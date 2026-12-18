/**
 * Synthetic response shapes for the Google Fotos and Immich adapters.
 *
 * These are assumptions to verify against a live share (PIXD-189). They are
 * not recordings of a personal album. Ids, keys and hosts are fake.
 *
 * Google first page: an `AF_initDataCallback` whose `data` is `[album]`.
 *   album = [albumId, title, null, items, nextToken | null]
 *   item  = [guid, [lh3Url, width, height], takenUnix | null, null, null, null, [mime]]
 *   takenUnix >= 1e14 is microseconds.
 * Further pages: `)]}'` then a batchexecute array whose string payload is
 * the next album node. RPC id assumed: `snAcKc`. `"SNlM0e"` is the `at` token.
 *
 * Immich 1.106 and later majors (ASSUMPTION, verify live before a password
 * option is offered):
 *   GET /api/server/version → { major, minor, patch }
 *   a password is GET /api/shared-links/me?key=&password= ; the token is
 *   JSON `token` or Set-Cookie `immich_shared_link_token`, then Cookie and
 *   `token` on later calls. Not a POST, and not `x-immich-share-token`.
 *   GET /api/shared-links/me?key=
 *   GET /api/albums/<id>?key=  and, when assets is `{ items, nextPage }`, `page`
 *   GET /api/assets/<id>/original?key=
 *   GET /api/assets/<id>/thumbnail?size=preview&key=
 */

export const GOOGLE_ALBUM = "ALBUMID123456";
export const GOOGLE_KEY = "gauth-pixd189-secret";
export const GOOGLE_AT = "at-token-pixd189-fixture";
export const GOOGLE_NEXT = "NEXTTOKENPAGE2";
export const GOOGLE_TAKEN_MICROS = 1_714_543_200_000_000;

/**
 * @param {unknown[][]} items
 * @param {string | null} next
 */
export function googleAlbum(items, next) {
  return [GOOGLE_ALBUM, "Trip", null, items, next];
}

/**
 * @param {string} guid
 * @param {string} url
 * @param {number} width
 * @param {number} height
 * @param {number | null} taken
 * @param {string} mime
 */
export function googleItem(guid, url, width, height, taken, mime) {
  return [guid, [url, width, height], taken, null, null, null, [mime]];
}

/** @param {unknown} album @param {string} [at] */
export function googlePage(album, at = GOOGLE_AT) {
  return `<!doctype html><html><head><script>AF_initDataCallback({key: 'ds:0', hash: '1', data:${JSON.stringify([album])}, sideChannel: {}});</script><script>"SNlM0e":"${at}"</script></head><body>Google Fotos</body></html>`;
}

/** @param {unknown} album */
export function googleBatch(album) {
  const envelope = [["wrb.fr", "snAcKc", JSON.stringify(album), null, null, null, "generic"]];
  return `)]}'\n${JSON.stringify(envelope)}`;
}

/**
 * Length-prefixed batchexecute chunks. A trailing chunk is not JSON, so a
 * parser that JSON.parses the whole body fails.
 * @param {unknown} album
 */
export function googleBatchChunked(album) {
  const payload = googleBatch(album).replace(/^\)\]\}'\s*/, "");
  const extra = "junk";
  return `)]}'\n\n${String(payload.length)}\n${payload}\n${String(extra.length)}\n${extra}`;
}

export const IMMICH_SHARE = "sharekeypixd189abcd";
export const IMMICH_API_KEY = "immich-api-key-pixd189-secret";

export const IMMICH_VERSION = { major: 1, minor: 132, patch: 3 };

/**
 * @param {Record<string, unknown>} [extra]
 */
export function immichAsset(extra = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    type: "IMAGE",
    originalMimeType: "image/jpeg",
    fileCreatedAt: "2024-05-01T08:00:00.000Z",
    checksum: "checksum-photo-1",
    exifInfo: {
      dateTimeOriginal: "2024-05-01T10:00:00.000Z",
      exifImageWidth: 4000,
      exifImageHeight: 3000,
      fileSizeInByte: 1200,
    },
    ...extra,
  };
}
