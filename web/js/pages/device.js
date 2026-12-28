/* global document, HTMLButtonElement, HTMLInputElement, HTMLTextAreaElement */
/**
 * The pane of one pixel display in the Display Admin (PIXD-138, PIXD-205).
 * pages/displays.js mounts it beside its sidebar and gives it a display and
 * a tab; everything a person can do with the display is here, once:
 *
 *   header     its picture (a click enlarges it), its state, and beside it the
 *              controls that act at once, on every tab: Mode, Brightness and,
 *              for a scene that can show a past day, History (PIXD-206)
 *   Content    what overrides the choice, the choices
 *   Settings   the options of the scene it shows (PIXD-211)
 *   Display    name, room, note; the preview
 *   Advanced   what it shows and why, the overrides on it, how it runs, help
 *
 * Until PIXD-205 the controls were a page of their own ("Control page",
 * #/devices/<name>) beside a second set in the Display Admin; that address
 * opens the display here now. Its approved states stay (PIXD-81; Tick,
 * tick-states-0030.md):
 *  - a display in shadow (item 7) is "Preview only": the preview keeps
 *    drawing; scene, mode and brightness stay usable
 *  - a display that exists only in the MQTT config overlay (item 8): the line
 *    above the tabs says so, with "Add to config.json" beside it (POST …/adopt)
 *  - an overlay record that the broker has not delivered again since the last
 *    reconnect (interfaces entry, section 13, item 11)
 *
 * All tabs are always in the page and one is shown, so what is typed in one
 * stays while another is read. The options of the scene are the exception:
 * going to Display or Advanced ends what they previewed on the display.
 * Content, where the scene is chosen, keeps it.
 *
 * Owner: UI worker.
 */

import { request } from "../api.js";
import { tabsHtml } from "../components/display-tabs.js";
import { createPixelPreview } from "../components/pixel-preview.js";
import { openRecoveryDialog } from "../components/recovery-dialog.js";
import { createSettingsForm, failedEnds, retryEnd } from "../components/settings-form.js";
import { dot, icon, setAttr, setClass, setHtml } from "../dom.js";
import { clock, dayText, esc, failureMessage, percent, topicHtml } from "../format.js";
import { getSession } from "../session.js";
import { deviceSlot, forgetIdle, op, start } from "../ops.js";
import { applyAnswer, getState, subscribe } from "../store.js";
import { page as overlaysView } from "./overlays.js";
import { framesData } from "../../frames/shared.js";
import { NO_ROOM, fitOf, pixelEntry, showChoices, tabOf } from "../view/displays-model.js";
import {
  deviceCondition,
  deviceStatus,
  facts,
  historyLine,
  historySteps,
  pageCondition,
  previewCaption,
  previewState,
  sceneName,
  showingNow,
  sizeOf,
  waitingSettingsLine,
} from "../view/model.js";

/** @type {HTMLElement|null} */
let root = null;
/** @type {string} */
let name = "";
/** @type {"shows"|"scene"|"settings"|"advanced"} */
let tab = "shows";
/** @type {(() => void)|null} */
let unsubscribe = null;
/** @type {ReturnType<typeof createPixelPreview>|null} */
let preview = null;
/** @type {string} */
let previewKey = "";
/** @type {ReturnType<typeof createSettingsForm>|null} */
let form = null;
/** @type {{update: (device: any) => void, close: () => void}|null} */
let dialog = null;
let wantRecovery = false;
/**
 * The slots of this display's controls (ops.js), in the display's life:
 * `scene`, `mode`, `brightness`, `history`, `restore` (Return to your choice),
 * `adopt`, and one per field of its entry in config.json, so
 * two fields saved one after the other both go. Busy labels, failures and
 * notes are read from the slots, so another display, or another life of this
 * one, never shows what belongs to a different operation.
 */
const SLOTS = {
  scene: "scene", mode: "mode", brightness: "brightness", history: "history", return: "restore", adopt: "adopt",
  displayName: "displayName", room: "room", comment: "comment", showGrid: "showGrid", pollMs: "pollMs",
  screenTimes: "screenTimes", screenHours: "screenHours",
};
/** The text fields of the Display tab. */
const TEXTS = /** @type {const} */ (["displayName", "room", "comment"]);
/** Every field of the Display tab that is saved in config.json. */
const FIELDS = /** @type {const} */ ([...TEXTS, "screenTimes", "screenHours", "showGrid", "pollMs"]);
/** Those that are switches: they hold nothing typed. @param {string} field @returns {field is "screenTimes"|"showGrid"} */
const isSwitch = (field) => field === "screenTimes" || field === "showGrid";
/** Two times entered with Enter that cannot be saved: said at once, though one of them has the focus. @type {string|null} */
let entered = null;
/** The hours a display starts with when its screen times are turned on. */
const FIRST_TIMES = { from: "07:00", to: "22:00" };
/** The life the fields were filled for: what was typed for another one goes. */
let filledFor = "";
/**
 * What a person has in a field and config.json does not have yet, by the field's slot (its display's life): kept when
 * the pane shows another display, so a refused change is still there to be sent again. `sent`: a request took it.
 * `was`: what was saved when it was typed, or what someone else saved since, once the page has `told` it.
 * `switched`: hours, and the screen times were turned on or off here since, or saved with them: they go with that.
 * @type {Map<string, {value: string, sent: boolean, was: string, told?: boolean, switched?: boolean}>}
 */
const typed = new Map();
/** The hours that are saved, as a refused Off was told, by its slot, and which operation that was: they are on the page as long as that one's failure is. @type {Map<string, {token: number, pair: string}>} */
const refusedOff = new Map();
/** The choice that had the focus when the list was drawn anew: it gets it back once it can take it. @type {string|null} */
let refocus = null;
/** Brightness typed on the slider, until its own request was answered: the slot it belongs to, the level, and whether the slider was let go. @type {{key: string, level: number, sent?: boolean}|null} */
let sliding = null;
/** A day chosen in the calendar while another one was on its way: it goes next, so the last one chosen is the one shown; only for the scene it was chosen for, and only while the page is open. @type {{key: string, scene: string|null, day: string|null}|null} */
let picked = null;
/** Why the settings form's last preview failed (B-175: said in the title status line and on the Display line); null when it worked. @type {string|null} */
let previewFailure = null;
/** A render runs; a change the settings form reports meanwhile draws once more after it. */
let rendering = false;
let renderAgain = false;

/**
 * The slot of one of this page's controls, in the life of the device shown.
 *
 * @param {keyof typeof SLOTS} control
 * @param {any} [view]
 * @returns {string|null} null: the device is not listed
 */
function slotOf(control, view = getState().devices.get(name)) {
  return view ? deviceSlot(SLOTS[control], view) : null;
}

/** @param {keyof typeof SLOTS} control @param {any} view */
const opOf = (control, view) => op(slotOf(control, view) ?? "");

/** Changes of the screen times on their way, by the slot of the display's life: the pair each saved, undefined when it did not. @type {Map<string, Promise<string|undefined>>} */
const changing = new Map();

/**
 * A mode, or another change of the screen times, given while one is on its
 * way waits for its answer: the click on Stop that leaves the times is meant
 * for the new ones, and two requests may arrive in either order. What waited
 * is not sent to a display that took the name meanwhile, nor a mode that was
 * given to the preview to the display itself, or the other way round (PIXD-223).
 *
 * @template T
 * @param {string} control
 * @param {(saved?: string) => Promise<T>} ask saved: the pair the change before this one saved
 * @param {() => boolean} current the operation still belongs to its display
 * @param {string} [pair] of a change of the screen times: the pair it saves
 * @returns {Promise<T>}
 */
function inTurn(control, ask, current, pair) {
  const changes = control === "screenHours" || control === "screenTimes";
  const slot = slotOf("screenHours") ?? "";
  const before = changes || control === "mode" ? changing.get(slot) : null;
  const device = name;
  const output = () => getState().devices.get(device)?.desired?.output;
  const given = output();
  const asked = before
    ? before.then((saved) => {
        if (!current()) throw new Error("The display was replaced");
        if (control === "mode" && output() !== given) throw new Error("The display was changed between preview only and driven meanwhile");
        return ask(saved);
      })
    : ask();
  if (changes) {
    const through = asked.then(() => pair, () => undefined);
    changing.set(slot, through);
    // From then on the page shows what is saved, by whomever.
    void through.then(() => {
      if (changing.get(slot) === through) changing.delete(slot);
    });
  }
  return asked;
}

