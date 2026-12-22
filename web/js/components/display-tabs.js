/**
 * Component: the tabs of a display's page (PIXD-138, PIXD-205). A pixel
 * display's pane (pages/device.js) and a photo frame's (pages/displays.js)
 * have the same ones, so they are written once.
 *
 *   Content    what it shows (a frame: and the options of that)
 *   Settings   the options of the scene a pixel display shows (PIXD-211)
 *   Display    what the display is: its name, its room, its picture
 *   Advanced   how it runs, what overrides it, and help when it does not
 *
 * The addresses keep their first names (settings is Display), so a saved link
 * still opens its tab; Settings is "scene".
 *
 * Owner: UI worker.
 */

import { displayHash } from "../view/displays-model.js";

export const TABS = /** @type {const} */ ([
  ["shows", "Content"],
  ["scene", "Settings"],
  ["settings", "Display"],
  ["advanced", "Advanced"],
]);

/** @param {"shows"|"scene"|"settings"|"advanced"} tab the one that is open @param {string} id the display's id (displays-model.js) @returns {string} the tab bar */
export function tabsHtml(tab, id) {
  return `<div class="adm-tabs" role="tablist" aria-label="Sections">${TABS.filter(([key]) => key !== "scene" || !id.startsWith("~")).map(
    ([key, label]) => `<a class="adm-tab" role="tab" href="${displayHash(id, key)}" aria-selected="${key === tab}" data-tab="${key}"${key === tab ? "" : ' tabindex="-1"'}>${label}</a>`,
  ).join("")}</div>`;
}
