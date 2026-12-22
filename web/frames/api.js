/**
 * The frames page's one way to pixdcon's API (PIXD-136). Every call has a
 * deadline that also covers reading the body; a good answer must be a JSON
 * body, so a cut or empty answer is an error and never an empty overview
 * that would clear the page.
 *
 * Owner: frames worker.
 */

/** A load, a change (save, command, pairing, link), and an album sync, which runs as long as the download. */
export const GET_TIMEOUT_MS = 15_000;
export const CHANGE_TIMEOUT_MS = 20_000;
export const SYNC_TIMEOUT_MS = 15 * 60_000;
/** A photo to send (32 MB at most), over a slow Wi-Fi too. */
export const UPLOAD_TIMEOUT_MS = 3 * 60_000;

/**
 * @param {string} method @param {string} path @param {unknown} [body] @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
export async function call(method, path, body, timeoutMs) {
  const get = method === "GET";
  return ask(path, {
    method,
    headers: get ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    body: get ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs ?? (get ? GET_TIMEOUT_MS : CHANGE_TIMEOUT_MS)),
  });
}

/**
 * A file, as its bytes alone: neither its name nor its type goes with it (PIXD-174).
 * @param {string} path @param {Blob} file @param {AbortSignal} stop ends the upload @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
export function upload(path, file, stop, timeoutMs = UPLOAD_TIMEOUT_MS) {
  return ask(path, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/octet-stream" },
    body: file,
    signal: AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]),
  });
}

/** @param {string} path @param {RequestInit} request @returns {Promise<any>} */
async function ask(path, request) {
  const response = await fetch(path, { ...request, cache: "no-store" });
  const text = await response.text();
  /** @type {any} */
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    if (response.ok) throw new Error(text ? "pixdcon's answer was not readable" : "pixdcon's answer was empty");
    throw new Error(`pixdcon answered ${response.status}`);
  }
  if (!response.ok) {
    // The frames API says why in `error`, a sentence; the device API's envelope has it in `error.message`. Anything else: the status.
    const why = typeof answer?.error === "string" ? answer.error : typeof answer?.error?.message === "string" ? answer.error.message : "";
    throw Object.assign(new Error(why || `pixdcon answered ${response.status}`), { refused: response.status, code: typeof answer?.code === "string" ? answer.code : "" });
  }
  if (answer === null || typeof answer !== "object") throw new Error("pixdcon's answer was not readable");
  return answer;
}

/**
 * Did pixdcon answer a call with a refusal? Then nothing of it was carried out. Any other failure (no connection,
 * no answer in time, an answer that was cut) leaves that open: pixdcon may have carried it out (PIXD-200).
 * @param {unknown} error
 */
export function refused(error) {
  return error instanceof Error && typeof (/** @type {any} */ (error).refused) === "number";
}

/** Did a call run out of its time? @param {unknown} error */
export function timedOut(error) {
  return error instanceof Error && error.name === "TimeoutError";
}

/**
 * What the page says when "Sync now" did not come back with a result. Past
 * the page's wait the sync goes on in pixdcon (its progress shows in the
 * overview): that is not a failure.
 * @param {unknown} error
 * @returns {{text: string, tone: "ok"|"bad"}}
 */
export function syncNote(error) {
  if (timedOut(error)) return { text: "The sync is still running in pixdcon; its progress shows above.", tone: "ok" };
  return { text: `The sync could not be started: ${reason(error)}`, tone: "bad" };
}

/** @param {unknown} error */
export function reason(error) {
  if (timedOut(error)) return "pixdcon did not answer in time";
  return error instanceof Error ? error.message : String(error);
}
