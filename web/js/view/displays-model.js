/**
 * The Display Admin's model (PIXD-138): every display of the house as one
 * kind of thing, from the two places pixdcon keeps them. Pixel displays come
 * from the device store (DeviceView), photo frames from the frames overview
 * (GET /api/v2/frames). Pure functions: no DOM, no requests, so the tests
 * run them in Node (test/frames/admin.test.js).
 *
 * Owner: UI worker.
 */

import { levelOf, powerOf, silent } from "../../frames/battery.js";

/**
 * @typedef {object} DisplayEntry
 * @property {"pixel"|"frame"} kind
 * @property {string} id what the page's address and rows know it by: the device's name, a frame's name after "~" (the two lists may share a name; "~" is in neither's names)
 * @property {string} name the device's or the frame's name
 * @property {string} title what the household calls it
 * @property {string} room "" for none
 * @property {string} badge the hardware, short: "Pixoo64", "TC001", "iPad", "Inkplate"
 * @property {string} hardware the hardware, long, for the pane's header
 * @property {string} content what it shows now, in a few words
 * @property {"pixoo"|"ulanzi"|"pad"|"paper"|"openpaper"} look which object it is drawn as (web/frames/devices.css)
 * @property {number|null} battery percent, null without a battery and while its charge is not known
 * @property {boolean} charging
 * @property {"ok"|"low"|"critical"|"unknown"} [level] a frame's battery: how it stands (battery.js)
 * @property {boolean} [usb] a frame on USB
 */

/** The heading of the group of displays without a room. */
export const NO_ROOM = "No room";

/** @param {any} view a DeviceView @param {(key: string|null|undefined, type: string) => string} sceneName @returns {DisplayEntry} */
export function pixelEntry(view, sceneName) {
  const pixoo = view.type === "pixoo";
  const size = view.size?.width && view.size?.height ? view.size : pixoo ? { width: 64, height: 64 } : { width: 32, height: 8 };
  return {
    kind: "pixel",
    id: view.name,
    name: view.name,
    title: view.displayName || view.name,
    room: typeof view.room === "string" ? view.room.trim() : "",
    badge: pixoo ? "Pixoo64" : "TC001",
    hardware: `${pixoo ? "Divoom Pixoo64" : "Ulanzi TC001"} · ${size.width}×${size.height} RGB LED`,
    content: sceneName(view.desired?.scene?.scene ?? null, view.type),
    look: pixoo ? "pixoo" : "ulanzi",
    battery: null,
    charging: false,
  };
}

/** @param {any} frame a frame of GET /api/v2/frames @returns {DisplayEntry} */
export function frameEntry(frame) {
  const paper = Array.isArray(frame.capabilities) && frame.capabilities.includes("images");
  // Its charge as pixdcon reckons it (`power`, PIXD-219: an OpenPaper frame's too), else as the frame itself says.
  const power = powerOf(frame);
  const pct = Number(power?.percent ?? NaN);
  return {
    kind: "frame",
    id: `~${frame.name}`,
    name: frame.name,
    title: frame.displayName || frame.name,
    room: typeof frame.room === "string" ? frame.room.trim() : "",
    badge: frame.type === "openpaper" ? "OpenPaper L" : paper ? "Inkplate" : "iPad",
    hardware: frame.type === "openpaper" ? "OpenPaper L · 1200×1600 colour e-paper, Spectra 6" : paper ? "Inkplate 6 · 800×600 e-paper, 8 greys" : "iPad mini 4 · 2048×1536 colour LCD, touch",
    content: "Photos",
    look: frame.type === "openpaper" ? "openpaper" : paper ? "paper" : "pad",
    battery: Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : null,
    // (A frame that was not heard of for days: that it charged or was on USB is how it was then, not now.)
    charging: power?.charging === true && !silent(power),
    level: levelOf(power),
    usb: power?.usb === true && !silent(power),
  };
}

/**
 * How a frame hangs, in degrees: what its drawing turns by. The same rule as
 * its card's (frames.js paintDevice): an OpenPaper on Auto as its sensor
 * says, the others as they are set; an iPad that says nothing hangs across.
 *
 * @param {any} frame a frame of GET /api/v2/frames @returns {0|90|180|270}
 */
export function turnOf(frame) {
  const turn = frame.type === "openpaper" && frame.effectiveOrientation?.buffer != null ? frame.effectiveOrientation.buffer : Number(frame.settings?.orientation);
  if (turn === 0 || turn === 90 || turn === 180 || turn === 270) return turn;
  return Array.isArray(frame.capabilities) && frame.capabilities.includes("images") ? 0 : 90;
}

