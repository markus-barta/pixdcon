/* global document, location, HTMLElement, HTMLFormElement, HTMLImageElement, HTMLInputElement */
/**
 * Page: Display Admin (PIXD-138, first version). Every display of the house
 * as one kind of thing: a sidebar grouped by room, and a pane for the
 * selected display with three tabs, Shows, Settings and Advanced. The design
 * Markus approved on 2026-12-03 (Fable round 3, artifact RAJhkySxAQDYK6on37cyFo).
 *
 *   #/displays                  the first display (on a phone: the list)
 *   #/displays/<name>           a display, Shows
 *   #/displays/<name>/<tab>     settings or advanced
 *
 * Pixel displays are drawn here from the device store, and act through the
 * requests and operation slots the Devices and Device pages use (ops.js):
 * a scene switch here and there share one slot. Photo frames are the frames
 * part itself (web/frames/frames.js): this page leaves it the slot
 * [data-wall-frames], marks the selected frame's card, and its stylesheet
 * lays that card out as the pane (its device, its commands, its settings by
 * group per tab). So a frame saves, sends and says how it went exactly as
 * on the Devices page. The list of frames comes from the same answer
 * (frames/shared.js); this page asks for nothing about them.
 *
 * Not in this version (later phases of PIXD-138): photos on a pixel display,
 * scenes on a frame, LED nights, Identify, removing a pixel display. The
 * full control page of a pixel display stays one link away.
 *
 * Owner: UI worker.
 */

import { addOpenPaper, openPaperPreview, openPaperAddReady, paintOpenPaperAdd } from "../../frames/openpaper.js";
import { tabletStyle } from "../../frames/crop-preview.js";
import { request } from "../api.js";
import { createPixelPreview } from "../components/pixel-preview.js";
import { createSettingsForm, failedEnds, retryEnd } from "../components/settings-form.js";
import { dot, icon, setAttr, setHtml, setStatusLine } from "../dom.js";
import { ago, clock, esc, failureMessage } from "../format.js";
import { deviceSlot, forgetIdle, op, start } from "../ops.js";
import { applyAnswer, getState, subscribe } from "../store.js";
import { getSession } from "../session.js";
import { deviceStatus, pageCondition, previewState, sceneName, showingNow, sizeOf, waitingSettingsLine } from "../view/model.js";
import { NO_ROOM, byRoom, displayHash, fitOf, frameEntry, pixelEntry, showChoices, tabOf, turnOf } from "../view/displays-model.js";
import { framesData } from "../../frames/shared.js";
import { chipsHtml, presence } from "../../frames/parts.js";

/** Wide enough for the sidebar beside the pane. */
const WIDE = "(min-width: 900px)";
/** @returns {boolean} the sidebar and the pane side by side (a page without matchMedia counts as wide) */
const wide = () => globalThis.matchMedia?.(WIDE)?.matches ?? true;
/** @param {ParentNode} host @returns {Map<string, HTMLElement>} the sidebar's rows by display name */
const rowsOf = (host) => new Map([...host.querySelectorAll(".adm-row")].map((row) => [row.getAttribute("data-id") ?? "", /** @type {HTMLElement} */ (row)]));
const TABS = /** @type {const} */ ([
  ["shows", "Shows"],
  ["settings", "Settings"],
  ["advanced", "Advanced"],
]);

/** @type {HTMLElement|null} */
let root = null;
/** @type {(() => void)|null} */
let unsubscribe = null;
/** @type {{name: string, tab: "shows"|"settings"|"advanced"}} */
let route = { name: "", tab: "shows" };
/** What the sidebar was built from: its rows are built anew only when it changes. */
let listSig = "";
/** What the pixel pane was built from. */
let paneSig = "";
/** Thumbnails of the pixel displays in the sidebar, by name. @type {Map<string, {preview: ReturnType<typeof createPixelPreview>, frame: any, key: string}>} */
const thumbs = new Map();
/** The preview in the pane's header. @type {{name: string, preview: ReturnType<typeof createPixelPreview>, frame: any, key: string}|null} */
let head = null;
/**
 * The options of what a pixel display shows, under its Shows (PIXD-141): the control page's settings form, one
 * per display and life while Shows is open. Leaving (another tab, display or life, a frame, the page) ends what
 * it previewed, as leaving the control page does. @type {{sig: string, form: ReturnType<typeof createSettingsForm>}|null}
 */
let opts = null;

