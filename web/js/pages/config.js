/* global HTMLButtonElement */
/**
 * System's sections Scenes, Overrides and Appearance (the route is still
 * "config"; PIXD-149). `params.view` picks the one that is mounted:
 *  - "scenes": the scene files registered in config.json
 *  - "overlays": the MQTT overlays no display's page shows (pages/overlays.js,
 *    mounted here)
 *  - "theme": the theme of this browser
 *
 * What a display's entry in config.json holds is changed in its Display tab
 * (pages/device.js), a display is added under the list (pages/displays.js),
 * and config.json itself is a section of its own (pages/config-raw.js).
 *
 * Owner: UI worker.
 */

import { op } from "../ops.js";
import { setHtml, setStatusLine } from "../dom.js";
import { clock, esc } from "../format.js";
import { getState, subscribe } from "../store.js";
import { savedTheme, setTheme } from "../theme.js";
import { pageCondition } from "../view/model.js";
import { page as overlaysView } from "./overlays.js";

/** @type {HTMLElement|null} */
let root = null;
/** @type {(() => void)|null} */
let unsubscribe = null;
/** The section that is mounted. @type {"scenes"|"overlays"|"theme"} */
let mounted = "scenes";

/**
 * @param {import("../store.js").ClientState} state
 * @returns {{text: string, cls?: string, icon?: string|null}}
 */
function title(state) {
  const config = state.config ?? {};
  const condition = pageCondition(state);
  if (condition && condition.cls === "bad") return condition;
  if (op("raw-save").busy) return { text: "Saved · reloading…", icon: "spinner" };
  if (config.valid === false)
    return {
      text: `config.json on disk is invalid (since ${clock(config.invalidSince)}) · pixdcon runs the version loaded at ${clock(config.loadedAt)}`,
      cls: "bad",
      icon: "alert",
    };
  const reload = config.reload;
  if (reload && reload.ok === false)
    return { text: `config.json not applied at ${clock(reload.at)}: ${reload.message ?? "the loader failed"}`, cls: "bad", icon: "alert" };
  const count = reload?.devicesRunning ?? state.devices.size;
  return {
    text: `config.json reloaded at ${clock(reload?.at ?? config.loadedAt)} · ${count} ${count === 1 ? "display" : "displays"} running`,
    icon: "check",
  };
}

/**
 * @param {import("../store.js").ClientState} state
 */
function render(state) {
  if (!root) return;
  const q = (/** @type {string} */ selector) =>
    /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (root).querySelector(selector));
  setStatusLine(q(".head .sub"), state.loaded ? title(state) : { text: "Loading…" });
  if (!state.loaded) return;
  if (mounted === "scenes") setHtml(q(".st-body"), (state.scenes ?? []).map(sceneHtml).join(""));
  if (mounted === "theme") {
    const theme = savedTheme();
    for (const button of root.querySelectorAll("#theme-seg button"))
      button.setAttribute("aria-pressed", String(button.getAttribute("value") === theme));
  }
}

/** @param {any} scene @returns {string} its row */
const sceneHtml = (scene) =>
  `<div class="st-row" role="row"><span role="cell" class="mono" style="font-size:12.5px">${esc(scene.key)}</span><span role="cell">${esc(scene.pretty_name || scene.name || scene.key)}${scene.status === "broken" ? ` <span style="color:var(--bad);font-size:12px">· broken: ${esc(scene.error ?? "")}</span>` : ""}</span><span role="cell">${esc(scene.deviceType === "pixoo" ? "Pixoo64" : scene.deviceType === "ulanzi" ? "Ulanzi" : "any")}</span><span role="cell" class="mono t2" style="font-size:12px">${esc(scene.path)}${scene.pathSource && scene.pathSource !== "config" ? ` <span style="color:var(--ovr)">· set by an override</span>` : ""}</span></div>`;

/** @param {Event} event */
function onClick(event) {
  const button = /** @type {HTMLElement} */ (event.target).closest?.("button");
  if (!(button instanceof HTMLButtonElement) || button.disabled || !button.closest("#theme-seg")) return;
  setTheme(/** @type {"system"|"light"|"dark"} */ (button.getAttribute("value") ?? "system"));
  render(getState());
}

/** Each section: its title and what stands under it. @type {Record<typeof mounted, [string, string]>} */
const SECTIONS = {
  scenes: ["Scenes", `
  <section class="sec" aria-labelledby="h-sc">
    <div class="sec-h"><h2 id="h-sc">Scenes</h2><span class="t3">Scene files registered in config.json. A changed file reloads by itself.</span></div>
    <div role="table" aria-labelledby="h-sc">
      <div class="st-head" role="row"><span role="columnheader">Key</span><span role="columnheader">Name</span><span role="columnheader">For</span><span role="columnheader">File</span></div>
      <div class="st-body" role="rowgroup"></div>
    </div>
  </section>`],
  overlays: ["Overrides", `<section data-part="overlays" aria-labelledby="h-ov"></section>`],
  theme: ["Appearance", `
  <section class="sec" aria-labelledby="h-ui">
    <div class="sec-h"><h2 id="h-ui">This browser</h2></div>
    <div class="pref"><span>Theme</span><div class="seg" id="theme-seg" role="group" aria-label="Theme"><button type="button" value="system">System</button><button type="button" value="light">Light</button><button type="button" value="dark">Dark</button></div><span class="t3">Stored in this browser only.</span></div>
  </section>`],
};

/** @type {import("../router.js").Page} */
export const page = {
  mount(target, params) {
    root = target;
    mounted = params.view === "overlays" || params.view === "theme" ? params.view : "scenes";
    root.className = "p-config";
    const [heading, body] = SECTIONS[mounted];
    root.innerHTML = `
  <div class="head"><h1 tabindex="-1">${heading}</h1><span class="sub" role="status"></span></div>${body}`;
    root.addEventListener("click", onClick);
    unsubscribe = subscribe((state) => state, render);
    // The overlays no display's page shows: the config overlays, and the topics pixdcon listens on.
    if (mounted === "overlays") overlaysView.mount(/** @type {HTMLElement} */ (root.querySelector('[data-part="overlays"]')), { rest: "1" });
  },
  unmount() {
    unsubscribe?.();
    unsubscribe = null;
    if (mounted === "overlays") overlaysView.unmount();
    mounted = "scenes";
    root?.removeEventListener("click", onClick);
    root = null;
  },
};
