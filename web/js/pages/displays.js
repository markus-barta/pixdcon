/* global document, location, HTMLElement, HTMLFormElement, HTMLImageElement */
/**
 * Page: Display Admin (PIXD-138, first version). Every display of the house
 * as one kind of thing: a sidebar grouped by room, and a pane for the
 * selected display with three tabs, Content, Display and Advanced. The design
 * Markus approved on 2026-12-03 (Fable round 3, artifact RAJhkySxAQDYK6on37cyFo).
 *
 *   #/displays                  the first display (on a phone: the list)
 *   #/displays/<name>           a display, Content
 *   #/displays/<name>/<tab>     settings (Display) or advanced
 *   #/displays/<name>/recovery  a pixel display with its help open
 *
 * A pixel display's pane is pages/device.js, mounted here for the selected
 * one: its header, its tabs and every control (PIXD-205). Photo frames are the frames
 * part itself (web/frames/frames.js): this page leaves it the slot
 * [data-wall-frames], marks the selected frame's card, and its stylesheet
 * lays that card out as the pane (its device, its commands, its settings by
 * group per tab). So a frame saves, sends and says how it went exactly as
 * on the Devices page. The list of frames comes from the same answer
 * (frames/shared.js); this page asks for nothing about them.
 *
 * Not in this version (later phases of PIXD-138): photos on a pixel display,
 * scenes on a frame, LED nights, Identify, removing a pixel display.
 *
 * Owner: UI worker.
 */

import { addOpenPaper, openPaperPreview, openPaperAddReady, paintOpenPaperAdd } from "../../frames/openpaper.js";
import { tabletStyle } from "../../frames/crop-preview.js";
import { request } from "../api.js";
import { createPixelPreview } from "../components/pixel-preview.js";
import { tabsHtml } from "../components/display-tabs.js";
import { dot, icon, setAttr, setHtml, setStatusLine } from "../dom.js";
import { ago, esc } from "../format.js";
import { forgetIdle, op, start } from "../ops.js";
import { applyAnswer, getState, subscribe } from "../store.js";
import { page as pixelPane } from "./device.js";
import { deviceStatus, pageCondition, previewState, sceneName } from "../view/model.js";
import { NO_ROOM, byRoom, displayHash, frameEntry, pixelEntry, tabOf, turnOf } from "../view/displays-model.js";
import { framesData } from "../../frames/shared.js";
import { rowBatteryHtml } from "../../frames/battery.js";
import { headChipsHtml, presence } from "../../frames/parts.js";

/** Wide enough for the sidebar beside the pane. */
const WIDE = "(min-width: 900px)";
/** @returns {boolean} the sidebar and the pane side by side (a page without matchMedia counts as wide) */
const wide = () => globalThis.matchMedia?.(WIDE)?.matches ?? true;
/** @param {ParentNode} host @returns {Map<string, HTMLElement>} the sidebar's rows by display name */
const rowsOf = (host) => new Map([...host.querySelectorAll(".adm-row")].map((row) => [row.getAttribute("data-id") ?? "", /** @type {HTMLElement} */ (row)]));
/** @type {HTMLElement|null} */
let root = null;
/** @type {(() => void)|null} */
let unsubscribe = null;
/** @type {{name: string, tab: "shows"|"scene"|"settings"|"advanced", recovery: boolean, helped: boolean}} recovery: the address asks for the help of the display; helped: it was opened for this visit of the address, so a display that goes and comes back does not open it again */
let route = { name: "", tab: "shows", recovery: false, helped: false };
/** The page opened before anything it shows was known: its heading takes the focus when it comes, on a narrow window. */
let headless = false;
/** @param {Record<string, string>} params @returns {typeof route} */
const visit = (params) => ({ name: params.name ?? "", tab: tabOf(params.tab, params.name), recovery: params.recovery === "1", helped: false });
/** What the sidebar was built from: its rows are built anew only when it changes. */
let listSig = "";
/** Thumbnails of the pixel displays in the sidebar, by name. @type {Map<string, {preview: ReturnType<typeof createPixelPreview>, frame: any, key: string}>} */
const thumbs = new Map();
/** The pixel display whose pane is mounted, and what of its address it was given. @type {{name: string, tab: string, recovery: boolean}|null} */
let pane = null;
/** A pane is being taken away: what it publishes meanwhile must not mount the next one into the same place. */
let leaving = false;

