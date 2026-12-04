/**
 * Page: Photos (PIXD-148; the navigation Displays · Photos · System,
 * Markus's choice of 2026-12-04, PIXD-147). The photo album the frames
 * show: its link, its sync, the newest photos and the photos left out of
 * the frames, with Show again. It was the Display Admin's House row.
 *
 * The page is a slot for the frames part (web/frames/frames.js), which seats
 * itself into `[data-wall-frames]` when the route changes and shows only its
 * album card, opened, where the slot says `[data-album-page]`. This module
 * asks for nothing and keeps no state of its own.
 *
 * Owner: UI worker.
 */

/** @type {HTMLElement|null} */
let root = null;

export const page = {
  /** @param {HTMLElement} target */
  mount(target) {
    root = target;
    root.innerHTML = `<div class="p-photos">
      <div class="head"><h1 tabindex="-1">Photos</h1><span class="sub">The photo album the frames show, and the photos left out of them</span></div>
      <div class="ph-slot" data-wall-frames data-album-page></div>
    </div>`;
  },
  unmount() {
    root = null;
  },
};
