/* global window, location, document, HTMLElement */
/**
 * Router: hash routes, one page module per route.
 *
 *   #/displays[/<name>[/<tab>]]     pages/displays.js     the Display Admin (PIXD-138): sidebar by room; Content / Settings (scene) / Display (settings) / Advanced (advanced);
 *                                                         another display or tab updates the page in place
 *   #/displays/<name>/recovery                            that display with its Troubleshooting open
 *   #/displays/<name>/enlarged      components/enlarged-preview.js over the page it was opened from
 *   #/photos[/<frame>]              pages/photos.js       Photos (PIXD-148, PIXD-212): the album, its sync, and the gallery of all photos; with a
 *                                                         frame's name that frame is chosen in it
 *   #/system[/<section>]            System (PIXD-149): health (pages/health.js), scenes, overlays and theme (pages/config.js
 *                                   views), config (pages/config-raw.js); a strip under the bar names the sections
 *
 * Old addresses open the place that took over (a bookmark keeps working):
 *   #/devices, #/config/add         Displays
 *   #/devices/<name>                the display; the control page is its tabs now (PIXD-205)
 *   #/devices/<name>/recovery, …/enlarged    the same of #/displays/<name>
 *   #/devices/<name>/edit, #/config/<name>   its Display tab
 *   #/health, #/config, #/config/raw, #/overlays    their sections of System
 *   #/displays/_house               Photos
 *
 * An override (an MQTT overlay) shows on its display's page (pages/overlays.js
 * is mounted there and in System); the frames are a part of Displays (web/frames).
 *
 * Leaving a display ends its settings preview. Focus goes to the page title
 * after a route change.
 *
 * Owner: UI worker.
 */

import { openEnlargedPreview } from "./components/enlarged-preview.js";
import { page as configPage } from "./pages/config.js";
import { page as configRawPage } from "./pages/config-raw.js";
import { page as displaysPage } from "./pages/displays.js";
import { page as healthPage } from "./pages/health.js";
import { page as photosPage } from "./pages/photos.js";

/**
 * @typedef {object} Page
 * @property {(root: HTMLElement, params: Record<string, string>) => void} mount
 * @property {() => void} unmount
 * @property {(params: Record<string, string>) => void} [update] the same page with other params, without a new mount (Display Admin)
 */

/**
 * @param {string} hash
 * @returns {{route: string, params: Record<string, string>, nav: string, sub?: string}}
 */