/**
 * The pane of a pixel display (pages/device.js): another display is another
 * mount, another tab the same one. "" takes it away: leaving ends what its
 * options previewed.
 *
 * @param {string} name
 */
function showPixel(name) {
  // The pane's end can publish to the store at once, and the render that follows comes here again.
  if (leaving) return;
  const host = /** @type {HTMLElement} */ (root?.querySelector(".adm-pixel"));
  if (pane && pane.name !== name) {
    pane = null;
    leaving = true;
    try {
      pixelPane.unmount();
    } finally {
      leaving = false;
    }
  }
  if (!name || (pane && pane.tab === route.tab && pane.recovery === route.recovery)) return;
  const params = { name, tab: route.tab, ...(route.recovery && !route.helped ? { recovery: "1" } : {}) };
  route.helped = true;
  const mounted = pane !== null;
  pane = { name, tab: route.tab, recovery: route.recovery };
  if (mounted) pixelPane.update(params);
  else pixelPane.mount(host, params);
}

/** @returns {import("../view/displays-model.js").DisplayEntry[]} */
function entries() {
  const state = getState();
  const pixels = [...state.devices.values()].map((view) => pixelEntry(view, (key, type) => sceneName(state, key, type)));
  const frames = (framesData()?.clients ?? []).map((/** @type {any} */ frame) => frameEntry(frame));
  return [...pixels, ...frames];
}

/** @param {import("../view/displays-model.js").DisplayEntry[]} list @returns {string} the id of the display to show, "" for the list alone */
function selected(list) {
  if (route.name) return route.name;
  return wide() ? (byRoom(list)[0]?.entries[0]?.id ?? "") : "";
}

/** @param {any} frame @param {number} now @returns {{dot: string, label: string}} */
function frameState(frame, now) {
  const seen = presence(frame, now);
  const held = frame.state?.held;
  const label = frame.state?.screen === "off" ? "Night" : held === "battery" ? "Waiting for charging" : seen.label;
  return { dot: seen.tone === "ok" ? "ok" : seen.tone === "bad" ? "bad" : seen.tone === "warn" ? "warn" : "idle", label };
}

/** @param {import("../view/displays-model.js").DisplayEntry} entry @param {number} now @returns {{dot: string, label: string}} */
function stateOf(entry, now) {
  if (entry.kind === "frame") {
    const frame = (framesData()?.clients ?? []).find((/** @type {any} */ f) => f.name === entry.name);
    return frame ? frameState(frame, now) : { dot: "idle", label: "Unknown" };
  }
  const state = getState();
  const view = state.devices.get(entry.name);
  const status = view ? deviceStatus(view, state) : null;
  return { dot: status?.dot ?? "idle", label: status?.label ?? "Unknown" };
}

/**
 * The address of a frame's picture, "" without one. An Inkplate's says how the frame hangs as well (`h`): the
 * picture it gets is made for that way, or there is none (an overview taken while the frame is turned can say the new
 * way with the old picture's key). An OpenPaper's is the one render it was handed last, which the panel has however
 * it hangs by now. In the same way a smart crop's address says the version of the photo it is for.
 *
 * @param {any} frame @returns {string}
 */
function frameThumb(frame) {
  const hangs = `&h=${turnOf(frame)}`;
  if (frame.type === "openpaper") {
    // The render the frame was handed last (PIXD-219), as its page draws it: its address names that one picture, which
    // is what the panel has however the frame is set or hangs by now.
    return openPaperPreview(frame)?.src ?? "";
  }
  if (Array.isArray(frame.capabilities) && frame.capabilities.includes("images")) {
    // As in its card (frames.js pictureOf): what is on the frame now, the photo pixdcon says it is at. A photo chosen
    // to come is not on it yet (PIXD-219).
    const render = framesData()?.render?.frames?.[frame.name];
    const at = `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?`;
    return `${at}r=${encodeURIComponent(String(render?.showing?.previewKey ?? render?.showing?.id ?? `${Number(frame.settingsRev) || 0}-${String(frame.state?.photo?.id ?? "")}`))}${hangs}`;
  }
  if (frame.smartPreview) return `/api/v2/frames/photos/${encodeURIComponent(frame.smartPreview.guid)}.jpg?source=${encodeURIComponent(frame.smartPreview.source)}`;
  const id = frame.state?.photo?.id;
  return typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id) ? `/api/v2/frames/photos/${encodeURIComponent(id)}.jpg?r=1` : "";
}