/**
 * Start a control's operation (ops.js): ignored while its slot is busy,
 * from this page or another (B-176); its outcome is said only while it is
 * the slot's current operation.
 *
 * @param {keyof typeof SLOTS} control
 * @param {(key: string, saved?: string) => Promise<import("../api.js").Answer>} ask the request, with the slot as its control key; it may be sent later (inTurn), when the page shows another display
 * @param {string} busyText
 * @param {any} [value] what was asked for: the choice that says "Switching…"
 * @param {{owns?: Record<string, () => unknown>, effects?: Record<string, string[]>, retireOnChange?: boolean}} [more] what else the operation belongs to
 * @param {string} [pair] for inTurn()
 */
function act(control, ask, busyText, value, more = {}, pair) {
  const key = slotOf(control);
  if (!key) return;
  const send = (/** @type {string} */ slot, /** @type {() => boolean} */ current) => inTurn(control, (saved) => ask(slot, saved), current, pair);
  const settled = () => {
    if (sliding?.key === key) sliding = null;
  };
  start(key, async (current) => applyAnswer(await send(key, () => current())), {
    device: name,
    label: busyText,
    value,
    done: settled,
    failed: settled,
    ...more,
  });
  render(getState());
}

const path = (/** @type {string} */ tail) =>
  `/api/v2/devices/${encodeURIComponent(name)}${tail}`;

/** @param {string|null} scene */
function chooseScene(scene) {
  const state = getState();
  const view = state.devices.get(name);
  act(
    "scene",
    (key) =>
      request("PUT", path("/scene"), {
        resource: `device:${name}`,
        key,
        body: { scene },
      }),
    `Switching to ${sceneName(state, scene, view?.type)}…`,
    scene ?? "",
  );
}

/** @param {string} mode */
function setMode(mode) {
  const to = path("/mode");
  const resource = `device:${name}`;
  // For the display or for its preview, as the page shows it now: it may be changed while the request is on its way.
  const output = getState().devices.get(name)?.desired?.output;
  act(
    "mode",
    (key) =>
      request("PUT", to, {
        resource,
        key,
        body: { mode, ...(output && { output }) },
      }),
    mode === "play" ? "Starting…" : mode === "pause" ? "Pausing…" : "Stopping…",
  );
}

/** @param {number|null} override */
function setBrightness(override) {
  act(
    "brightness",
    (key) =>
      request("PUT", path("/brightness"), {
        resource: `device:${name}`,
        key,
        body: { override },
      }),
    override === null ? "Back to Auto…" : `Setting ${override} %…`,
  );
}

/** A day belongs to the scene it was asked for: with another scene the request, its failure and its Retry go. @param {string|null} day "YYYY-MM-DD", null: back to today */
function setDay(day) {
  const device = name;
  act(
    "history",
    (key) =>
      request("PUT", path("/history"), {
        resource: `device:${name}`,
        key,
        body: { day },
      }),
    day === null ? "Back to today…" : `Loading ${dayText(day)}…`,
    day,
    { owns: { scene: () => getState().devices.get(device)?.desired?.scene?.scene }, effects: { slot: ["epoch", "scene"] }, retireOnChange: true },
  );
}

function returnToChoice() {
  act(
    "return",
    (key) =>
      request("DELETE", path("/scene-overlay"), {
        resource: `device:${name}`,
        key,
      }),
    "Clearing the override…",
  );
}

function adopt() {
  act(
    "adopt",
    (key) =>
      request("POST", path("/adopt"), {
        resource: `device:${name}`,
        key,
        body: {},
      }),
    "Adding…",
  );
}

/**
 * One change of the display's entry in config.json (PATCH), in the field's
 * own slot.
 *
 * @param {typeof FIELDS[number]} field
 * @param {string|boolean|number} value
 */
function patch(field, value) {
  const device = name;
  const to = path("");
  const held = typed.get(slotOf(field) ?? "");
  // Sent after the switch was used: it is newer than that.
  if (held) {
    held.sent = true;
    held.switched = false;
  }
  // Of the screen times: the pair this change is made to, as it stands on the page now. Someone else's that comes while it waits is not undone unseen: pixdcon refuses it.
  // What is typed in the hours hides it: then it is the pair that stood there before.
  const hours = field === "screenTimes" ? typed.get(slotOf("screenHours") ?? "") : null;
  const saved = pairText(getState().devices.get(device)?.screenTimes);
  // A refused Off was told what is saved by now: pressed again while the page still says it, it is meant for that.
  const off = op(slotOf("screenTimes") ?? "");
  const refusal = refusedOff.get(slotOf("screenTimes") ?? "");
  const told = off.failure && off.token === refusal?.token ? refusal.pair : null;
  const seen = held?.was ?? (hours && value === false ? (told ?? hours.was) : null) ?? saved;
  // Turned on: with the hours that stand there. Turned off, or with half a time there: what is typed goes.
  const ready = value && hours && !hoursRefusal(hours.value) ? hours.value : null;
  if (hours && !ready) hours.switched = true;
  const next = field === "screenHours" ? String(value) : field === "screenTimes" ? (ready ?? pairText(value ? FIRST_TIMES : null)) : undefined;
  act(
    field,
    (key, saved) =>
      request("PATCH", to, {
        resource: `device:${device}`,
        key,
        body: next === undefined ? patchBody(field, value) : { screenTimes: pairOf(next), replaces: pairOf(saved ?? seen) },
      }).then((answer) => {
        // Turned on with them: they are saved.
        if (hours) hours.switched = true;
        return answer;
      }, (error) => {
        // Told what someone else saved: "Save mine instead" replaces exactly that.
        if (held && error.code === "changed_meanwhile") {
          held.was = pairText(error.extra.screenTimes);
          held.told = true;
        }
        // Not switched: what is typed in the hours stays.
        if (hours) hours.switched = false;
        if (field === "screenTimes" && error.code === "changed_meanwhile") refusedOff.set(key, { token: op(key).token, pair: pairText(error.extra.screenTimes) });
        throw error;
      }),
    "Saving…",
    undefined,
    {},
    next,
  );
}

/** @param {typeof FIELDS[number]} field @param {string|boolean|number} value @returns {Record<string, unknown>} */
function patchBody(field, value) {
  switch (field) {
    case "showGrid":
    case "pollMs":
      return { preview: { [field]: value } };
    default:
      return { [field]: value };
  }
}

/** @param {string} text "HH:MM HH:MM", or nothing but the space between them @returns {{from: string, to: string}|null} */
const pairOf = (text) => (text.trim() ? { from: text.split(" ")[0], to: text.split(" ")[1] } : null);

/** @param {{from: string, to: string}|null|undefined} times @returns {string} */
const pairText = (times) => `${times?.from ?? ""} ${times?.to ?? ""}`;

/** What the code of the Display tab asks of a field. @typedef {{value: string, disabled: boolean, checked?: boolean, focus: () => void}} Field */

/**
 * The screen times (PIXD-221) are one field with two inputs, its value
 * "HH:MM HH:MM": they are saved together, so what stands there is what is
 * saved, or refused, as a pair. A browser says "change" with every part of a
 * time that is set, so they are saved when both are left, or with Enter.
 *
 * @param {typeof FIELDS[number]} field
 * @returns {any} a Field: the element itself, or the two times as one
 */
function inputOf(field) {
  const page = /** @type {HTMLElement} */ (root);
  if (field !== "screenHours") return page.querySelector(`[data-field="${field}"]`);
  const times = /** @type {HTMLInputElement[]} */ (["from", "to"].map((part) => page.querySelector(`[data-hours="${part}"]`)));
  return {
    get value() { return times.map((each) => each.value).join(" "); },
    set value(pair) { pair.split(" ").forEach((/** @type {string} */ time, /** @type {number} */ i) => { if (times[i].value !== time) times[i].value = time; }); },
    get disabled() { return times[0].disabled; },
    set disabled(off) { for (const each of times) each.disabled = off; },
    focus: () => times[0].focus(),
  };
}

/** @param {unknown} element @returns {boolean} one of the two screen times */
const inHours = (element) => element instanceof HTMLInputElement && element.dataset.hours !== undefined;

/** @param {string} pair @returns {string} why these screen times cannot be saved, "" when they can */
function hoursRefusal(pair) {
  if (!/^\d\d:\d\d \d\d:\d\d$/.test(pair)) return "Not saved: enter both times.";
  const [from, to] = pair.split(" ");
  return from === to ? "Not saved: the two times are the same." : "";
}