/** End the options form's preview and drop the form. */
function closeOpts() {
  if (!opts) return;
  // Taken first: end() can publish to the store at once, and the render that follows may close again (Codex on #79).
  const closing = opts;
  opts = null;
  void closing.form.end();
  closing.form.destroy();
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
 * The address of a frame's picture, "" without one. An e-paper frame's says how the frame hangs as well (`h`): the
 * picture it gets is made for that way, or there is none (an overview taken while the frame is turned can say the new
 * way with the old picture's key). In the same way a smart crop's address says the version of the photo it is for.
 *
 * @param {any} frame @returns {string}
 */
function frameThumb(frame) {
  const hangs = `&h=${turnOf(frame)}`;
  if (frame.type === "openpaper") {
    const preview = openPaperPreview(frame, framesData()?.render?.frames?.[frame.name]);
    return preview ? `${preview.src}${hangs}` : "";
  }
  if (Array.isArray(frame.capabilities) && frame.capabilities.includes("images")) {
    // As in its card (frames.js pictureOf): the photo chosen to come next, else the one pixdcon says it is at.
    const render = framesData()?.render?.frames?.[frame.name];
    const at = `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?`;
    if (typeof render?.next?.guid === "string" && typeof render.next.previewKey === "string") return `${at}photo=${encodeURIComponent(render.next.guid)}&r=${encodeURIComponent(render.next.previewKey)}${hangs}`;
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
  if (sig !== listSig) {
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
    setHtml(/** @type {HTMLElement} */ (row.querySelector(".adm-row-b")), e.battery === null ? "" : `${e.charging ? icon("bolt") : ""}${e.battery} %`);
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
}

/** @param {{preview: ReturnType<typeof createPixelPreview>, frame: any, key: string}} slot @param {any} ps previewState */
function drawPreview(slot, ps) {
  const key = `${ps.veil}|${ps.reason}|${ps.spinner}|${ps.builtin}`;
  if (slot.frame === ps.frame && slot.key === key) return;
  slot.frame = ps.frame;
  slot.key = key;
  slot.preview.draw(ps.frame, { veil: ps.veil, reason: ps.reason, spinner: ps.spinner, icon: ps.builtin ? "clock" : null });
}

// --- the pane of a pixel display ----------------------------------------------------

/** @param {string} id @param {string} label @param {string} hint @param {string} control @param {string} key @returns {string} one settings row, the frames' look */
function rowHtml(id, label, hint, control, key) {
  return `<div class="fs-row adm-srow" data-key="${esc(key)}">
    <div class="fs-k"><label class="fs-label" for="${id}">${esc(label)}</label>${hint ? `<span class="fs-hint">${esc(hint)}</span>` : ""}</div>
    <div class="fs-c">${control}<span class="fs-mark adm-mark" role="status" data-mark="${esc(key)}"></span></div>
  </div>`;
}

/**
 * What overrides the display's choice, from the control page's "Showing now" (showingNow): an automation's scene
 * overlay (MQTT, Home Assistant) with Return to your choice, a display that needs recovery, a config that does
 * not parse. Nothing while the display shows what was chosen.
 * @param {any} view @param {any} state @returns {string}
 */
function nowHtml(view, state) {
  // A preview that did not reach the display is said by the form's own status line ("Not previewed: …"), under it.
  const now = showingNow(state, view);
  const scene = view.desired?.scene ?? {};
  const overlaid = scene.source === "overlay" || scene.source === "blob";
  if (!now.action && !overlaid) return "";
  const src = /** @type {any} */ (now.source);
  const restoring = op(deviceSlot("restore", view));
  let action = "";
  if (now.action?.kind === "return")
    action = `<button class="btn primary" type="button" data-act="return"${now.action.disabled || restoring.busy ? " disabled" : ""}${now.action.title ? ` title="${esc(now.action.title)}"` : ""}>${restoring.busy ? `${icon("spinner")}${esc(restoring.label || "Clearing the overlay…")}` : `${icon("undo")}${esc(now.action.label)}`}</button>`;
  else if (now.action?.kind === "recovery") action = `<a class="btn" href="#/devices/${encodeURIComponent(view.name)}/recovery">${icon("info")}${esc(now.action.label)}</a>`;
  else if (now.action?.kind === "fixconfig") action = `<a class="btn" href="#/config/raw">${icon("file")}Fix config.json</a>`;
  return `<div class="adm-ovr" data-tint="${esc(now.tint || "")}" role="status">
      <p class="adm-ovr-t"><b>${esc(now.label)}</b> ${esc(now.showing.name)}</p>
      <p class="adm-ovr-s">${esc(src.text)}${src.topic ? ` <code>${esc(src.topic)}</code>` : ""}</p>
      <p class="adm-ovr-s">${esc(now.choice.text)}${now.choice.note ? ` · ${esc(now.choice.note)}` : ""}</p>
      <div class="adm-ovr-a">${action}${now.action?.kind === "return" && restoring.failure && !restoring.busy ? `<span class="adm-ovr-f">${esc(`Not cleared: ${restoring.failure}`)}</span>` : ""}</div>
    </div>`;
}

/** @param {any} view @param {any} state @returns {string} the Shows tab: what overrides it, the one thing it shows, chosen from a list with fit marks (its options follow, in their own host) */
function showsHtml(view, state) {
  const choices = showChoices(state, view);
  const slot = op(deviceSlot("scene", view));
  const showing = choices.value;
  const items = choices.items;
  return `${nowHtml(view, state)}<ul class="adm-choices" aria-label="What ${esc(view.displayName || view.name)} shows">${items
    .map((o) => {
      const meta = o.meta;
      const fit = fitOf(meta, o.value, view);
      const now = o.value === showing;
      const busy = slot.busy && slot.value === o.value;
      const about = meta?.description || (o.kind === "builtin" ? "Drawn by the display itself, without pixdcon." : o.kind === "none" ? "Nothing: the display stays as it is." : "");
      return `<li><button class="adm-choice" type="button" data-act="scene" data-scene="${esc(o.value)}" aria-pressed="${now}"${slot.busy ? " disabled" : ""}>
        <span class="adm-choice-t"><b>${esc(o.label)}</b>${now ? `<span class="adm-now">Showing now</span>` : ""}${busy ? `<span class="adm-now">Switching…</span>` : ""}</span>
        ${about ? `<span class="adm-choice-d">${esc(about)}</span>` : ""}
        ${fit.text ? `<span class="adm-fit" data-level="${fit.level}">${esc(fit.text)}<span class="adm-bars" aria-hidden="true"><i></i><i></i><i></i></span></span>` : ""}
      </button></li>`;
    })
    .join("")}</ul>
    <p class="adm-fail" role="alert">${slot.failure ? `${icon("alert")}${esc(slot.failure)}` : ""}</p>`;
}

/** @param {any} view @param {any} state @returns {string} the Settings tab */
function settingsHtml(view, state) {
  const id = "adm-p";
  const life = esc(lifeOf(view));
  const rooms = [...new Set([...state.devices.values()].map((v) => v.room).concat((framesData()?.clients ?? []).map((/** @type {any} */ f) => f.room)).filter(Boolean))].sort();
  const override = view.desired?.brightness?.override;
  const fixed = typeof override === "number";
  return `<div class="p-frames adm-pform"><div class="fs adm-form">
    <fieldset class="fs-g"><legend>Name and room</legend>
      ${rowHtml(`${id}-name`, "Name", "What the household calls it.", `<input class="input" id="${id}-name" data-field="displayName" data-life="${life}" type="text" maxlength="60" autocomplete="off" placeholder="${esc(view.name)}" value="${esc(view.displayName ?? "")}">`, "displayName")}
      ${rowHtml(`${id}-room`, "Room", "The sidebar groups the displays by it.", `<input class="input" id="${id}-room" data-field="room" data-life="${life}" type="text" maxlength="40" autocomplete="off" list="${id}-rooms" placeholder="${NO_ROOM}" value="${esc(view.room ?? "")}"><datalist id="${id}-rooms">${rooms.map((r) => `<option value="${esc(r)}"></option>`).join("")}</datalist>`, "room")}
      ${rowHtml(`${id}-note`, "Note", "Shown only here.", `<input class="input" id="${id}-note" data-field="comment" data-life="${life}" type="text" maxlength="200" autocomplete="off" value="${esc(view.comment ?? "")}">`, "comment")}
    </fieldset>
    <fieldset class="fs-g"><legend>Picture</legend>
      <div class="fs-row adm-srow" data-key="brightness">
        <div class="fs-k"><span class="fs-label" id="${id}-bri-l">Brightness</span><span class="fs-hint">${fixed ? "Fixed at the level below." : "The scene decides, by day and night."}</span></div>
        <div class="fs-c"><div class="ch fs-seg" role="radiogroup" aria-labelledby="${id}-bri-l">
          <label class="ch-o"><input class="vh" type="radio" name="${id}-bri" id="${id}-bri-auto" value="auto" data-act="bri-auto"${fixed ? "" : " checked"}><span>Scene decides</span></label>
          <label class="ch-o"><input class="vh" type="radio" name="${id}-bri" id="${id}-bri-fixed" value="fixed" data-act="bri-fixed"${fixed ? " checked" : ""}><span>Fixed</span></label>
        </div>
        <div class="adm-range"${fixed ? "" : " hidden"}><input class="range" id="${id}-bri" type="range" min="1" max="100" step="1" value="${fixed ? override : 60}" aria-labelledby="${id}-bri-l" data-field="brightness" data-life="${life}"><output class="num" for="${id}-bri">${fixed ? override : 60} %</output></div>
        <span class="fs-mark adm-mark" role="status" data-mark="brightness"></span></div>
      </div>
    </fieldset>
  </div></div>`;
}

/** @param {any} view @param {any} state @returns {string} the Advanced tab */
function advancedHtml(view, state) {
  const now = state.now ?? Date.now();
  const health = view.health ?? {};
  const at = (/** @type {string|null|undefined} */ iso) => (iso ? `${clock(Date.parse(iso))} · ${ago(Date.parse(iso), now)}` : "never");
  const facts = [
    ["Name in pixdcon", view.name],
    ["Hardware", view.type === "pixoo" ? "Divoom Pixoo64 · 64×64" : "Ulanzi TC001 (AWTRIX) · 32×8"],
    ["Address", view.desired?.address?.value ?? "unknown"],
    ["Connection", "pixdcon pushes every frame"],
    ["Driving", view.desired?.output === "shadow" ? `Shadow: ${view.desired?.outputProblem ?? "not driving"}` : "Yes"],
    ["State", `${health.state ?? "unknown"} since ${at(health.since)}`],
    ["Last frame", at(health.lastFrameAt)],
    ["Last contact", at(health.lastContactAt)],
    ["Errors in a row", String(health.consecutiveErrors ?? 0)],
    ["Last error", health.lastError ? `${health.lastError.message} (${at(health.lastError.at)})` : "none"],
    ["Saved in", view.origin === "blob" ? "the MQTT config overlay only" : "config.json"],
  ];
  return `<dl class="facts adm-facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
    <ul class="adm-links">
      <li><a class="btn" href="#/devices/${encodeURIComponent(view.name)}">${icon("grid")}Control page</a></li>
      <li><a class="btn" href="#/devices/${encodeURIComponent(view.name)}/edit">${icon("file")}Edit in config.json</a></li>
      <li><a class="btn" href="#/devices/${encodeURIComponent(view.name)}/recovery">${icon("alert")}Recovery steps</a></li>
    </ul>`;
}

/** @param {"shows"|"settings"|"advanced"} tab @param {string} name @returns {string} the tab bar */
function tabsHtml(tab, name) {
  return `<div class="adm-tabs" role="tablist" aria-label="Sections">${TABS.map(
    ([key, label]) => `<a class="adm-tab" role="tab" href="${displayHash(name, key)}" aria-selected="${key === tab}" data-tab="${key}"${key === tab ? "" : ' tabindex="-1"'}>${label}</a>`,
  ).join("")}</div>`;
}

/** @param {any} view @returns {string} one life of a device: another epoch of pixdcon or another incarnation is another life */
const lifeOf = (view) => `${view.name}@${view.epoch ?? ""}/${Number(view.incarnation ?? 0)}`;

/**
 * A settings preview whose end failed (on leaving Shows, another display, the page): it may still show on the
 * display, so the pane says so with Retry, as the control page's title status line does (Codex on #79).
 * @param {any} view @param {any} state @returns {string}
 */
function endedHtml(view, state) {
  const ended = failedEnds(view)[0];
  if (!ended) return `<p class="adm-fail adm-end-fail" role="alert"></p>`;
  const text = failureMessage(ended.failure, `Settings preview of ${sceneName(state, ended.scene, view.type)} not ended`);
  return `<p class="adm-fail adm-end-fail" role="alert">${icon("alert")}<span>${esc(text)}</span> <button class="btn" type="button" data-act="end-retry" data-scene="${esc(ended.scene)}"${ended.busy ? " disabled" : ""}>${ended.busy ? `${icon("spinner")}Retrying…` : `${icon("reload")}Retry`}</button></p>`;
}

/** @param {any} view @param {any} state */
function paintPixel(view, state) {
  const pane = /** @type {HTMLElement} */ (root?.querySelector(".adm-pixel"));
  const entry = pixelEntry(view, (key, type) => sceneName(state, key, type));
  const status = deviceStatus(view, state);
  // What a settings row's last change did is its slot's (ops.js): busy, or the failure it kept. Name, room and
  // note have a slot each, so a change of one never waits for, or is lost behind, a change of another.
  const bri = op(deviceSlot("brightness", view));
  const rowMarks = ["displayName", "room", "comment"].map((field) => {
    const own = op(deviceSlot(field, view));
    return [field, own.busy ? "Saving…" : own.failure ? `Not saved: ${own.failure}` : "", own.failure ? "bad" : ""];
  });
  rowMarks.push(["brightness", bri.busy ? bri.label : bri.failure ? `Not set: ${bri.failure}` : "", bri.failure ? "bad" : ""]);
  // The pane's frame is built once per life of a display: its preview keeps drawing while the rest follows the
  // store. Another life (a restart of pixdcon, the device removed and added) builds it anew, dropping what was typed.
  if (paneSig !== lifeOf(view) || !pane.querySelector(".adm-head")) {
    paneSig = lifeOf(view);
    closeOpts();
    pane.innerHTML = `<header class="adm-head"><div class="adm-pv px" data-look="${entry.look}"></div><div class="adm-ht"></div></header><div class="adm-tabw"></div><div class="adm-tabp" role="tabpanel"></div><section class="adm-opts settings-host" aria-label="Options of what it shows" hidden></section>`;
    if (head) head.preview.destroy();
    const host = /** @type {HTMLElement} */ (pane.querySelector(".adm-pv"));
    head = { name: view.name, preview: createPixelPreview(host, { scale: view.type === "pixoo" ? 4 : 8, grid: false, box: "css", size: sizeOf(view), label: `What ${entry.title} shows` }), frame: undefined, key: "" };
  }
  const mode = view.desired?.mode?.value ?? "play";
  const modeOp = op(deviceSlot("mode", view));
  const modeBusy = modeOp.busy;
  setHtml(
    /** @type {HTMLElement} */ (pane.querySelector(".adm-ht")),
    `<h2 class="adm-name">${esc(entry.title)}</h2>
      <p class="adm-hw">${esc(entry.hardware)} · ${esc(entry.room || NO_ROOM)}</p>
      <div class="p-frames adm-chips" role="group" aria-label="Status"><span class="chip${status.dot === "warn" || status.dot === "bad" ? ` ${status.dot}` : ""}">${dot(status.dot)}${esc(status.label)}</span><span class="chip">Shows<span class="chip-d">${esc(entry.content)}</span></span></div>
      <div class="adm-acts" role="group" aria-label="Playback">
        <button class="btn ib" type="button" data-act="mode" data-mode="${mode === "play" ? "pause" : "play"}" aria-label="${mode === "play" ? "Pause" : "Play"}" title="${mode === "play" ? "Pause" : "Play"}"${modeBusy ? " disabled" : ""}>${icon(mode === "play" ? "pause" : "play", "")}</button>
        <button class="btn ib" type="button" data-act="mode" data-mode="stop" aria-label="Stop" title="Stop: the display goes blank"${modeBusy || mode === "stop" ? " disabled" : ""}>${icon("stop", "")}</button>
        <a class="btn" href="#/devices/${encodeURIComponent(view.name)}">Control page</a>
      </div>
      <p class="adm-fail adm-mode-fail" role="alert">${modeOp.failure ? `${icon("alert")}${esc(`Not changed: ${modeOp.failure}`)}` : ""}</p>
      ${endedHtml(view, state)}`,
  );
  setHtml(/** @type {HTMLElement} */ (pane.querySelector(".adm-tabw")), tabsHtml(route.tab, view.name));
  // Not while a person is in one of its fields (typing, or holding the slider): what they have stays until they
  // commit it (change); the rows' lines below follow their slots meanwhile.
  const active = /** @type {HTMLElement|null} */ (document.activeElement);
  const panel = /** @type {HTMLElement} */ (pane.querySelector(".adm-tabp"));
  if (!(active instanceof HTMLInputElement && panel.contains(active) && (active.type === "text" || active.type === "range")))
    setHtml(panel, route.tab === "shows" ? showsHtml(view, state) : route.tab === "settings" ? settingsHtml(view, state) : advancedHtml(view, state));
  // A field whose own change is saving takes no other until pixdcon answered: a second one would not be sent.
  for (const field of ["displayName", "room", "comment"]) {
    const input = /** @type {HTMLInputElement|null} */ (panel.querySelector(`input[data-field="${field}"]`));
    const busy = op(deviceSlot(field, view)).busy;
    if (input && input.disabled !== busy) input.disabled = busy;
  }
  // The same for brightness, as on the Devices row: slider and choice are held while a level is being set.
  for (const control of panel.querySelectorAll('[data-field="brightness"], [data-act="bri-auto"], [data-act="bri-fixed"]')) {
    const input = /** @type {HTMLInputElement} */ (control);
    if (input.disabled !== bri.busy) input.disabled = bri.busy;
  }
  if (head) drawPreview(head, previewState(state, view));
  paintOpts(view, state, /** @type {HTMLElement} */ (pane.querySelector(".adm-opts")));
  for (const [key, text, tone] of rowMarks) {
    const slotEl = /** @type {HTMLElement|null} */ (pane.querySelector(`[data-mark="${key}"]`));
    if (slotEl) {
      setHtml(slotEl, esc(text));
      setAttr(slotEl, "data-tone", tone || null);
    }
  }
}

/**
 * The options of what the display shows, under Shows (PIXD-141): the control page's settings form, fed the same
 * way (device.js render): the scene in this life of the display, its SettingsState from the store, and the
 * context lines. Another display, life or tab closes it (closeOpts).
 * @param {any} view @param {any} state @param {HTMLElement} host
 */
function paintOpts(view, state, host) {
  const sig = lifeOf(view);
  if (route.tab !== "shows" || (opts && opts.sig !== sig)) closeOpts();
  if (host.hidden !== (route.tab !== "shows")) host.hidden = route.tab !== "shows";
  if (route.tab !== "shows") return;
  if (!opts)
    opts = {
      sig,
      form: createSettingsForm(host, { device: view.name, session: getSession }),
    };
  const scene = view.desired?.scene?.scene ?? "";
  opts.form.setScene(scene || null, scene ? sceneName(state, scene, view.type) : undefined, {
    epoch: view.epoch ?? null,
    incarnation: Number(view.incarnation ?? 0),
  });
  opts.form.update(state.settings.get(`${view.name}/${scene}`), {
    frozen: state.live.state === "lost",
    mqttConnected: state.mqtt?.state === "connected",
    shadow: view.desired?.output === "shadow",
    configInvalid: state.config?.valid === false,
    overlayOnly: view.origin === "blob",
    waiting: scene ? waitingSettingsLine(state, view.name, scene) : null,
  });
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
  setHtml(chips, frame ? chipsHtml(frame, answer?.render?.frames?.[name], now) : "");
  // The ages in the chips ("seen 12 s ago"): the frames part fills its own; these are this page's copy.
  for (const span of chips.querySelectorAll("[data-ago]")) {
    const text = ago(Number(span.getAttribute("data-ago")), now);
    if (span.textContent !== text) span.textContent = text;
  }
  for (const card of slot.querySelectorAll(".fx-card")) setAttr(/** @type {HTMLElement} */ (card), "data-admin-on", card.getAttribute("data-frame") === name ? "" : null);
}

// --- painting ----------------------------------------------------------------------------

/** A render runs; one asked for meanwhile runs right after it (the Device page's guard, Codex round 2 on #79). */
let rendering = false;
let renderAgain = false;

/**
 * Paint the page. Not inside itself: the options form's cleanup (end, setScene) publishes to the store at once,
 * and a nested paint would build a form in a host about to be replaced, or loop; it runs once this one is done.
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
  // Not a pixel display: its options form (if one was open) ends its preview.
  if (entry?.kind !== "pixel") closeOpts();
  pixel.hidden = entry?.kind !== "pixel";
  fslot.hidden = entry?.kind !== "frame";
  none.hidden = Boolean(entry);
  if (!entry) {
    paneSig = "";
    setHtml(none, !state.loaded || framesData() === null ? "Loading the displays…" : id ? `There is no display “${esc(id)}”.` : "Choose a display.");
    return;
  }
  if (entry.kind === "pixel") {
    const view = state.devices.get(entry.name);
    if (view) paintPixel(view, state);
  } else {
    paneSig = "";
    paintFrame(entry.name);
  }
}

// --- what the user does --------------------------------------------------------------------

/**
 * One change of a pixel display's entry in config.json (name, room, note):
 * PATCH, in the field's own slot of the device's life, so two fields saved
 * one after the other both go.
 *
 * @param {string} name @param {"displayName"|"room"|"comment"} field @param {string} value
 */
function patchDevice(name, field, value) {
  const view = getState().devices.get(name);
  if (!view || (view[field] ?? "") === value) return;
  const key = deviceSlot(field, view);
  start(
    key,
    async () =>
      applyAnswer(
        await request("PATCH", `/api/v2/devices/${encodeURIComponent(name)}`, { resource: `device:${name}`, key, body: { [field]: value } }),
      ),
    { device: name, label: "Saving…", value },
  );
  render();
}

/** @param {string} name @param {string} scene "" for none */
function chooseScene(name, scene) {
  const state = getState();
  const view = state.devices.get(name);
  if (!view || (view.desired?.scene?.scene ?? "") === scene) return;
  const key = deviceSlot("scene", view);
  start(
    key,
    async () =>
      applyAnswer(
        await request("PUT", `/api/v2/devices/${encodeURIComponent(name)}/scene`, { resource: `device:${name}`, key, body: { scene: scene === "" ? null : scene } }),
      ),
    { device: name, label: `Switching to ${sceneName(state, scene, view.type)}…`, value: scene },
  );
  render();
}

/**
 * Return to your choice: clear the automation's scene overlay, in the control page's slot (`restore`), so a
 * press on either page is the same operation. @param {string} name
 */
function returnToChoice(name) {
  const view = getState().devices.get(name);
  if (!view) return;
  const key = deviceSlot("restore", view);
  start(
    key,
    async () =>
      applyAnswer(await request("DELETE", `/api/v2/devices/${encodeURIComponent(name)}/scene-overlay`, { resource: `device:${name}`, key })),
    { device: name, label: "Clearing the overlay…" },
  );
  render();
}

/** This page's openings, and the edits of its Add form: an add's end clears the form and opens the display only if
 *  neither changed meanwhile (what a person typed since is not wiped; the config page's rule). */
let openings = 0;
let addRevision = 0;

/** The device slots the admin shows an outcome of (ops.js deviceSlot keys). */
const ADMIN_SLOT = /^(scene|mode|brightness|restore|displayName|room|comment):/;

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

/** @param {string} name @param {string} mode */
function setMode(name, mode) {
  const view = getState().devices.get(name);
  if (!view) return;
  const key = deviceSlot("mode", view);
  start(
    key,
    async () => applyAnswer(await request("PUT", `/api/v2/devices/${encodeURIComponent(name)}/mode`, { resource: `device:${name}`, key, body: { mode } })),
    { device: name, label: "Changing…", value: mode },
  );
  render();
}

/** @param {string} name @param {number|null} override */
function setBrightness(name, override) {
  const view = getState().devices.get(name);
  if (!view) return;
  const key = deviceSlot("brightness", view);
  start(
    key,
    async () =>
      applyAnswer(
        await request("PUT", `/api/v2/devices/${encodeURIComponent(name)}/brightness`, { resource: `device:${name}`, key, body: { override } }),
      ),
    { device: name, label: override === null ? "Back to the scene…" : `Setting ${override} %…`, value: override },
  );
  render();
}

/** @param {Event} event */
/** @returns {any} the DeviceView of the pixel display the pane shows, null when it shows none */
function shownView() {
  const list = entries();
  const entry = list.find((e) => e.id === selected(list));
  return entry?.kind === "pixel" ? (getState().devices.get(entry.name) ?? null) : null;
}

/** @param {Event} event */
function onClick(event) {
  // The click may land on a button's icon (an SVG element): the control is the nearest [data-act].
  const hit = /** @type {any} */ (event.target);
  const target = /** @type {HTMLElement|null} */ (typeof hit?.closest === "function" ? hit.closest("[data-act]") : null);
  if (!target || !root?.querySelector(".adm-pixel")?.contains(target)) return;
  const view = shownView();
  if (!view) return;
  const name = view.name;
  const act = target.getAttribute("data-act");
  if (act === "scene") chooseScene(name, target.getAttribute("data-scene") ?? "");
  else if (act === "mode") setMode(name, target.getAttribute("data-mode") ?? "play");
  else if (act === "return") returnToChoice(name);
  else if (act === "end-retry") retryEnd(view, String(target.getAttribute("data-scene") ?? ""), getSession());
  else if (act === "bri-auto") setBrightness(name, null);
  else if (act === "bri-fixed") {
    const range = /** @type {HTMLInputElement|null} */ (root.querySelector('[data-field="brightness"]'));
    setBrightness(name, Math.round(Number(range?.value ?? 60)));
  }
}

/** @param {Event} event a committed value: a text field left or Enter, the slider let go */
function onChange(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !root?.querySelector(".adm-pixel")?.contains(input)) return;
  const view = shownView();
  // A value typed for another life of the device (pixdcon restarted, the device replaced) is not sent to this one.
  if (!view || input.getAttribute("data-life") !== lifeOf(view)) return;
  const name = view.name;
  const field = input.getAttribute("data-field");
  if (field === "displayName" || field === "room" || field === "comment") patchDevice(name, field, input.value.trim());
  else if (field === "brightness") setBrightness(name, Math.round(Number(input.value)));
}

/** @param {Event} event the slider's level while it moves: only its label; in the Add form, its button */
function onInput(event) {
  if (event.target instanceof HTMLElement && event.target.closest("form.adm-addf")) {
    addRevision += 1;
    paintAdd();
    return;
  }
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.getAttribute("data-field") !== "brightness") return;
  const out = input.parentElement?.querySelector("output");
  if (out) out.textContent = `${input.value} %`;
}

/** @param {KeyboardEvent} event the arrows walk the sidebar and the tabs */
function onKeydown(event) {
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target || !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
  const tab = target.closest(".adm-tab");
  const row = target.closest(".adm-row");
  if (tab && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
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
    // A fresh opening says nothing of the last one (as the control page; PIXD-152): the idle outcomes of the slots
    // this page shows go. An operation that runs keeps its slot and says its outcome when it comes.
    forgetIdle((key) => ADMIN_SLOT.test(key) || key === "add-device");
    route = { name: params.name ?? "", tab: tabOf(params.tab) };
    listSig = "";
    paneSig = "";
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
        <a class="adm-back" href="#/displays">${icon("prev")}All displays</a>
        <div class="adm-none" role="status"></div>
        <div class="adm-pixel" hidden></div>
        <div class="adm-fslot" data-wall-frames data-admin-frames hidden>
          <header class="adm-head adm-fhead"><div class="adm-ht"><h2 class="adm-name"></h2><p class="adm-hw"></p><div class="p-frames adm-chips" role="group" aria-label="Status"></div></div></header>
          <div class="adm-ftabs"></div>
        </div>
      </section>
    </div>`;
    root.addEventListener("click", onClick);
    root.addEventListener("change", onChange);
    root.addEventListener("input", onInput);
    root.addEventListener("keydown", onKeydown);
    root.addEventListener("submit", onSubmit);
    unsubscribe = subscribe((state) => state, () => render());
    render();
  },
  /** The same page for another display or tab: no new page, the pane follows (router.js). @param {Record<string, string>} params */
  update(params) {
    // A tab taken with the keyboard keeps the focus on the tab bar: its links are drawn anew with the pane.
    const onTab = Boolean(/** @type {any} */ (document.activeElement)?.closest?.(".adm-tab"));
    route = { name: params.name ?? "", tab: tabOf(params.tab) };
    paneSig = "";
    render();
    if (onTab)
      /** @type {HTMLElement|undefined} */ ([...(root?.querySelectorAll('.adm-tab[aria-selected="true"]') ?? [])].find((tab) => !tab.closest("[hidden]")))?.focus();
    const pane = /** @type {HTMLElement|null} */ (root?.querySelector(".adm-pane"));
    if (pane && !wide()) pane.scrollIntoView?.({ block: "start" });
  },
  unmount() {
    openings += 1;
    // The router mounts the next page into the same root: this page's listeners leave with it (PIXD-151, the
    // openings probe).
    root?.removeEventListener("click", onClick);
    root?.removeEventListener("change", onChange);
    root?.removeEventListener("input", onInput);
    root?.removeEventListener("keydown", onKeydown);
    root?.removeEventListener("submit", onSubmit);
    unsubscribe?.();
    unsubscribe = null;
    closeOpts();
    for (const thumb of thumbs.values()) thumb.preview.destroy();
    thumbs.clear();
    head?.preview.destroy();
    head = null;
    root = null;
  },
};