/**
 * A frame's picture in the sidebar, by what the page knows of it: shown once it loaded, and never a broken image.
 * While it is not there (not asked for yet, not rendered, pixdcon busy) the row shows the drawn frame alone
 * (devices.css: the panel empty). A picture that could not be had is asked for again after a pause that
 * doubles (8 s to about a minute), and at once when its address changes: a new render has a new one.
 *
 * @param {HTMLImageElement} img the row's picture @param {string} src its address, "" without one @param {number} now
 * @param {boolean} [moved] its turn or crop changed (hangThumb): the picture before it would lie on its side, or in
 *   another photo's crop, so it does not stay; the picture asked for, once there, shows in its new crop at once
 */
export function paintThumb(img, src, now, moved = false) {
  const slot = img.parentElement;
  const state = img.dataset;
  if (state.want !== src) {
    state.want = src;
    state.fails = "0";
    state.retry = "0";
    if (src) img.src = src;
    else img.removeAttribute("src");
    state.pic = src ? "loading" : "none";
  } else if (state.pic === "failed" && now >= Number(state.retry)) {
    state.pic = "loading";
    img.src = `${src}${src.includes("?") ? "&" : "?"}t=${state.fails}`;
  }
  if (moved && state.pic === "loading") state.shown = "0";
  // The picture on screen stays until its successor loaded; one that failed, or none yet, shows nothing of an image.
  img.hidden = state.pic !== "ready" && !(state.pic === "loading" && state.shown === "1");
  if (slot) setAttr(slot, "data-pic", img.hidden ? "none" : "ready");
}

/**
 * A frame's drawing in the sidebar hangs as the frame does (devices.css), its picture cut as the frame cuts it. An
 * e-paper frame's picture is its panel's buffer and turns with the panel; the iPad keeps its photo upright itself, and
 * a smart crop places it (tabletStyle).
 *
 * That geometry, a turn or a crop, belongs to one picture, so a change of it is said to paintThumb, which then does
 * not keep the picture on screen for its successor. A crop's geometry has the size of its photo in it: a whole photo
 * upright and a whole one across are placed by the same style, and either would be stretched in the other's place.
 *
 * @param {HTMLElement} device @param {HTMLElement} img @param {any} frame @param {string} look
 * @returns {boolean} the geometry changed
 */
function hangThumb(device, img, frame, look) {
  const turn = String(turnOf(frame));
  const crop = look === "pad" ? tabletStyle(frame.smartPreview, Number(turn)) : null;
  const geometry = JSON.stringify([look === "pad" ? "" : turn, crop, crop && frame.smartPreview.image]);
  const moved = img.dataset.geometry !== geometry;
  if (moved) img.dataset.geometry = geometry;
  setAttr(device, "data-rot", turn);
  setAttr(img, "style", crop);
  const fit = frame.settings?.fit;
  setAttr(device, "data-fit", look !== "pad" ? null : fit === "smart" || fit === "fit" ? "fit" : "fill");
  return moved;
}

/**
 * A sidebar picture arrived or could not be had: the row is painted for it at once. A picture asked for before the
 * one wanted now can still arrive (it was half loaded): that is not the one, and nothing is said of it (as in
 * frames.js onPicture).
 *
 * @param {Event} event
 */
function onThumb(event) {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !img.hasAttribute("src")) return;
  const failed = event.type === "error";
  if (!img.complete || (!failed && img.currentSrc !== img.src)) return;
  const state = img.dataset;
  state.pic = failed ? "failed" : "ready";
  state.shown = failed ? "0" : "1";
  if (failed) {
    const fails = Number(state.fails) + 1;
    state.fails = String(fails);
    state.retry = String(Date.now() + Math.min(64_000, 8000 * 2 ** (fails - 1)));
  }
  paintThumb(img, state.want ?? "", Date.now());
}

