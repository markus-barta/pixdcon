/**
 * Page: Photos (PIXD-148; the navigation Displays · Photos · System,
 * Markus's choice of 2026-12-04, PIXD-147). The photo album the frames
 * show: its link and its sync in one line beside the title, and under it the
 * gallery with every photo, where everything about photos is done (PIXD-212).
 *
 * The page is a slot for the frames part (web/frames/frames.js), which seats
 * itself into `[data-wall-frames]` when the route changes and shows its album
 * and its gallery where the slot says `[data-album-page]`; the attribute's
 * value is the frame the gallery opens for ("" for all: #/photos). This
 * module asks for nothing and keeps no state of its own.
 *
 * Owner: UI worker.
 */

/** @type {HTMLElement|null} */
let slot = null;

export const page = {
  /** @param {HTMLElement} target @param {Record<string, string>} [params] `frame`: a frame's name */
  mount(target, params = {}) {
    target.innerHTML = `<div class="p-photos">
      <div class="head"><h1 tabindex="-1">Photos</h1></div>
      <div class="ph-slot" data-wall-frames></div>
    </div>`;
    slot = target.querySelector(".ph-slot");
    page.update(params);
  },
  /** @param {Record<string, string>} params */
  update(params) {
    slot?.setAttribute("data-album-page", params.frame ?? "");
  },
  unmount() {
    slot = null;
  },
};