/** @param {any} view @param {typeof FIELDS[number]} field @returns {any} what config.json says of a field */
const savedField = (view, field) =>
  field === "screenTimes" ? Boolean(view.screenTimes) : field === "screenHours" ? pairText(view.screenTimes) : field === "showGrid" ? Boolean(view.preview?.showGrid) : field === "pollMs" ? Number(view.preview?.pollMs ?? 2000) : String(view[field] ?? "");

/** @param {any} view @param {Exclude<typeof FIELDS[number], "showGrid"|"screenTimes">} field @returns {string} the saved value as its field shows it (a field has only plain line breaks) */
const savedText = (view, field) => (field === "pollMs" ? String(savedField(view, field) / 1000) : savedField(view, field).replace(/\r\n?/g, "\n"));

/** @param {any} view @returns {string} one life of a display: another epoch of pixdcon or another incarnation is another life */
const lifeOf = (view) => `${view.name}@${view.epoch ?? ""}/${Number(view.incarnation ?? 0)}`;

/**
 * @param {import("../store.js").ClientState} state
 */
function render(state) {
  if (!root) return;
  if (rendering) {
    renderAgain = true;
    return;
  }
  rendering = true;
  try {
    draw(state);
  } finally {
    rendering = false;
  }
  if (renderAgain) {
    renderAgain = false;
    render(getState());
  }
}

/**
 * The line above the tabs: an end of a settings preview that failed comes
 * first, with Retry (the operation rule, 3 and 4); then what is the matter
 * with this display (deviceCondition). What is the matter with every display
 * is said once, above the page (pages/displays.js).
 *
 * @param {import("../store.js").ClientState} state @param {any} view @param {HTMLElement} line @param {boolean} frozen
 */
function drawCondition(state, view, line, frozen) {
  const ended = failedEnds(view)[0];
  if (ended) {
    const text = failureMessage(ended.failure, `Settings preview of ${sceneName(state, ended.scene, view.type)} not ended`);
    setClass(line, "adm-cond warn");
    setHtml(
      line,
      `${icon("alert")}<span class="sub-text">${esc(text)}</span> <button class="btn" type="button" data-act="end-retry" data-scene="${esc(ended.scene)}"${ended.busy ? " disabled" : ""}>${ended.busy ? `${icon("spinner")}Retrying…` : `${icon("reload")}Retry`}</button>`,
    );
    return;
  }
  const condition = deviceCondition(state, view, { previewFailure });
  if (!condition || condition.text === pageCondition(state)?.text) {
    setClass(line, "adm-cond");
    setHtml(line, "");
    return;
  }
  setClass(line, `adm-cond${condition.cls ? ` ${condition.cls}` : ""}`);
  const lead = condition.dot ? dot(condition.dot) : condition.icon ? icon(condition.icon) : "";
  let actionHtml = "";
  if (condition.action) {
    const adopting = opOf("adopt", view);
    actionHtml = ` <button class="btn" type="button" data-act="adopt"${adopting.busy || frozen ? " disabled" : ""}>${adopting.busy ? `${icon("spinner")}${esc(adopting.label)}` : esc(condition.action.label)}</button>${adopting.failure ? ` <span class="fail">${esc(failureMessage(adopting.failure, "Not added"))}</span>` : ""}`;
  }
  setHtml(line, `${lead}<span class="sub-text">${esc(condition.text)}</span>${actionHtml}`);
}

/** @param {any} view @returns {boolean} the choice shows, but config.json did not take it */
const unsaved = (view) => view.desired?.choice?.persisted === false;

/**
 * What decides instead of the person's choice, above the choices: an
 * override, with the way back to the choice; a display that needs help; a
 * choice config.json did not take. Nothing while the display shows what was
 * chosen; Advanced always has the whole account.
 *
 * @param {any} view @param {ReturnType<typeof showingNow>} now @param {boolean} overlaid @returns {string}
 */
function nowHtml(view, now, overlaid) {
  const src = /** @type {any} */ (now.source);
  if (!now.action && !overlaid && !src.sub && !unsaved(view)) return "";
  const returning = opOf("return", view);
  const busy = now.action?.kind === "return" && returning.busy;
  let action = "";
  if (now.action?.kind === "return")
    action = `<button class="btn primary" type="button" data-act="return"${now.action.disabled || busy ? " disabled" : ""}${now.action.title ? ` title="${esc(now.action.title)}"` : ""}>${busy ? `${icon("spinner")}${esc(returning.label || "Clearing the override…")}` : `${icon("undo")}${esc(now.action.label)}`}</button>`;
  else if (now.action?.kind === "recovery") action = `<button class="btn" type="button" data-act="recovery">${icon("info")}${esc(now.action.label)}</button>`;
  else if (now.action?.kind === "fixconfig") action = `<a class="btn" href="#/system/config">${icon("file")}${esc(now.action.label)}</a>`;
  // Also beside another action: a display that is offline or preview only still loses the choice at a restart.
  const invalid = unsaved(view) && view.desired.choice.notSavedReason === "config_invalid";
  if (invalid && now.action?.kind !== "fixconfig")
    action += `<a class="btn" href="#/system/config">${icon("file")}Fix config.json</a>`;
  return `<div class="adm-ovr" data-tint="${esc(now.tint || "")}" role="status">
      <p class="adm-ovr-t"><b>${esc(now.label)}:</b> ${esc(now.showing.name)}</p>
      <p class="adm-ovr-s">${esc(src.text)}${src.topic ? `<code>${topicHtml(src.topic)}</code>` : ""}</p>
      ${src.sub ? `<p class="adm-ovr-s">${esc(src.sub)}</p>` : ""}
      <p class="adm-ovr-s"${now.choice.noteTitle ? ` title="${esc(now.choice.noteTitle)}"` : ""}>Your choice: ${esc(now.choice.text)}${now.choice.note ? ` ${esc(now.choice.note)}` : ""}</p>
      ${unsaved(view) ? `<p class="adm-ovr-s">Your choice is not saved${invalid ? ": config.json is not valid, so the next reload or restart loses it" : ""}.</p>` : ""}
      <div class="adm-ovr-a">${action}${now.action?.kind === "return" && returning.failure && !busy ? `<span class="adm-ovr-f">${esc(failureMessage(returning.failure, "Not cleared"))}</span>` : ""}</div>
    </div>`;
}

/**
 * The one thing the display shows, chosen from a list; how well each fits is
 * marked, never blocked.
 *
 * @param {import("../store.js").ClientState} state @param {any} view @param {boolean} overlaid @param {boolean} frozen
 * @param {ReturnType<typeof opOf>} switching the running or last switch of the scene
 * @returns {string}
 */
function choicesHtml(state, view, overlaid, frozen, switching) {
  const choices = showChoices(state, view);
  const pending = !switching.busy && view.pending?.op === "scene" ? (view.pending.target ?? "") : null;
  const own = view.desired?.choice?.scene ?? "";
  // "Showing now" only where it does: not on a display that is dark, away, disabled or preview only.
  const dark = view.desired?.mode?.value === "stop" || view.desired?.enabled === false || view.desired?.output === "shadow" || view.health?.state === "offline";
  const what = view.desired?.output === "shadow" ? "preview" : "display";
  return choices.items
    .map((o) => {
      const fit = fitOf(o.meta, o.value, view);
      const now = o.value === choices.value;
      const about = o.meta?.description || (o.kind === "builtin" ? "Drawn by the display itself, without pixdcon." : o.kind === "none" ? `pixdcon stops drawing. The last picture can stay; Stop turns the ${what} dark.` : "");
      const broken = o.meta?.status === "broken" ? (o.meta.error ?? "This scene could not be loaded.") : "";
      const tag = (switching.busy && switching.value === o.value) || pending === o.value ? "Switching…"
        : now && view.health?.state === "starting" && view.desired?.output !== "shadow" ? "Starting…"
        : now ? (dark ? "Selected" : "Showing now")
        : overlaid && own !== "" && o.value === own ? "Your choice"
        : "";
      return `<li><button class="adm-choice" type="button" data-act="scene" data-scene="${esc(o.value)}" aria-pressed="${now}"${switching.busy || frozen ? " disabled" : ""}>
        <span class="adm-choice-t"><b>${esc(o.label)}</b>${tag ? `<span class="adm-now">${tag}</span>` : ""}</span>
        ${about || broken ? `<span class="adm-choice-d">${esc(about)}${broken ? `<span class="bad">${esc(broken)}</span>` : ""}</span>` : ""}
        ${fit.text ? `<span class="adm-fit" data-level="${fit.level}">${esc(fit.text)}<span class="adm-bars" aria-hidden="true"><i></i><i></i><i></i></span></span>` : ""}
      </button></li>`;
    })
    .join("");
}

