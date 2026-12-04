/**
 * The last answer of GET /api/v2/frames, for the Display Admin
 * (web/js/pages/displays.js, PIXD-138). The frames part (frames.js) asks for
 * it and puts it here; the admin reads it when it paints. One module
 * instance serves both: the browser loads this URL once. Nothing here asks
 * for anything or waits for anything.
 *
 * Owner: UI worker.
 */

/** @type {any} */
let last = null;

/** @param {any} answer the frames part's newest answer */
export function setFrames(answer) {
  last = answer;
}

/** @returns {any} the newest answer, null before the first */
export function framesData() {
  return last;
}