export function parseHash(hash) {
  const parts = hash
    .replace(/^#\/?/, "")
    .split("/")
    .filter((part) => part !== "")
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  const [first, second, third] = parts;
  // A display's own addresses, under #/displays and, as they were first, under #/devices. A frame's name ("~…") has none of them.
  if ((first === "devices" || first === "displays") && second && !second.startsWith("~")) {
    if (third === "enlarged") return { route: "enlarged", params: { name: second }, nav: "displays" };
    if (third === "recovery") return { route: "displays", params: { name: second, recovery: "1" }, nav: "displays" };
    if (first === "devices") return { route: "displays", params: { name: second, ...(third === "edit" ? { tab: "settings" } : {}) }, nav: "displays" };
  }
  // System (PIXD-149): its sections, and the old addresses that lead to them.
  if (first === "system" || first === "health" || first === "overlays" || (first === "config" && (second === "raw" || second === undefined))) {
    const section =
      first === "system" ? (SYSTEM_SECTIONS.includes(String(second)) ? String(second) : "health")
      : first === "health" ? "health"
      : first === "overlays" ? "overlays"
      : second === "raw" ? "config"
      : "scenes";
    if (section === "health") return { route: "health", params: {}, nav: "system", sub: "health" };
    if (section === "config") return { route: "config-raw", params: {}, nav: "system", sub: "config" };
    return { route: "config", params: { view: section }, nav: "system", sub: section };
  }
  // What a display's entry in config.json holds is changed in its Display tab; a display is added under the list.
  if (first === "config" && second && second !== "add") return { route: "displays", params: { name: second, tab: "settings" }, nav: "displays" };
  if (first === "photos") return { route: "photos", params: second ? { frame: second } : {}, nav: "photos" };
  if (first === "displays" && second === "_house") return { route: "photos", params: {}, nav: "photos" };
  if (first === "config" && second === "add") return { route: "displays", params: { add: "1" }, nav: "displays" };
  if (first === "displays") return { route: "displays", params: { ...(second ? { name: second } : {}), ...(third ? { tab: third } : {}) }, nav: "displays" };
  // #/devices, an empty or unknown address open Displays.
  return { route: "displays", params: {}, nav: "displays" };
}

/** What the tab is called on the pages of each entry of the top bar. @type {Record<string, string>} */
const TITLES = { displays: "Displays", photos: "Photos", system: "System" };
/** System's sections, in the strip's order. */
const SYSTEM_SECTIONS = ["health", "scenes", "overlays", "config", "theme"];

/** @type {Record<string, Page>} */
const PAGES = {
  config: configPage,
  "config-raw": configRawPage,
  health: healthPage,
  displays: displaysPage,
  photos: photosPage,
};

/**
 * @param {HTMLElement} root the element pages render into
 * @returns {{go: (hash: string) => void, current: () => {route: string, params: Record<string, string>}}}
 */
export function startRouter(root) {
  /** @type {{route: string, params: Record<string, string>}} */
  let current = { route: "", params: {} };
  /** @type {Page|null} */
  let mounted = null;
  /** The route under the enlarged view, to go back to when it closes. */
  let under = "#/displays";
  /** @type {{close: () => void}|null} */
  let enlarged = null;

  /**
   * @param {string} nav the entry of the top bar the page belongs to; the tab's title says it too
   * @param {string} [sub] System's section: the strip under the bar shows it (PIXD-149)
   */
  function markNav(nav, sub) {
    for (const link of document.querySelectorAll("[data-nav]")) {
      if (link.getAttribute("data-nav") === nav) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    for (const strip of document.querySelectorAll("[data-subnav]")) /** @type {HTMLElement} */ (strip).hidden = nav !== "system";
    for (const link of document.querySelectorAll("[data-sub]")) {
      if (nav === "system" && link.getAttribute("data-sub") === sub) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    document.title = Object.hasOwn(TITLES, nav) ? `${TITLES[nav]} · pixdcon` : "pixdcon";
  }

  /**
   * @param {string} route
   * @param {Record<string, string>} params
   */
  function mount(route, params) {
    const same =
      current.route === route &&
      JSON.stringify(current.params) === JSON.stringify(params);
    if (same && mounted) return;
    // Another display or tab of the Display Admin: the page stays, its pane follows.
    if (current.route === route && mounted?.update) {
      current = { route, params };
      mounted.update(params);
      return;
    }
    mounted?.unmount();
    root.replaceChildren();
    mounted = PAGES[route] ?? displaysPage;
    current = { route, params };
    mounted.mount(root, params);
    // The page's heading, for who listens to it: the first one that shows (a narrow window hides the list of displays
    // while one is open). Not when the page put the focus somewhere itself: into a dialog, or a form it opened.
    const active = /** @type {any} */ (document.activeElement);
    if (!active?.closest?.(".scrim") && !(active && active !== root && root.contains(active))) {
      const titles = /** @type {HTMLElement[]} */ ([...root.querySelectorAll('h1, h2[tabindex="-1"]')]);
      (titles.find((title) => title.checkVisibility?.() ?? true) ?? titles[0])?.focus({ preventScroll: true });
    }
    // A form the page opened is where to be: its focus scrolled there.
    if (!(active && root.contains(active) && active.closest?.("form"))) window.scrollTo(0, 0);
  }

  function follow() {
    const { route, params, nav, sub } = parseHash(location.hash);
    markNav(nav, sub);
    if (route === "enlarged") {
      if (!mounted) {
        mount("displays", { name: params.name });
        under = `#/displays/${encodeURIComponent(params.name)}`;
      }
      // An open view steps by itself (Previous, Next, the arrow keys); the
      // address only follows it.
      if (enlarged) return;
      const opener = /** @type {HTMLElement} */ (
        document.activeElement instanceof HTMLElement ? document.activeElement : root
      );
      enlarged = openEnlargedPreview(params.name, opener, {
        onClose: () => {
          enlarged = null;
          if (parseHash(location.hash).route === "enlarged") location.hash = under;
        },
        onStep: (/** @type {string} */ name) => {
          location.replace(`#/displays/${encodeURIComponent(name)}/enlarged`);
        },
      });
      return;
    }
    if (enlarged) {
      const closing = enlarged;
      enlarged = null;
      closing.close();
    }
    under = location.hash || "#/displays";
    mount(route, params);
  }

  window.addEventListener("hashchange", follow);
  follow();
  return {
    go(hash) {
      location.hash = hash;
    },
    current: () => ({ ...current }),
  };
}