/** @param {any} view @param {boolean} overlaid @returns {string} what a choice does, where it does not simply show and stay */
function choiceNote(view, overlaid) {
  const shadow = view.desired?.output === "shadow";
  if (unsaved(view)) return ""; // the box above says it, with why
  if (view.origin === "blob")
    return shadow
      ? "Your choice changes the preview only. It is not saved until the display is added to config.json."
      : "Your choice shows at once. It is not saved until the display is added to config.json.";
  if (shadow) return "Your choice is saved. Only the preview changes: this display is preview only.";
  if (view.health?.state === "offline") return "Your choice is saved. The display shows it once it is back.";
  return overlaid ? "Your choice is saved and replaces the override." : "";
}

/**
 * @param {import("../store.js").ClientState} state
 */
function draw(state) {
  if (!root) return;
  const view = state.devices.get(name);
  const q = (/** @type {string} */ selector) =>
    /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (root).querySelector(selector));
  const missing = q(".missing");
  const body = q(".adm-body");
  body.hidden = !view;
  missing.hidden = Boolean(view);
  if (!view) {
    setHtml(missing, state.loaded ? `There is no display “${esc(name)}”.` : `${icon("spinner")}Loading…`);
    return;
  }
  const frozen = state.live.state === "lost";
  const shadow = view.desired?.output === "shadow";
  const mqttOk = state.mqtt?.state === "connected" || state.mqtt?.state === "disabled";
  // A broker that takes no commands for displays (PIXDCON2_MQTT_CONTROL) is not needed for them.
  const controlsNeedMqtt = !shadow && state.mqtt?.state !== "disabled" && state.controller?.mqttControl !== false;
  const mqttBlocked = controlsNeedMqtt && !mqttOk;
  const entry = pixelEntry(view, (key, type) => sceneName(state, key, type));
  const status = deviceStatus(view, state);
  const mode = view.desired?.mode ?? {};

  // The picture
  const key = `${view.name}/${view.incarnation}/${view.type}`;
  const grid = Boolean(view.preview?.showGrid);
  if (!preview || previewKey !== key) {
    preview?.destroy();
    previewKey = key;
    const host = q(".adm-pv");
    setAttr(host, "data-look", entry.look);
    preview = createPixelPreview(host, { scale: view.type === "pixoo" ? 4 : 8, grid, veil: 0.6, box: "css", size: sizeOf(view), label: `What ${entry.title} shows` });
  }
  preview.setGrid(grid);
  const pv = previewState(state, view);
  preview.draw(pv.frame, { veil: pv.veil, reason: pv.reason, spinner: pv.spinner, icon: pv.builtin ? "clock" : null });
  for (const link of root.querySelectorAll(".adm-enl, .adm-cap a")) setAttr(link, "href", `#/displays/${encodeURIComponent(view.name)}/enlarged`);
  setHtml(q(".cap-text"), esc(previewCaption(state, view)));

  // The header
  setHtml(q(".adm-name"), esc(entry.title));
  setHtml(q(".adm-hw"), `${esc(entry.hardware)} · ${esc(entry.room || NO_ROOM)}`);
  setHtml(
    q(".adm-chips"),
    `<span class="chip${status.dot === "warn" || status.dot === "bad" ? ` ${status.dot}` : ""}">${dot(status.dot)}${esc(status.label)}</span>${mode.value === "stop" ? `<span class="chip">${icon("stop")}${mode.source === "times" ? `Dark until ${esc(view.screenTimes?.from ?? "")}` : "Stopped"}</span>` : `<span class="chip">Shows<span class="chip-d">${esc(entry.content)}</span></span>`}${mode.value === "pause" ? `<span class="chip">${icon("pause")}Paused</span>` : ""}${view.history?.day ? `<span class="chip">${icon("calendar")}Past day<span class="chip-d">${esc(dayText(view.history.day))}</span></span>` : ""}`,
  );
  drawCondition(state, view, q(".adm-cond"), frozen);
  setHtml(q(".adm-tabw"), tabsHtml(tab, view.name));
  for (const panel of root.querySelectorAll("[data-panel]")) /** @type {HTMLElement} */ (panel).hidden = panel.getAttribute("data-panel") !== tab;

  drawMode(view, q, frozen, mqttBlocked);
  drawBrightness(view, q, frozen, mqttBlocked);
  drawHistory(view, q, frozen);

  // Content
  const now = showingNow(state, view, { previewFailure });
  const scene = view.desired?.scene ?? {};
  const overlaid = scene.source === "overlay" || scene.source === "blob";
  const showing = scene.scene ?? "";
  setHtml(q(".adm-nowh"), nowHtml(view, now, overlaid));
  setHtml(q(".scene-note"), esc(choiceNote(view, overlaid)));
  setAttr(q(".adm-choices"), "aria-label", `What ${entry.title} shows`);
  const switching = opOf("scene", view);
  drawChoices(q(".adm-choices"), choicesHtml(state, view, overlaid, frozen, switching));
  setHtml(q(".scene-below"), switching.failure && !switching.busy ? `${icon("alert")}${esc(failureMessage(switching.failure, "Not switched"))}` : "");
  drawForm(state, view, showing, frozen, shadow);

  // Display
  drawFields(state, view);

  // Advanced
  setHtml(q(".why .k-now"), esc(now.label));
  setHtml(q(".why .v-now"), `<b>${esc(now.showing.name)}</b>${now.showing.key ? ` <span class="mono t3">${esc(now.showing.key)}</span>` : ""}`);
  const src = /** @type {any} */ (now.source);
  setClass(q(".why .v-src"), `v v-src${src.cls ? ` ${src.cls}` : ""}`);
  setHtml(
    q(".why .v-src"),
    `${src.icon ? icon(src.icon) : ""}<span>${esc(src.text)}${src.topic ? `<code>${topicHtml(src.topic)}</code>` : ""}${src.sub ? `<span class="wsub">${esc(src.sub)}</span>` : ""}</span>`,
  );
  const disp = /** @type {any} */ (now.display);
  setClass(q(".why .v-disp"), `v v-disp${disp.cls ? ` ${disp.cls}` : ""}`);
  setAttr(q(".why .v-disp"), "title", disp.title ?? null);
  setHtml(
    q(".why .v-disp"),
    `${disp.dot ? dot(disp.dot) : disp.icon ? icon(disp.icon) : ""}<span class="num">${esc(disp.text)}${disp.sub ? `<span class="wsub">${esc(disp.sub)}</span>` : ""}</span>`,
  );
  setHtml(
    q(".why .v-choice"),
    `<span>${esc(now.choice.text)}${now.choice.note ? ` <span class="t3"${now.choice.noteTitle ? ` title="${esc(now.choice.noteTitle)}"` : ""}>${esc(now.choice.note)}</span>` : ""}</span>`,
  );
  setHtml(
    q(".adm-facts"),
    facts(state, view)
      .map((fact) => `<div><dt>${esc(fact.label)}</dt><dd class="${fact.mono ? "mono" : fact.muted ? "t3" : "num"}"${fact.cls ? ` style="color:var(--${fact.cls})"` : ""}>${esc(fact.value)}</dd></div>`)
      .join(""),
  );

  // The help dialog
  if (dialog) dialog.update(view);
  else if (wantRecovery) {
    wantRecovery = false;
    openRecovery();
  }
}

/**
 * The options of the scene, while Settings or Content is open (build
 * rule 1: the form of the scene that is showing). The form's scope is the
 * scene in this life of the display: another epoch or incarnation drops what
 * it shows and loads again.
 *
 * @param {import("../store.js").ClientState} state @param {any} view @param {string} showing @param {boolean} frozen @param {boolean} shadow
 */
function drawForm(state, view, showing, frozen, shadow) {
  if (tab !== "shows" && tab !== "scene") {
    closeForm();
    return;
  }
  form ??= createSettingsForm(/** @type {HTMLElement} */ (root?.querySelector(".settings-host")), {
    device: name,
    session: getSession,
    onPreviewFailure(message) {
      previewFailure = message;
      render(getState());
    },
  });
  form.setScene(showing || null, showing ? sceneName(state, showing, view.type) : undefined, {
    epoch: view.epoch ?? null,
    incarnation: Number(view.incarnation ?? 0),
  });
  form.update(state.settings.get(`${view.name}/${showing}`), {
    frozen,
    mqttConnected: state.mqtt?.state === "connected",
    shadow,
    configInvalid: state.config?.valid === false,
    overlayOnly: view.origin === "blob",
    waiting: showing ? waitingSettingsLine(state, view.name, showing) : null,
  });
}