// --- the sidebar ---------------------------------------------------------------

/** @param {import("../view/displays-model.js").DisplayEntry[]} list */
function paintList(list) {
  const host = /** @type {HTMLElement} */ (root?.querySelector(".adm-list"));
  const groups = byRoom(list);
  const sig = JSON.stringify(groups.map((g) => [g.room, g.entries.map((e) => [e.id, e.look, e.title, e.badge])]));
  const rebuilt = sig !== listSig;
  if (rebuilt) {
    listSig = sig;
    for (const thumb of thumbs.values()) thumb.preview.destroy();
    thumbs.clear();
    // The album and the photos left out of the frames are the Photos page's (PIXD-148), not a row here.
    host.innerHTML = groups
      .map(
        (group, gi) => `<section class="adm-group" aria-labelledby="adm-g${gi}">
        <h2 class="adm-room" id="adm-g${gi}">${esc(group.room || NO_ROOM)}</h2>
        <ul class="adm-rows">${group.entries
          .map(
            (e) => `<li><a class="adm-row" href="${displayHash(e.id)}" data-id="${esc(e.id)}">
              <span class="adm-thumb">${e.kind === "frame" ? `<span class="dv" data-kind="${e.look}" data-rot="0"><span class="dv-body"><span class="dv-screen"><img class="dv-img" alt="" decoding="async" hidden></span></span></span>` : `<span class="px" data-look="${e.look}"></span>`}</span>
              <span class="adm-row-t"><span class="adm-row-n">${esc(e.title)}</span><span class="adm-row-s"><span class="adm-badge">${esc(e.badge)}</span><span class="adm-row-c"></span></span></span>
              <span class="adm-row-r"><span class="adm-row-d"></span><span class="adm-row-b num"></span></span>
            </a></li>`,
          )
          .join("")}</ul>
      </section>`,
      )
      .join("");
    const built = rowsOf(host);
    // A picture's load and error do not bubble: each row's own picture says them (paintThumb).
    for (const img of host.querySelectorAll(".adm-thumb img")) {
      img.addEventListener("load", onThumb);
      img.addEventListener("error", onThumb);
    }
    for (const e of list)
      if (e.kind === "pixel") {
        const slot = /** @type {HTMLElement|null} */ (built.get(e.id)?.querySelector(".px") ?? null);
        if (slot) thumbs.set(e.id, { preview: createPixelPreview(slot, { scale: 1, grid: false, box: "css", size: e.look === "pixoo" ? { width: 64, height: 64 } : { width: 32, height: 8 } }), frame: undefined, key: "" });
      }
  }
  const state = getState();
  const now = state.now ?? Date.now();
  const chosen = selected(list);
  setAttr(/** @type {HTMLElement} */ (root?.querySelector(".adm-count")), "data-n", String(list.length));
  setHtml(/** @type {HTMLElement} */ (root?.querySelector(".adm-count")), String(list.length));
  const rows = rowsOf(host);
  for (const e of list) {
    const row = rows.get(e.id);
    if (!row) continue;
    setAttr(row, "aria-current", e.id === chosen ? "page" : null);
    const s = stateOf(e, now);
    setHtml(/** @type {HTMLElement} */ (row.querySelector(".adm-row-c")), esc(e.content));
    // A narrow sidebar (320 px) cuts what it shows with an ellipsis: the whole of it is the tooltip (PIXD-119).
    setAttr(/** @type {HTMLElement} */ (row.querySelector(".adm-row-c")), "title", e.content || null);
    setHtml(/** @type {HTMLElement} */ (row.querySelector(".adm-row-d")), `${dot(s.dot)}<span class="vh">${esc(s.label)}</span>`);
    setAttr(/** @type {HTMLElement} */ (row.querySelector(".adm-row-d")), "title", s.label);
    setHtml(/** @type {HTMLElement} */ (row.querySelector(".adm-row-b")), e.kind === "frame" ? rowBatteryHtml(e) : "");
    if (e.kind === "pixel") {
      const thumb = thumbs.get(e.id);
      const view = state.devices.get(e.name);
      if (thumb && view) drawPreview(thumb, previewState(state, view));
    } else {
      const frame = (framesData()?.clients ?? []).find((/** @type {any} */ f) => f.name === e.name);
      const img = /** @type {HTMLImageElement|null} */ (row.querySelector(".adm-thumb img"));
      const device = /** @type {HTMLElement|null} */ (row.querySelector(".dv"));
      const moved = device && img && frame ? hangThumb(device, img, frame, e.look) : false;
      if (img) paintThumb(img, frame ? frameThumb(frame) : "", Date.now(), moved);
    }
  }
  // The list came or grew above the Add form someone is in (a bookmark of it opens before the list is known).
  const typing = /** @type {any} */ (document.activeElement);
  if (rebuilt && typing?.closest?.(".adm-addf")) typing.scrollIntoView?.({ block: "center" });
}