/**
 * Every display, in rooms: the rooms by name (German, as the household
 * names them; compared the way a person reads them), the displays of a room
 * by title, the displays without a room last.
 *
 * @param {DisplayEntry[]} entries
 * @returns {Array<{room: string, entries: DisplayEntry[]}>} room "" is the group without a room
 */
export function byRoom(entries) {
  const order = new Intl.Collator("de", { sensitivity: "base", numeric: true });
  /** @type {Map<string, DisplayEntry[]>} */
  const groups = new Map();
  for (const entry of entries) {
    const list = groups.get(entry.room) ?? [];
    list.push(entry);
    groups.set(entry.room, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : order.compare(a, b)))
    .map(([room, list]) => ({ room, entries: list.sort((x, y) => order.compare(x.title, y.title) || order.compare(x.id, y.id)) }));
}

/**
 * How well a choice fits a pixel display. Marked, never blocked (Markus,
 * 2026-12-03): the list offers what pixdcon can run on the display, and says
 * for what each one was made.
 *
 * @param {{key: string, deviceType?: string|null}|null} scene the scene's meta, null for a built-in mode or None
 * @param {string} choice the choice's key: a scene, "builtin:<mode>" or ""
 * @param {{type: string, size?: {width: number, height: number}}} view
 * @returns {{level: 0|1|2|3, text: string}} level: bars to light, 3 = made for it
 */
export function fitOf(scene, choice, view) {
  if (choice === "") return { level: 0, text: "" };
  if (choice.startsWith("builtin:")) return { level: 3, text: "The display's own" };
  const size = view.size?.width && view.size?.height ? view.size : view.type === "pixoo" ? { width: 64, height: 64 } : { width: 32, height: 8 };
  const at = `${size.width}×${size.height}`;
  if (!scene) return { level: 1, text: "Not in config.json" };
  if (!scene.deviceType) return { level: 2, text: "Draws at any size" };
  if (scene.deviceType === view.type) return { level: 3, text: `Made for ${at}` };
  const made = scene.deviceType === "pixoo" ? "64×64" : "32×8";
  return { level: 1, text: `Made for ${made}; hard to read at ${at}` };
}

/** @param {string|undefined} tab @param {string} [id] the display's id: a frame ("~…") has no tab "scene" @returns {"shows"|"scene"|"settings"|"advanced"} a known tab, Shows by default */
export function tabOf(tab, id = "") {
  return tab === "settings" || tab === "advanced" || (tab === "scene" && !id.startsWith("~")) ? tab : "shows";
}

/** @param {string} id an entry's id @param {string} [tab] @returns {string} the address of a display (and a tab of it) */
export function displayHash(id, tab) {
  const t = tabOf(tab, id);
  return `#/displays/${encodeURIComponent(id)}${t === "shows" ? "" : `/${t}`}`;
}

/**
 * The choices of a pixel display's Shows: every registered scene (a scene's
 * device type is a filter of the old pages only; pixdcon runs any scene on
 * any display, and the fit mark says how it suits), the display's own
 * built-in modes, and nothing. The scene it shows is in the list even when
 * it is not registered.
 *
 * @param {{scenes?: any[], builtins?: Record<string, any[]>}} state
 * @param {{type: string, desired?: any}} view
 * @returns {{value: string, items: Array<{value: string, label: string, kind: "scene"|"builtin"|"none", meta: any}>}}
 */
export function showChoices(state, view) {
  const showing = view.desired?.scene?.scene ?? "";
  /** @type {Array<{value: string, label: string, kind: "scene"|"builtin"|"none", meta: any}>} */
  const items = (state.scenes ?? []).map((scene) => ({
    value: scene.key,
    label: `${scene.pretty_name || scene.name || scene.key}${scene.status === "broken" ? " (broken)" : ""}`,
    kind: "scene",
    meta: scene,
  }));
  // Made for this display first, then any size, then the other size; the order of the registry within each.
  const rank = (/** @type {any} */ meta) => (meta.deviceType === view.type ? 0 : !meta.deviceType ? 1 : 2);
  items.sort((a, b) => rank(a.meta) - rank(b.meta));
  for (const mode of state.builtins?.[view.type] ?? []) items.push({ value: mode.key, label: mode.label, kind: "builtin", meta: null });
  if (showing && !items.some((item) => item.value === showing)) items.push({ value: showing, label: `${showing} (not in config.json)`, kind: "scene", meta: null });
  items.push({ value: "", label: "Nothing", kind: "none", meta: null });
  return { value: showing, items };
}