/**
 * The list is drawn anew when anything in it changes, and a choice cannot be
 * pressed while a switch runs: the one that had the focus gets it back as
 * soon as it can take it, unless the person went elsewhere meanwhile.
 *
 * @param {HTMLElement} list @param {string} html
 */
function drawChoices(list, html) {
  const focused = /** @type {any} */ (document.activeElement)?.closest?.(".adm-choice");
  if (focused && list.contains(focused)) refocus = focused.getAttribute("data-scene");
  setHtml(list, html);
  if (refocus === null) return;
  const active = document.activeElement;
  if (active && active !== document.body && document.body.contains(active)) {
    refocus = null;
    return;
  }
  const again = /** @type {HTMLButtonElement|undefined} */ ([...list.querySelectorAll(".adm-choice")].find((each) => each.getAttribute("data-scene") === refocus));
  if (again?.disabled) return;
  refocus = null;
  again?.focus({ preventScroll: true });
}

/**
 * Leaving the options (another tab, another display, the page) reverts what
 * they previewed (approved spec 8): the scenes the form switched away from
 * ended when it switched; this ends the one it shows.
 */
function closeForm() {
  if (!form) return;
  // Taken first: the end can publish to the store at once, and the render that follows may close again (Codex on #79).
  const closing = form;
  form = null;
  previewFailure = null;
  void closing.end();
  closing.destroy();
}

/**
 * The fields of the Display tab. What a person has in one (`typed`) stays
 * until it is saved, or until the display's next life, also while another
 * display is shown. A field has no value of its own beside that: it shows
 * what was typed, else what is saved, whoever saved it. A field whose own
 * change is on its way takes no other until pixdcon answered; a refused one
 * can be sent again as it is; a display that is not in config.json has
 * no entry these could change, so they wait for "Add to config.json".
 *
 * @param {import("../store.js").ClientState} state @param {any} view
 */
function drawFields(state, view) {
  if (!root) return;
  const life = lifeOf(view);
  const anew = filledFor !== life;
  filledFor = life;
  const rooms = [...new Set([...state.devices.values()].map((v) => v.room).concat((framesData()?.clients ?? []).map((/** @type {any} */ f) => f.room)).filter(Boolean))].sort();
  if (anew) for (const key of [...typed.keys()]) if (key.slice(key.indexOf(":") + 1).startsWith(`${name}@`) && !FIELDS.some((field) => slotOf(field, view) === key)) typed.delete(key);
  const listed = view.origin !== "blob";
  /** @type {HTMLElement} */ (root.querySelector(".adm-unlisted")).hidden = listed;
  setHtml(root.querySelector("datalist"), rooms.map((room) => `<option value="${esc(room)}"></option>`).join(""));
  /** @type {HTMLElement} */ (root.querySelector('.adm-pform [data-key="pollMs"]')).hidden = view.type !== "ulanzi";
  // No other hours while they are being turned off: they would turn them on again.
  let switching = false;
  for (const field of FIELDS) {
    const input = inputOf(field);
    const own = opOf(field, view);
    if (field === "screenTimes") switching = own.busy;
    const locked = own.busy || !listed || (field === "screenHours" && switching);
    const slot = slotOf(field, view) ?? "";
    if (field === "screenHours") {
      // Turned off here: what was typed in them, and what became of it, goes with the hours. By someone else: it stays until it is saved or switched.
      const mine = typed.get(slot);
      const stays = Boolean(view.screenTimes) || Boolean(mine && !mine.switched && (!mine.sent || own.busy || own.failure));
      /** @type {HTMLElement} */ (root.querySelector('.adm-pform [data-key="screenHours"]')).hidden = !stays;
      // Turned off here, and not answered yet: a refusal brings them back. Turned on, with them or with half a time there: then the hours that were saved with it stand there. That someone else saved the same is no reason: the page may not know yet what came after that.
      if ((!stays && !(mine && switching)) || (mine?.switched && !switching)) {
        typed.delete(slot);
        forgetIdle((key) => key === slot);
      }
    }
    // Saved: by this field, or by someone else to the same words.
    if (!own.busy && !own.failure && typed.get(slot)?.sent) typed.delete(slot);
    if (isSwitch(field)) {
      if (!own.busy) input.checked = savedField(view, field);
      setHtml(root.querySelector(`.adm-pform [data-key="${field}"] .sw-l`), savedField(view, field) ? "On" : "Off");
    } else {
      const shown = typed.get(slot)?.value ?? savedText(view, field);
      if (input.value !== shown) input.value = shown;
    }
    if (field === "displayName") setAttr(input, "placeholder", view.name);
    if (input.disabled !== locked) input.disabled = locked;
    const refused = field === "pollMs" && !pollMsOf(input.value) ? "Not saved: enter 1 to 10 seconds." : field === "screenHours" && (view.screenTimes || typed.has(slot)) && (!inHours(document.activeElement) || input.value === entered) ? hoursRefusal(input.value) : "";
    const mark = root.querySelector(`[data-mark="${field}"]`);
    setHtml(mark, own.busy ? esc(own.label) : refused ? refused : own.failure ? `${esc(failureMessage(own.failure, "Not saved"))}${isSwitch(field) ? "" : ` <button class="link" type="button" data-act="field-retry" data-for="${field}">${typed.get(slot)?.told ? "Save mine instead" : "Retry"}</button>`}` : "");
    setAttr(mark, "data-tone", !own.busy && (refused || own.failure) ? "bad" : null);
  }
}

/** @param {any} view @param {(selector: string) => HTMLElement} q @param {boolean} frozen @param {boolean} mqttBlocked */
function drawMode(view, q, frozen, mqttBlocked) {
  if (!root) return;
  const mode = view.desired?.mode ?? {};
  const moding = opOf("mode", view);
  for (const button of root.querySelectorAll('[data-act="mode"]')) {
    const value = button.getAttribute("data-mode");
    setAttr(button, "aria-pressed", String(mode.value === value));
    // Dark again after it was turned on by hand (PIXD-221): pixdcon does that without the broker.
    const blocked = mqttBlocked && !(value === "stop" && view.screenTimes?.now === "by_hand");
    /** @type {HTMLButtonElement} */ (button).disabled = frozen || blocked || moding.busy;
    setAttr(button, "title", blocked ? "Needs MQTT, which is offline" : value === "play" && mode.value === "play" ? "Press again to connect to the display anew" : null);
  }
  const hint = q(".mode-hint");
  const shadow = view.desired?.output === "shadow";
  // Dark only once the display took it; one that is away gets it with its next answer, a disabled one not at all.
  const stopped = shadow ? "the preview is dark" : view.effective?.phase === "stopped" ? "the display is dark" : view.desired?.enabled === false ? "the display is disabled" : "the display goes dark as soon as it answers";
  setHtml(
    hint,
    moding.busy
      ? `${icon("spinner")} ${esc(moding.label)}`
      : moding.failure
        ? `<span class="bad">${esc(failureMessage(moding.failure, "Not changed"))}</span>`
        : mode.value === "pause"
          ? `Paused${mode.since ? ` since ${esc(clock(mode.since))}` : ""}: the picture stays as it is.`
          : mode.value === "stop"
            ? mode.source === "times" ? `Outside its screen times: ${stopped}. On again at ${esc(view.screenTimes?.from ?? "")}; Play turns it on now.` : `Stopped${mode.since ? ` since ${esc(clock(mode.since))}` : ""}: ${stopped}.`
            : view.screenTimes?.now === "by_hand" ? `Turned on outside its screen times. Stop turns the ${shadow ? "preview" : "display"} dark until ${esc(view.screenTimes.from)}.` : `Pause holds the picture. Stop turns the ${shadow ? "preview" : "display"} dark.`,
  );
}