/** @param {{preview: ReturnType<typeof createPixelPreview>, frame: any, key: string}} slot @param {any} ps previewState */
function drawPreview(slot, ps) {
  const key = `${ps.veil}|${ps.reason}|${ps.spinner}|${ps.builtin}`;
  if (slot.frame === ps.frame && slot.key === key) return;
  slot.frame = ps.frame;
  slot.key = key;
  slot.preview.draw(ps.frame, { veil: ps.veil, reason: ps.reason, spinner: ps.spinner, icon: ps.builtin ? "clock" : null });
}

// --- the pane of a frame ----------------------------------------------------------------

/** @param {string} name */
function paintFrame(name) {
  const slot = /** @type {HTMLElement} */ (root?.querySelector(".adm-fslot"));
  setAttr(slot, "data-admin-tab", route.tab);
  setAttr(slot, "data-admin-frame", name);
  const tabs = /** @type {HTMLElement} */ (slot.querySelector(".adm-ftabs"));
  setHtml(tabs, tabsHtml(route.tab, `~${name}`));
  const answer = framesData();
  const frame = (answer?.clients ?? []).find((/** @type {any} */ f) => f.name === name);
  const entry = frame ? frameEntry(frame) : null;
  setHtml(/** @type {HTMLElement} */ (slot.querySelector(".adm-name")), esc(entry?.title ?? name));
  setHtml(/** @type {HTMLElement} */ (slot.querySelector(".adm-hw")), entry ? `${esc(entry.hardware)} · ${esc(entry.room || NO_ROOM)}` : "");
  const now = getState().now ?? Date.now();
  const chips = /** @type {HTMLElement} */ (slot.querySelector(".adm-chips"));
  // Where the frame is, and its charge with the day it lasts until, which leads to the page's Battery section
  // (PIXD-219). What it shows, what comes next and what waits for it are said once, where its picture is.
  setHtml(chips, frame ? headChipsHtml(frame, now, `${displayHash(`~${name}`)}/battery`) : "");
  // The ages in the chips ("seen 12 s ago"): the frames part fills its own; these are this page's copy.
  for (const span of chips.querySelectorAll("[data-ago]")) {
    const text = ago(Number(span.getAttribute("data-ago")), now);
    if (span.textContent !== text) span.textContent = text;
  }
  for (const card of slot.querySelectorAll(".fx-card")) setAttr(/** @type {HTMLElement} */ (card), "data-admin-on", card.getAttribute("data-frame") === name ? "" : null);
}

// --- painting ----------------------------------------------------------------------------

/** A render runs; one asked for meanwhile runs right after it (Codex round 2 on #79). */
let rendering = false;
let renderAgain = false;

/**
 * Paint the page. Not inside itself: a pane that is mounted or left publishes to the store at once (its options
 * form ends a preview or loads), and a nested paint would mount it a second time; it runs once this one is done.
 */
function render() {
  if (!root) return;
  if (rendering) {
    renderAgain = true;
    return;
  }
  rendering = true;
  try {
    draw();
  } finally {
    rendering = false;
  }
  if (renderAgain) {
    renderAgain = false;
    render();
  }
}

