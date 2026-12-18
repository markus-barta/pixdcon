/** A source lives for one sync. Only the mirror owns files, timers and retries.
 * @typedef {{checksum:string, width:number, height:number}} Derivative
 * @typedef {{guid:string, candidates:Derivative[], created:number|null}} Wanted
 * @typedef {Wanted | "video" | null} Item
 * @typedef {{status:number, body:Record<string, unknown>}} Answer
 * @typedef {object} Transport
 * @property {(host:string) => string} originFor
 * @property {(url:string, headers:Record<string,string>, payload:unknown) => Promise<Answer>} post
 * @property {(message:string) => void} warn
 * @typedef {object} Listing
 * @property {Item[]} items
 * @property {(guids:string[]) => Promise<Map<string,string>>} downloadUrls keyed by derivative checksum or slot
 * @typedef {object} Source
 * @property {string} source
 * @property {string} label
 * @property {string} url
 * @property {string} token
 * @property {string} identity legacy index hashes must stay stable
 * @property {(transport:Transport) => Promise<Listing>} list
 * @property {boolean} [stageReplacement] Keep the previous mirror until a complete listing and enough valid downloads.
 * @property {boolean} [verifyDecode]
 * @property {boolean} [signedRequests] Never redirect signed requests or log transport exceptions.
 */

export class SyncError extends Error {}

/** Re-list once instead of retrying a rejected signed request verbatim. */
export class ExpiredAccess extends SyncError {
  /** @param {number} status */
  static matches(status) {
    return status === 401 || status === 403 || status === 410;
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