/** @param {any} view @param {(selector: string) => HTMLElement} q @param {boolean} frozen @param {boolean} mqttBlocked */
function drawBrightness(view, q, frozen, mqttBlocked) {
  if (!root) return;
  const brightness = view.desired?.brightness ?? {};
  const override = brightness.override ?? null;
  const last = view.effective?.lastBrightness ?? null;
  const briOp = opOf("brightness", view);
  const briDisabled = frozen || mqttBlocked || briOp.busy;
  for (const button of root.querySelectorAll('[data-act="bri-mode"]')) {
    const value = button.getAttribute("data-value");
    setAttr(button, "aria-pressed", String(value === (override === null ? "auto" : "override")));
    /** @type {HTMLButtonElement} */ (button).disabled = briDisabled;
    setAttr(button, "title", mqttBlocked ? "Needs MQTT, which is offline" : null);
  }
  const range = /** @type {HTMLInputElement} */ (q('input[type="range"]'));
  range.disabled = override === null || briDisabled;
  const slid = sliding && sliding.key === slotOf("brightness", view) ? sliding.level : null;
  const shownLevel = slid ?? override ?? last ?? 50;
  // The slider has no level of its own either: what is dragged, else what is set. So a display that was replaced, or
  // set from elsewhere, never leaves it at a level the next key or drag would start from.
  if (range.value !== String(shownLevel)) range.value = String(shownLevel);
  const val = q(".range .val");
  setClass(val, `val num${override === null ? " off" : ""}`);
  setHtml(val, esc(percent(slid ?? override ?? last)));
  const hint = q(".bri-hint");
  setHtml(
    hint,
    briOp.busy
      ? `${icon("spinner")} ${esc(briOp.label)}`
      : briOp.failure
        ? `<span class="bad">${esc(failureMessage(briOp.failure, "Not changed"))}</span>`
        : override !== null
          ? `Fixed: stays at ${esc(percent(override))}, whatever the scene asks for.`
          : !view.desired?.scene?.scene
            ? "Auto: the scene sets it, once one runs."
            : last !== null
              ? `Auto: the scene sets it. Last set: ${esc(percent(last))}.`
              : view.health?.state === "starting"
                ? "Auto: the scene sets it, once it runs."
                : "Auto: this scene sets none, so the display keeps its level.",
  );
}

/**
 * The past day the display shows (PIXD-206), for a scene that keeps some.
 * Its buttons are never `disabled`, only marked so: they rest while a day is
 * on its way, and a person who steps through the days with the keyboard
 * keeps the focus.
 *
 * @param {any} view @param {(selector: string) => HTMLElement} q @param {boolean} frozen
 */
function drawHistory(view, q, frozen) {
  const history = view.history ?? null;
  q(".adm-hist").hidden = history === null;
  const own = opOf("history", view);
  if (picked && (!history || frozen || picked.key !== slotOf("history", view) || picked.scene !== (view.desired?.scene?.scene ?? null))) picked = null;
  if (!history) return;
  if (picked && !own.busy) {
    const { day } = picked;
    picked = null;
    if (day !== history.day) {
      setDay(day);
      return;
    }
  }
  // The day asked for stands there at once; when pixdcon refuses it, the one before comes back.
  const day = /** @type {string|null} */ (picked ? picked.day : own.busy ? own.value : history.day);
  const steps = historySteps(history, day);
  setAttr(q(".adm-day"), "aria-busy", String(own.busy));
  for (const [which, to] of /** @type {const} */ ([["previous", steps.previous], ["next", steps.next]])) {
    const button = q(`[data-act="day-${which}"]`);
    setAttr(button, "aria-disabled", String(frozen || own.busy || to === undefined));
    setAttr(button, "data-end", to === undefined ? "" : null);
  }
  setHtml(q(".adm-day-t"), day === null ? "Today" : day === history.last ? "Yesterday" : `${esc(dayText(day))}<span class="adm-day-y"> ${esc(day.slice(0, 4))}</span>`);
  const input = /** @type {HTMLInputElement} */ (q('[data-field="day"]'));
  setAttr(input, "min", history.first);
  setAttr(input, "max", history.last);
  input.disabled = frozen;
  // A day half chosen, on a phone's wheel or typed, stays as it is until another day is shown.
  const box = q(".adm-dayp");
  const held = document.activeElement === input;
  const was = box.getAttribute("data-day") ?? "";
  const moved = !box.hasAttribute("data-day") || was !== (day ?? "");
  // A day that was typed and taken is over with its request, and a field only walked through holds no edit: the
  // display's day stands there again.
  const over = box.getAttribute("data-typing") === "taken" ? !own.busy && !picked : moved && input.value === was && !input.validity?.badInput;
  if (!held || over) setAttr(box, "data-typing", null);
  setAttr(box, "data-day", day ?? "");
  if ((!held || (moved && !box.hasAttribute("data-typing"))) && input.value !== (day ?? "")) input.value = day ?? "";
  const today = q('[data-act="day-today"]');
  // Not to the date: a phone opens its calendar with the focus.
  const rest = q('[data-act="day-previous"]');
  if (day === null && document.activeElement === today) rest.focus();
  today.hidden = day === null;
  setAttr(today, "aria-disabled", String(frozen || own.busy));
  const line = historyLine(view);
  // Retry asks again for what pixdcon refused, or for the day whose data did not come.
  const again = /** @type {string|null} */ (own.failure ? own.value : history.day);
  const failure = own.failure ? failureMessage(own.failure, "Not changed") : line.bad ? line.text : null;
  const hint = q(".hist-hint");
  const inHint = () => Boolean(document.activeElement?.closest(".hist-hint"));
  const retrying = inHint();
  setHtml(
    hint,
    own.busy
      ? `${icon("spinner")} ${esc(own.label)}`
      : failure
        ? `<span class="bad">${esc(failure)}</span> <button class="link" type="button" data-act="day-retry" data-day="${esc(again ?? "")}" aria-disabled="${frozen}">Retry</button>`
        : `${line.spinner ? `${icon("spinner")} ` : ""}${esc(line.text)}`,
  );
  // Retry goes as it is pressed, like Today: the focus stays in the row.
  if (retrying && !(document.activeElement?.isConnected && inHint())) rest.focus();
}

/** A click anywhere on the day opens the browser's calendar; a phone opens its own with the tap, and there this does nothing. @param {HTMLInputElement} input */
function openCalendar(input) {
  try {
    input.showPicker();
  } catch {
    // The field has the focus and takes a typed day.
  }
}

/** Enter saves the screen times. The day is typed: the date field shows instead of the day in words. @param {KeyboardEvent} event */
function onKeydown(event) {
  const input = event.target;
  if (inHours(input) && event.key === "Enter") {
    entered = inputOf("screenHours").value;
    commitHours();
  }
  if (input instanceof HTMLInputElement && input.dataset.field === "day" && /^(\d|Arrow\w+|Backspace|Delete)$/.test(event.key)) typedIs("open", input);
}

/** Emptied key by key, a browser says nothing after the first part is gone: empty is today. @param {KeyboardEvent} event */
function onKeyup(event) {
  const input = event.target;
  if (input instanceof HTMLInputElement && input.dataset.field === "day" && input.value === "" && /^(Backspace|Delete)$/.test(event.key)) takeDay(input);
}

/** @param {HTMLInputElement} input the date field, with a day chosen, typed or taken out */
function takeDay(input) {
  const view = getState().devices.get(name);
  const history = view?.history;
  const day = input.value || null;
  // A day that is still being typed, or outside, is no day yet. Emptied: today.
  if (!history || input.validity?.badInput || (day !== null && (day < history.first || day > history.last))) return;
  typedIs("taken", input);
  pickDay(view, day);
}

/** What is typed in the date field: "open" (being typed), or "taken": a day of it is on its way. @param {"open"|"taken"} state @param {HTMLInputElement} input */
function typedIs(state, input) {
  const box = input.closest(".adm-dayp");
  if (state === "open" || box?.hasAttribute("data-typing")) setAttr(box, "data-typing", state);
}

/** @param {any} view @param {string|null} day a day chosen in the calendar or typed, null: today */
function pickDay(view, day) {
  const own = opOf("history", view);
  if (own.busy) {
    picked = { key: String(slotOf("history", view)), scene: view.desired?.scene?.scene ?? null, day };
    render(getState());
  } else if (day !== view.history.day) setDay(day);
}

/** @param {HTMLElement} [opener] the button that asked for it; none: the address did (#/displays/<name>/recovery) */
function openRecovery(opener) {
  const view = getState().devices.get(name);
  if (!view || dialog || !root) return;
  dialog = openRecoveryDialog(view, opener ?? /** @type {HTMLElement} */ (root.querySelector('.adm-tab[aria-selected="true"]') ?? root));
  const closing = dialog;
  const close = closing.close;
  closing.close = () => {
    close();
    if (dialog === closing) dialog = null;
  };
}