function draw() {
  if (!root) return;
  // What every page says first (pixdcon unreachable, the first load failed, MQTT offline): Displays is the landing page
  // since the Devices page retired, so it says it too (PIXD-151).
  const condition = pageCondition(getState());
  // setStatusLine owns the line's class (sub, sub bad…): the slot is found by its data attribute.
  const condSlot = /** @type {HTMLElement} */ (root.querySelector("[data-cond]"));
  setStatusLine(condSlot, condition);
  setAttr(condSlot, "hidden", condition ? null : "");
  paintAdd();
  const list = entries();
  paintList(list);
  const id = selected(list);
  const entry = list.find((e) => e.id === id) ?? null;
  const state = getState();
  setAttr(/** @type {HTMLElement} */ (root.querySelector(".adm")), "data-view", id ? "pane" : "list");
  const pixel = /** @type {HTMLElement} */ (root.querySelector(".adm-pixel"));
  const fslot = /** @type {HTMLElement} */ (root.querySelector(".adm-fslot"));
  const none = /** @type {HTMLElement} */ (root.querySelector(".adm-none"));
  pixel.hidden = entry?.kind !== "pixel";
  fslot.hidden = entry?.kind !== "frame";
  none.hidden = Boolean(entry);
  showPixel(entry?.kind === "pixel" ? entry.name : "");
  if (!entry) {
    setHtml(none, !state.loaded || framesData() === null ? "Loading the displays…" : id ? `There is no display “${esc(id)}”.` : "Choose a display.");
    return;
  }
  if (entry.kind === "frame") paintFrame(entry.name);
  if (headless) {
    headless = false;
    const heading = /** @type {HTMLElement|undefined} */ ([...root.querySelectorAll("h2.adm-name")].find((each) => !each.closest("[hidden]")));
    if (!document.activeElement || document.activeElement === document.body) heading?.focus({ preventScroll: true });
  }
}

/** The address of the old "Add a display" page: the form open, ready to type. */
function openAdd() {
  const add = /** @type {HTMLDetailsElement|null} */ (root?.querySelector(".adm-add") ?? null);
  if (!add) return;
  add.open = true;
  /** @type {HTMLElement|null} */ (add.querySelector('[name="name"]'))?.focus();
}

// --- what the user does --------------------------------------------------------------------

/** This page's openings, and the edits of its Add form: an add's end clears the form and opens the display only if
 *  neither changed meanwhile (what a person typed since is not wiped; the config page's rule). */
let openings = 0;
let addRevision = 0;

/** A display name config.json takes (config-schema.js NAME). */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** @param {HTMLFormElement} form @returns {boolean} the Add form has a valid name and an address */
function addReady(form) {
  const data = new FormData(form);
  if (data.get("type") === "openpaper") return openPaperAddReady(form);
  return NAME_RE.test(String(data.get("name") ?? "").trim()) && String(data.get("ip") ?? "").trim() !== "";
}

/**
 * Add a display (PIXD-145; it was on Settings and the empty Devices page): POST /api/v2/devices in the slot `add-device`
 * those pages share, so a press on any of them is the same operation. Once added, the admin opens it.
 * @param {HTMLFormElement} form
 */
function addDisplay(form) {
  const data = new FormData(form);
  const name = String(data.get("name") ?? "").trim();
  if (data.get("type") === "openpaper") { void addOpenPaper(form); return; }
  start(
    "add-device",
    async () =>
      applyAnswer(
        await request("POST", "/api/v2/devices", {
          resource: `device:${name}`,
          key: "add-device",
          body: { name, type: data.get("type"), ip: String(data.get("ip") ?? "").trim() },
        }),
      ),
    {
      owns: { opening: () => openings, revision: () => addRevision },
      effects: { done: ["epoch", "opening", "revision"] },
      label: "Adding…",
      done: () => {
        form.reset();
        location.hash = displayHash(name);
      },
      note: () => `Added ${name}. pixdcon saved it to config.json and starts it now. Choose what it shows here.`,
    },
  );
  render();
}