/** @param {Event} event */
function onClick(event) {
  if (event.target instanceof HTMLInputElement && event.target.dataset.field === "day") {
    openCalendar(event.target);
    return;
  }
  const button = /** @type {HTMLElement} */ (event.target).closest?.("[data-act]");
  if (!(button instanceof HTMLButtonElement) || button.disabled || button.getAttribute("aria-disabled") === "true") return;
  switch (button.dataset.act) {
    case "scene":
      chooseScene(button.dataset.scene === "" ? null : String(button.dataset.scene));
      break;
    case "mode":
      setMode(String(button.dataset.mode));
      break;
    case "bri-mode": {
      const view = getState().devices.get(name);
      if (button.dataset.value === "auto") setBrightness(null);
      // Fixed already: its level stays as it is.
      else if ((view?.desired?.brightness?.override ?? null) === null) setBrightness(Math.min(100, Math.max(1, Math.round(view?.effective?.lastBrightness ?? 50))));
      break;
    }
    case "day-previous":
    case "day-next": {
      const history = getState().devices.get(name)?.history;
      const to = history ? historySteps(history, history.day)[button.dataset.act === "day-next" ? "next" : "previous"] : undefined;
      if (to !== undefined) setDay(to);
      break;
    }
    case "day-today":
      setDay(null);
      break;
    case "day-retry":
      setDay(button.dataset.day || null);
      break;
    case "return":
      returnToChoice();
      break;
    case "recovery":
      openRecovery(button);
      break;
    case "adopt":
      adopt();
      break;
    case "field-retry": {
      const field = FIELDS.find((each) => each === button.dataset.for);
      if (!field) break;
      const input = inputOf(field);
      commit(field, input);
      input.focus();
      break;
    }
    case "end-retry": {
      const view = getState().devices.get(name);
      if (view) retryEnd(view, String(button.dataset.scene), getSession());
      render(getState());
      break;
    }
  }
}

/** @param {Event} event */
function onInput(event) {
  const target = event.target;
  if (inHours(target)) {
    hold("screenHours");
    if (entered !== null) {
      entered = null;
      render(getState());
    }
    return;
  }
  if (target instanceof HTMLTextAreaElement) {
    hold(target.dataset.field);
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.field === "brightness") {
    const key = slotOf("brightness");
    if (key && (!sliding || sliding.sent || sliding.key === key)) sliding = { key, level: Number(target.value) };
    render(getState());
    return;
  }
  if (target instanceof HTMLInputElement && target.type !== "checkbox") hold(target.dataset.field);
}

/** Keep what a field of the Display tab holds now. @param {string|undefined} which */
function hold(which) {
  const view = getState().devices.get(name);
  const field = FIELDS.find((each) => each === which);
  if (!view || !field || isSwitch(field) || filledFor !== lifeOf(view)) return;
  const input = inputOf(field);
  // Undone by hand: a browser then reports no change, so nothing of it may wait to be saved later.
  if (input.value === savedText(view, field)) unedited(field, view);
  else {
    const slot = String(slotOf(field, view));
    const held = typed.get(slot);
    typed.set(slot, { value: input.value, sent: false, was: held?.was ?? savedText(view, field), told: held?.told });
  }
}

/** A field is back to what is saved: nothing is left to save or to say about it. @param {typeof FIELDS[number]} field @param {any} view */
function unedited(field, view) {
  const slot = String(slotOf(field, view));
  typed.delete(slot);
  forgetIdle((key) => key === slot);
  render(getState());
}

/** @param {Event} event a committed value: a text field left or Enter, the slider let go, a switch */
function onChange(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return;
  const field = input.dataset.field;
  if (field === "brightness") {
    // Let go after the display was replaced: the level was meant for the one before.
    if (sliding && !sliding.sent && sliding.key !== slotOf("brightness")) {
      sliding = null;
      render(getState());
      return;
    }
    if (sliding) sliding.sent = true;
    setBrightness(Math.round(Number(input.value)));
    return;
  }
  if (field === "day") {
    takeDay(/** @type {HTMLInputElement} */ (input));
    return;
  }
  const known = FIELDS.find((each) => each === field);
  if (known) commit(known, input);
}

/** The screen times are saved when both are left. @param {FocusEvent} event */
function onFocusout(event) {
  if (inHours(event.target) && !inHours(event.relatedTarget)) commitHours();
}

function commitHours() {
  const view = getState().devices.get(name);
  const held = view ? typed.get(String(slotOf("screenHours", view))) : null;
  if (held && !held.sent) commit("screenHours", inputOf("screenHours"));
}

/** Save one field, when it holds something new that can be saved. @param {typeof FIELDS[number]} known @param {Field} input */
function commit(known, input) {
  const view = getState().devices.get(name);
  // A value typed for another life of the display (pixdcon restarted, the display replaced) is not sent to this one.
  if (!view || filledFor !== lifeOf(view)) return;
  // The screen times were turned off meanwhile, and what was typed went with them: there is nothing left to change.
  if (known === "screenHours" && !view.screenTimes && !typed.has(String(slotOf(known, view)))) {
    unedited(known, view);
    return;
  }
  // Being saved, or turned off, just now: not sent, and not taken for sent.
  if (known === "screenHours" && input.disabled) return;
  if ((known === "pollMs" && !pollMsOf(input.value)) || (known === "screenHours" && hoursRefusal(input.value))) {
    render(getState());
    return;
  }
  const value = isSwitch(known) ? /** @type {HTMLInputElement} */ (input).checked : known === "pollMs" ? pollMsOf(input.value) : input.value.trim();
  // Told by a refusal what is saved: the page may still show what was before that.
  const held = typed.get(String(slotOf(known, view)));
  const same = isSwitch(known) || known === "pollMs" ? value === savedField(view, known) : value === (held?.told ? held.was : savedText(view, known));
  if (same) unedited(known, view);
  else patch(known, value);
}

/**
 * Leaving with the cursor still in a field (Back, a key): a browser says
 * "change" only when a field loses the focus, not when it is taken away, so
 * what was typed is saved here, as if the field had been left first.
 */
function commitTyped() {
  const view = getState().devices.get(name);
  if (!root || !view) return;
  for (const field of FIELDS) {
    const held = typed.get(String(slotOf(field, view)));
    if (held && !held.sent) commit(field, inputOf(field));
  }
}

/** @param {string} seconds as typed @returns {number|null} milliseconds; null: not a time the preview takes (1 to 10 s) */
function pollMsOf(seconds) {
  const ms = Math.round(Number(seconds) * 1000);
  return ms >= 1000 && ms <= 10000 ? ms : null;
}

/** The slots of this pane a fresh opening clears of what they last said. */
const PANE_SLOT = new RegExp(`^(${Object.values(SLOTS).join("|")}):`);

/** @param {string} field @param {string} label @param {string} hint @param {string} control @returns {string} one row of the Display tab, the photo frames' look */
function rowHtml(field, label, hint, control) {
  return `<div class="fs-row" data-key="${field}">
    <div class="fs-k"><label class="fs-label" id="adm-p-${field}-l" for="adm-p-${field}">${label}</label><span class="fs-hint">${hint}</span></div>
    <div class="fs-c">${control}<span class="fs-mark adm-mark" role="status" data-mark="${field}"></span></div>
  </div>`;
}

/** @param {typeof TEXTS[number]} field @param {number} most @param {string} [more] @returns {string} */
const textInput = (field, most, more = "") =>
  `<input class="input" id="adm-p-${field}" data-field="${field}" type="text" maxlength="${most}" autocomplete="off"${more}>`;

/** @param {string} field @returns {string} */
const switchInput = (field) =>
  `<label class="sw"><input class="vh" type="checkbox" role="switch" id="adm-p-${field}" data-field="${field}" aria-labelledby="adm-p-${field}-l"><span class="sw-t" aria-hidden="true"></span><span class="sw-l" aria-hidden="true"></span></label>`;

/** @param {"from"|"to"} part @param {string} more @returns {string} */
const timeInput = (part, more) => `<input class="input num fs-time"${more} data-hours="${part}" type="time" required>`;