/** The Add form's button and line from its slot: busy, the failure, or what the last add said. */
function paintAdd() {
  const form = /** @type {HTMLFormElement|null} */ (root?.querySelector("form.adm-addf") ?? null);
  if (!form) return;
  // A name config.json does not take says so under the field (Codex P3 on #86), not only by a disabled button.
  const typed = String(new FormData(form).get("name") ?? "").trim();
  const nameInput = /** @type {HTMLElement} */ (form.querySelector('[name="name"]'));
  setAttr(nameInput, "aria-invalid", typed !== "" && !NAME_RE.test(typed) ? "true" : null);
  setAttr(/** @type {HTMLElement} */ (form.querySelector(".adm-add-h")), "data-tone", typed !== "" && !NAME_RE.test(typed) ? "bad" : null);
  const adding = op("add-device");
  const button = /** @type {HTMLButtonElement} */ (form.querySelector('button[type="submit"]'));
  const disabled = adding.busy || !addReady(form);
  if (button.disabled !== disabled) button.disabled = disabled;
  setHtml(button, adding.busy ? `${icon("spinner")}Adding…` : `${icon("plus")}Add`);
  setHtml(
    /** @type {HTMLElement} */ (form.querySelector(".adm-add-s")),
    adding.failure
      ? `${icon("alert")}${esc(adding.failure)}`
      : esc(adding.note ?? "pixdcon saves it to config.json and starts it at once. A photo frame adds itself: it asks to be paired."),
  );
  setAttr(/** @type {HTMLElement} */ (form.querySelector(".adm-add-s")), "data-tone", adding.failure ? "bad" : null);
  paintOpenPaperAdd(form);
}

/** @param {Event} event the Add form sent */
function onSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.classList.contains("adm-addf")) return;
  event.preventDefault();
  if (addReady(form) && !op("add-device").busy) addDisplay(form);
}

/** @param {Event} event typed in the Add form: its button, and a new revision of what it holds */
function onInput(event) {
  if (!(event.target instanceof HTMLElement) || !event.target.closest("form.adm-addf")) return;
  addRevision += 1;
  paintAdd();
}

/** @param {KeyboardEvent} event the arrows walk the sidebar, the tabs and the choices */
function onKeydown(event) {
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target || !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
  const tab = target.closest(".adm-tab");
  const row = target.closest(".adm-row");
  const choice = target.closest(".adm-choice");
  if (choice) {
    // What the display can show: the arrows go from one to the next, around the ends; Enter or space shows it.
    const all = /** @type {HTMLElement[]} */ ([...(choice.closest(".adm-choices")?.querySelectorAll(".adm-choice") ?? [])]);
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : all.length - 1;
    event.preventDefault();
    all[(all.indexOf(/** @type {HTMLElement} */ (choice)) + step) % all.length]?.focus();
  } else if (tab && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    const all = /** @type {HTMLElement[]} */ ([...(tab.parentElement?.querySelectorAll(".adm-tab") ?? [])]);
    const next = all[(all.indexOf(/** @type {HTMLElement} */ (tab)) + (event.key === "ArrowRight" ? 1 : all.length - 1)) % all.length];
    event.preventDefault();
    next?.click();
    next?.focus();
  } else if (row && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    const all = /** @type {HTMLElement[]} */ ([...(root?.querySelectorAll(".adm-row") ?? [])]);
    const next = all[all.indexOf(/** @type {HTMLElement} */ (row)) + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) {
      event.preventDefault();
      next.focus();
    }
  }
}