/** @returns {string} the pane, empty: draw() fills it */
const paneHtml = () => `
  <div class="missing adm-none" role="status" hidden></div>
  <div class="adm-body">
    <header class="adm-head">
      <div class="adm-pvw">
        <a class="adm-enl" title="Enlarge" tabindex="-1" aria-hidden="true"><div class="adm-pv px"></div></a>
        <div class="adm-cap"><span class="num cap-text"></span><a class="link">${icon("expand")}Enlarge</a></div>
      </div>
      <div class="adm-ht">
        <h2 class="adm-name" tabindex="-1"></h2>
        <p class="adm-hw"></p>
        <div class="p-frames adm-chips" role="group" aria-label="Status"></div>
        <div class="adm-ctl">
          <div class="blk"><h3 id="adm-mode-h">Mode</h3>
            <div class="seg" role="group" aria-labelledby="adm-mode-h"><button type="button" data-act="mode" data-mode="play">${icon("play")}Play</button><button type="button" data-act="mode" data-mode="pause">${icon("pause")}Pause</button><button type="button" data-act="mode" data-mode="stop">${icon("stop")}Stop</button></div>
            <p class="hint mode-hint" role="status"></p>
          </div>
          <div class="blk"><h3 id="adm-bri-h">Brightness</h3>
            <div class="seg" role="group" aria-labelledby="adm-bri-h"><button type="button" data-act="bri-mode" data-value="auto">Auto</button><button type="button" data-act="bri-mode" data-value="override">Fixed</button></div>
            <div class="range"><input type="range" min="1" max="100" step="1" value="50" data-field="brightness" aria-label="Fixed brightness in percent"><span class="val num off"></span></div>
            <p class="hint bri-hint" role="status"></p>
          </div>
          <div class="blk adm-hist" hidden><h3 id="adm-hist-h">History</h3>
            <div class="adm-dayr" role="group" aria-labelledby="adm-hist-h">
              <div class="seg adm-day"><button type="button" data-act="day-previous" aria-label="Previous day" title="Previous day">${icon("left")}</button><span class="adm-dayp"><input type="date" data-field="day" aria-label="Day to show" aria-describedby="adm-day-t" title="Choose a day"><span class="adm-day-b">${icon("calendar")}<span class="adm-day-t" id="adm-day-t"></span></span></span><button type="button" data-act="day-next" aria-label="Next day" title="Next day">${icon("right")}</button></div>
              <button class="btn" type="button" data-act="day-today" hidden>Today</button>
            </div>
            <p class="hint hist-hint" role="status"></p>
          </div>
        </div>
      </div>
    </header>
    <p class="adm-cond" role="status"></p>
    <div class="adm-tabw"></div>
    <div class="adm-tabp" role="tabpanel" aria-label="Content" data-panel="shows">
      <div class="adm-nowh"></div>
      <p class="scene-note"></p>
      <ul class="adm-choices"></ul>
      <p class="adm-fail scene-below" role="alert"></p>
    </div>
    <div class="adm-tabp" role="tabpanel" aria-label="Settings" data-panel="scene" hidden>
      <section class="adm-opts settings-host" aria-labelledby="h-settings"></section>
    </div>
    <div class="adm-tabp" role="tabpanel" aria-label="Display" data-panel="settings" hidden>
      <p class="adm-lead adm-unlisted" hidden>This display is not in config.json, so there is nothing to save these in. Add it first.</p>
      <div class="p-frames adm-pform"><div class="fs adm-form">
        <fieldset class="fs-g"><legend>Name and room</legend>
          ${rowHtml("displayName", "Name", "What you call this display.", textInput("displayName", 60))}
          ${rowHtml("room", "Room", "The list of displays is sorted by room.", `${textInput("room", 40, ` list="adm-p-rooms" placeholder="${NO_ROOM}"`)}<datalist id="adm-p-rooms"></datalist>`)}
          ${rowHtml("comment", "Note", "For you. Shown only here.", `<textarea class="input" id="adm-p-comment" data-field="comment" rows="2" autocomplete="off"></textarea>`)}
        </fieldset>
        <fieldset class="fs-g"><legend>Screen times</legend>
          ${rowHtml("screenTimes", "Only at set times", "Outside them the display is dark. Play still turns it on.", switchInput("screenTimes"))}
          ${rowHtml("screenHours", "On from", "Saved when you leave the two times.", `<span class="fs-times">${timeInput("from", ' id="adm-p-screenHours"')}<span class="t3">to</span>${timeInput("to", ' aria-label="On until"')}</span>`)}
        </fieldset>
        <fieldset class="fs-g"><legend>Preview on this page</legend>
          ${rowHtml("showGrid", "Pixel grid", "Fine lines between the pixels.", switchInput("showGrid"))}
          ${rowHtml("pollMs", "Refresh every", "How often pixdcon reads this display’s screen.", `<span class="fs-num"><input class="input num" id="adm-p-pollMs" data-field="pollMs" type="number" inputmode="decimal" min="1" max="10" step="0.1" required><span class="fs-unit">s</span></span>`)}
        </fieldset>
      </div></div>
    </div>
    <div class="adm-tabp" role="tabpanel" aria-label="Advanced" data-panel="advanced" hidden>
      <section class="adm-sec" aria-labelledby="adm-why-h"><h3 id="adm-why-h">What it shows and why</h3>
        <dl class="why">
          <dt class="k k-now">Showing now</dt><dd class="v v-now"></dd>
          <dt class="k">Set by</dt><dd class="v v-src"></dd>
          <dt class="k">Status</dt><dd class="v v-disp"></dd>
          <dt class="k">Your choice</dt><dd class="v v-choice"></dd>
        </dl>
      </section>
      <section data-part="overlays" aria-labelledby="h-ov"></section>
      <section class="adm-sec" aria-labelledby="adm-facts-h"><h3 id="adm-facts-h">How it runs</h3><dl class="facts adm-facts"></dl></section>
      <section class="adm-sec" aria-labelledby="adm-help-h"><h3 id="adm-help-h">Help and changes</h3>
        <p class="adm-lead">To change its address or type, or to remove this display, edit config.json.</p>
        <div class="adm-links"><button class="btn" type="button" data-act="recovery">${icon("info")}Troubleshooting</button><a class="btn" href="#/system/config">${icon("file")}Edit config.json</a></div>
      </section>
    </div>
  </div>`;

export const page = {
  /** @param {HTMLElement} target @param {Record<string, string>} params name, tab, recovery */
  mount(target, params) {
    entered = null;
    root = target;
    name = params.name;
    tab = tabOf(params.tab);
    wantRecovery = params.recovery === "1";
    // A fresh opening: what this display's idle controls said before is gone;
    // an operation that runs keeps its slot, and its outcome is said when it
    // comes. A failed end of a preview stays until it is retried or replaced,
    // and a field's refusal as long as the field still holds what was refused.
    forgetIdle((key) => PANE_SLOT.test(key) && !typed.has(key) && key.slice(key.indexOf(":") + 1).startsWith(`${name}@`));
    refocus = null;
    sliding = null;
    picked = null;
    previewFailure = null;
    filledFor = "";
    root.innerHTML = paneHtml();
    // The overrides that act on this display, where they act (PIXD-114): the
    // view System uses for the rest, mounted here for this one display and
    // gone while it has none.
    overlaysView.mount(/** @type {HTMLElement} */ (root.querySelector('[data-part="overlays"]')), { device: name });
    root.addEventListener("click", onClick);
    root.addEventListener("input", onInput);
    root.addEventListener("change", onChange);
    root.addEventListener("focusout", onFocusout);
    root.addEventListener("keydown", onKeydown);
    root.addEventListener("keyup", onKeyup);
    unsubscribe = subscribe((state) => state, render);
  },
  /** Another tab of the same display, or its help (another display is another mount). @param {Record<string, string>} params */
  update(params) {
    tab = tabOf(params.tab);
    // The help has an address: leaving it (Back) closes the dialog, coming to it opens one, unless one is open.
    if (params.recovery !== "1") dialog?.close();
    wantRecovery = params.recovery === "1" && !dialog;
    render(getState());
  },
  unmount() {
    unsubscribe?.();
    unsubscribe = null;
    picked = null;
    commitTyped();
    dialog?.close();
    dialog = null;
    overlaysView.unmount();
    closeForm();
    preview?.destroy();
    preview = null;
    previewKey = "";
    if (root) {
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      root.removeEventListener("change", onChange);
      root.removeEventListener("focusout", onFocusout);
      root.removeEventListener("keydown", onKeydown);
      root.removeEventListener("keyup", onKeyup);
      root.replaceChildren();
    }
    root = null;
  },
};