export const page = {
  /** @param {HTMLElement} target @param {Record<string, string>} params */
  mount(target, params) {
    root = target;
    openings += 1;
    // A fresh opening says nothing of the last one (PIXD-152): the idle outcome of the slot this page shows goes. An
    // operation that runs keeps its slot and says its outcome when it comes. The pane clears its own.
    forgetIdle((key) => key === "add-device");
    route = visit(params);
    listSig = "";
    headless = !wide();
    // The page before left its class on the root it shared.
    root.className = "";
    root.innerHTML = `<div class="adm">
      <p class="sub" data-cond role="status" hidden></p>
      <div class="adm-pairing" data-wall-pairing></div>
      <aside class="adm-side" aria-labelledby="adm-h">
        <div class="adm-side-h"><h1 id="adm-h" tabindex="-1">Displays</h1><span class="adm-count num"></span></div>
        <nav class="adm-list" aria-label="Displays by room"></nav>
        <details class="adm-add">
          <summary class="btn adm-add-b">${icon("plus")}Add a display</summary>
          <form class="adm-addf" aria-label="Add a display">
            <label>Name<input class="input mono" name="name" placeholder="ulanzi-58" autocomplete="off" spellcheck="false" aria-describedby="adm-add-nh"><span class="adm-add-h" id="adm-add-nh">Starts with a letter or digit; then letters, digits, dot, dash or underscore; no spaces; up to 63 characters.</span></label>
            <label>Type<span class="select"><select name="type"><option value="ulanzi">Ulanzi / AWTRIX (32×8)</option><option value="pixoo">Pixoo64 (64×64)</option><option value="openpaper">OpenPaper L (13.3&quot; colour e-paper)</option></select>${icon("down", "")}</span></label>
            <label>Address<input class="input mono" name="ip" placeholder="192.168.1.xx" autocomplete="off" inputmode="decimal" spellcheck="false"></label>
            <div class="op-room-slot"></div>
            <button class="btn primary" type="submit" disabled>${icon("plus")}Add</button>
            <p class="adm-add-s" role="status">pixdcon saves it to config.json and starts it at once. A photo frame adds itself: it asks to be paired.</p>
          </form>
          <div class="adm-credentials"></div>
        </details>
      </aside>
      <section class="adm-pane" aria-label="The selected display">
        <a class="adm-back" href="#/displays">${icon("arrowl")}All displays</a>
        <div class="adm-none" role="status"></div>
        <div class="adm-pixel" hidden></div>
        <div class="adm-fslot" data-wall-frames data-admin-frames hidden>
          <header class="adm-head adm-fhead"><div class="adm-ht"><h2 class="adm-name" tabindex="-1"></h2><p class="adm-hw"></p><div class="p-frames adm-chips" role="group" aria-label="Status"></div></div></header>
          <div class="adm-ftabs"></div>
        </div>
      </section>
    </div>`;
    root.addEventListener("input", onInput);
    root.addEventListener("keydown", onKeydown);
    root.addEventListener("submit", onSubmit);
    unsubscribe = subscribe((state) => state, () => render());
    render();
    if (params.add === "1") openAdd();
  },
  /** The same page for another display or tab: no new page, the pane follows (router.js). @param {Record<string, string>} params */
  update(params) {
    // A tab taken with the keyboard keeps the focus on the tab bar: its links are drawn anew with the pane.
    const onTab = Boolean(/** @type {any} */ (document.activeElement)?.closest?.(".adm-tab"));
    const before = route.name;
    route = visit(params);
    render();
    if (params.add === "1") {
      openAdd();
      return;
    }
    // The help can have opened meanwhile: the focus is in it and stays there.
    if (onTab && !document.activeElement?.closest?.(".scrim"))
      /** @type {HTMLElement|undefined} */ ([...(root?.querySelectorAll('.adm-tab[aria-selected="true"]') ?? [])].find((tab) => !tab.closest("[hidden]")))?.focus();
    const shown = /** @type {HTMLElement|null} */ (root?.querySelector(".adm-pane"));
    // Another display starts at its top; another tab of the same one stays where the tabs are.
    if (shown && route.name !== before && !wide()) shown.scrollIntoView?.({ block: "start" });
  },
  unmount() {
    openings += 1;
    // The router mounts the next page into the same root: this page's listeners leave with it (PIXD-151, the
    // openings probe).
    root?.removeEventListener("input", onInput);
    root?.removeEventListener("keydown", onKeydown);
    root?.removeEventListener("submit", onSubmit);
    unsubscribe?.();
    unsubscribe = null;
    if (pane) {
      pane = null;
      pixelPane.unmount();
    }
    for (const thumb of thumbs.values()) thumb.preview.destroy();
    thumbs.clear();
    root = null;
  },
};
