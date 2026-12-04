/* global document, location, HTMLButtonElement, HTMLFormElement */
/**
 * Page: Settings (the route is still #/config).
 * Approved mockups: pixd-config-{default,edit} (PIXD-81, -v1-approved-2026-11-16).
 *
 * Devices list with Edit (display name, comment, preview poll, pixel grid), Add device, registered scenes, theme for this browser. Name, type, address and removal stay in the raw config.
 *
 * No duplicates (PIXD-114): Devices already lists the displays, so the app
 * never shows this page's device table as a list. `params.view` picks what
 * is mounted:
 *  - "settings", the page #/config: Add device, Scenes, the MQTT overlays of
 *    the whole config (pages/overlays.js, mounted here) and the theme
 *  - "device", the page #/devices/<name>/edit a Device page's Edit opens:
 *    the one row of `params.device` with its editor open, under a crumb
 *    back to that display
 *  - none: everything, as the page was; the contract tests drive it so, and
 *    the rows, the editor and the operations are the same in every view
 *
 * Tick, item 8: a device that exists only in the MQTT config overlay shows
 * "from the MQTT config overlay · not saved" in its row, with the action
 * "Add to config.json" (POST …/adopt) where Edit would be: its settings
 * have no entry in config.json to be saved into until it is added.
 *
 * Device settings save per device and answer with the applied values, so
 * the form never falls back to old values (S-1); the answer goes through
 * the store's fence like every other view.
 *
 * Owner: UI worker.
 */

import { request } from "../api.js";
import { deviceSlot, forgetIdle, op, start } from "../ops.js";
import { icon, setHtml, setStatusLine } from "../dom.js";
import { clock, esc, failureMessage } from "../format.js";
import { applyAnswer, getState, subscribe } from "../store.js";
import { savedTheme, setTheme } from "../theme.js";
import { pageCondition, sceneName } from "../view/model.js";
import { page as overlaysView } from "./overlays.js";

/** @type {HTMLElement|null} */
let root = null;
/** @type {(() => void)|null} */
let unsubscribe = null;
/** The device whose row is open for editing. @type {string|null} */
let open = null;
/** Counts the openings of the page: what an answer does to the page's own state (the open row, the form) belongs to the opening it was sent from. */
let openings = 0;
/** Each row visit and each edit is distinct, even when the values return. */
let visits = 0;
let revision = 0;
let addRevision = 0;
/** What is mounted: the page #/config, one display's row on its Device page, or everything. @type {"settings"|"device"|"all"} */
let mounted = "all";
/** The display of the "device" view. @type {string|null} */
let only = null;

/**
 * The displays whose rows the mounted view lists.
 *
 * @param {import("../store.js").ClientState} state
 * @returns {any[]} DeviceView[]
 */
const listed = (state) => [...state.devices.values()].filter((device) => only === null || device.name === only);

const typeName = (/** @type {string} */ type) =>
  type === "pixoo" ? "Pixoo64" : type === "ulanzi" ? "Ulanzi / AWTRIX" : type;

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
    text: `config.json reloaded at ${clock(reload?.at ?? config.loadedAt)} · ${count} ${count === 1 ? "device" : "devices"} running`,
    icon: "check",
  };
}

/**
 * @param {import("../store.js").ClientState} state
 * @param {any} view
 * @returns {string}
 */
function rowHtml(state, view) {
  const scene = view.desired?.scene ?? {};
  const choice = view.desired?.choice ?? {};
  const isOpen = open === view.name;
  const choiceName = choice.scene ? sceneName(state, choice.scene, view.type) : "None";
  let choiceCell = esc(choiceName);
  if (view.origin === "blob")
    choiceCell += `<span class="ovm">${icon("layers")} from the MQTT config overlay · not saved</span>`;
  else if ((scene.source === "overlay" || scene.source === "blob") && scene.scene !== choice.scene)
    choiceCell += `<span class="ovm">showing ${esc(sceneName(state, scene.scene, view.type))} from an MQTT overlay</span>`;
  let action;
  // Add to config.json and Save of a row are operations in the slots of
  // the device's life (ops.js): adopt is the Device page's slot too.
  const adopting = op(deviceSlot("adopt", view));
  if (view.origin === "blob") {
    // A display that exists only in the MQTT config overlay has no entry to save into yet: its row offers to add it, on its own edit page too.
    const busy = adopting.busy;
    action = `<button class="link" type="button" data-act="adopt" data-device="${esc(view.name)}"${busy ? " disabled" : ""}>${busy ? `${icon("spinner")}Adding…` : "Add to config.json"}</button>`;
  } else
    action = `<button class="btn" type="button" data-act="edit" data-device="${esc(view.name)}" aria-expanded="${isOpen}">${icon("edit")}Edit</button>`;
  const row = `<div class="ct-row${isOpen ? " open" : ""}" role="row">
        <span role="cell" class="mono" style="font-size:12.5px">${esc(view.name)}</span>
        <span role="cell">${view.displayName ? esc(view.displayName) : `<span class="t3">—</span>`}</span>
        <span role="cell">${esc(typeName(view.type))}</span>
        <span role="cell" class="mono" style="font-size:12.5px">${esc(view.desired?.address?.value ?? "")}</span>
        <span role="cell">${choiceCell}</span>
        <span role="cell" class="act">${action}</span>
      </div>`;
  // Why "Add to config.json" did not go through, under the row whose action it is: also while the row's editor is open
  // (the edit page of one display opens it), where the note is the open block's middle part.
  const adoptNote = adopting.failure && view.origin === "blob"
    ? `<div class="slot${isOpen ? " ct-note open" : ""}" style="color:var(--bad)">${esc(failureMessage(adopting.failure, "Not added"))}</div>`
    : "";
  if (!isOpen) return row + adoptNote;
  return row + adoptNote + editHtml(view);
}

/** @param {any} view @returns {string} the open row: B-079's dialog as a row (pixd-config-edit) */
function editHtml(view) {
  const patching = op(deviceSlot("patch", view));
  const busy = patching.busy;
  const outcome = patching.failure ? { text: failureMessage(patching.failure, "Not saved"), bad: true } : null;
  const poll =
    view.type === "ulanzi"
      ? `<label>Preview poll (ms)<input class="input mono num" style="width:128px" type="number" name="pollMs" min="1000" max="10000" step="500" value="${esc(view.preview?.pollMs ?? 2000)}"><span class="hint">1000 – 10 000. How often the preview reads this display’s screen.</span></label>`
      : "";
  return `<div class="ct-edit" role="row"><div role="cell">
        <form class="ef" data-device="${esc(view.name)}" data-owner="${esc(deviceSlot("patch", view))}">
          <label>Display name<input class="input" name="displayName" value="${esc(view.displayName ?? "")}"></label>
          <label>Comment<textarea class="input" name="comment" placeholder="Where it hangs, what it is for">${esc(view.comment ?? "")}</textarea></label>
          ${poll}
          <label>Preview grid<span class="check" style="font-weight:400;color:var(--text)"><input type="checkbox" name="showGrid"${view.preview?.showGrid ? " checked" : ""}>Show pixel separators in previews</span></label>
        </form>
        <div class="ef-f"><span class="slot"${outcome?.bad ? ' style="color:var(--bad)"' : ""}>${outcome ? esc(outcome.text) : `Name, type and IP address, and removing the device: in the <a class="link" style="font-size:12px" href="#/config/raw">raw config.json</a>.`}</span><button class="btn" type="button" data-act="cancel">Cancel</button><button class="btn primary" type="button" data-act="patch" data-device="${esc(view.name)}"${busy ? " disabled" : ""}>${busy ? `${icon("spinner")}Saving…` : `${icon("save")}Save`}</button></div>
      </div></div>`;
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
  if (mounted !== "settings") renderDevices(state, q);
  if (mounted === "device") {
    // The way back is called what the display is called.
    const shown = only === null ? undefined : state.devices.get(only);
    if (shown) q(".crumb-t").textContent = shown.displayName || shown.name;
    return;
  }
  renderRest(state, q);
}

/**
 * The device rows of the view, and the open editor.
 *
 * @param {import("../store.js").ClientState} state
 * @param {(selector: string) => HTMLElement} q
 */
function renderDevices(state, q) {
  if (!root) return;
  // An open row keeps what is typed in it: it is written again only when it opens or closes.
  const editing = root.querySelector(".ct-edit form");
  const typing = editing && editing.contains(document.activeElement);
  const editedView = open ? state.devices.get(open) : null;
  const sameEditor = editing && editedView && editing.getAttribute("data-owner") === deviceSlot("patch", editedView);
  if (!typing && !sameEditor)
    setHtml(q(".ct-body"), listed(state).map((view) => rowHtml(state, view)).join(""));
  else if (editedView) {
    // Slot feedback changes independently of the editor. Keep its fields
    // and focused button through an old operation's outcome or a live update.
    const feedback = document.createElement("div");
    feedback.innerHTML = listed(state).map((view) => rowHtml(state, view)).join("");
    const nextButton = /** @type {HTMLButtonElement} */ (feedback.querySelector('[data-act="patch"]'));
    const button = /** @type {HTMLButtonElement} */ (q('.ef-f [data-act="patch"]'));
    button.disabled = nextButton.disabled;
    setHtml(button, nextButton.innerHTML);
    const slot = q(".ef-f .slot");
    const nextSlot = /** @type {HTMLElement} */ (feedback.querySelector(".ef-f .slot"));
    slot.setAttribute("style", nextSlot.getAttribute("style") ?? "");
    setHtml(slot, nextSlot.innerHTML);
    const editor = /** @type {HTMLElement} */ (editing?.closest(".ct-edit"));
    const body = q(".ct-body");
    // These partial edits bypass setHtml, so dom.js's written cache still
    // holds the last full .ct-body write. Future partial edits here must
    // go through setHtml or invalidate that cache.
    const priorRows = [...body.children];
    const rows = Array.from(feedback.children, (row) => row.matches(".ct-edit") ? editor : row);
    let next = null;
    for (const row of rows.reverse()) {
      if (row !== editor) body.insertBefore(row, next);
      next = row;
    }
    for (const row of priorRows) if (row !== editor) row.remove();
  }
}

/**
 * Scenes, Add device and the theme.
 *
 * @param {import("../store.js").ClientState} state
 * @param {(selector: string) => HTMLElement} q
 */
function renderRest(state, q) {
  if (!root) return;
  const scenes = state.scenes ?? [];
  setHtml(
    q(".st-body"),
    scenes
      .map(
        (/** @type {any} */ scene) =>
          `<div class="st-row" role="row"><span role="cell" class="mono" style="font-size:12.5px">${esc(scene.key)}</span><span role="cell">${esc(scene.pretty_name || scene.name || scene.key)}${scene.status === "broken" ? ` <span style="color:var(--bad);font-size:12px">· broken: ${esc(scene.error ?? "")}</span>` : ""}</span><span role="cell">${esc(scene.deviceType === "pixoo" ? "Pixoo64" : scene.deviceType === "ulanzi" ? "Ulanzi" : "any")}</span><span role="cell" class="mono t2" style="font-size:12px">${esc(scene.path)}${scene.pathSource && scene.pathSource !== "config" ? ` <span style="color:var(--ovr)">· from an MQTT overlay</span>` : ""}</span></div>`,
      )
      .join(""),
  );
  addState();
  const theme = savedTheme();
  for (const button of root.querySelectorAll("#theme-seg button"))
    button.setAttribute("aria-pressed", String(button.getAttribute("value") === theme));
}

/** On the edit page of one display (#/devices/<name>/edit): go back to that display's page. Elsewhere nothing. */
function backToDisplay() {
  if (only !== null && root) location.hash = `#/devices/${encodeURIComponent(only)}`;
}

/** @param {string} name */
function patch(name) {
  const form = /** @type {HTMLFormElement|null} */ (root?.querySelector(`.ct-edit form`) ?? null);
  const view = getState().devices.get(name);
  if (!form || !view) return;
  const data = new FormData(form);
  /** @type {Record<string, unknown>} */
  const preview = { showGrid: data.get("showGrid") === "on" };
  if (data.has("pollMs")) preview.pollMs = Number(data.get("pollMs"));
  const key = deviceSlot("patch", view);
  const mine = openings;
  start(
    key,
    async () =>
      applyAnswer(
        await request("PATCH", `/api/v2/devices/${encodeURIComponent(name)}`, {
          resource: `device:${name}`,
          key,
          body: { displayName: String(data.get("displayName") ?? ""), comment: String(data.get("comment") ?? ""), preview },
        }),
      ),
    {
      device: name,
      owns: {
        opening: () => openings,
        visit: () => visits,
        revision: () => revision,
        membership: () => getState().devices.get(name)?.origin,
      },
      effects: { slot: ["epoch", "membership"], done: ["epoch", "opening", "visit", "revision", "membership"] },
      retireOnChange: true,
      label: "Saving…",
      done: () => {
        // The row closes, in the opening that saved it.
        if (mine === openings && open === name) open = null;
        if (root?.contains(document.activeElement)) /** @type {HTMLElement|null} */ (document.activeElement)?.blur?.();
        // Saved on the edit page of one display: back to that display, which shows what was saved.
        if (mine === openings) backToDisplay();
      },
    },
  );
  render(getState());
}

/** @param {string} name */
function adopt(name) {
  const view = getState().devices.get(name);
  if (!view) return;
  const key = deviceSlot("adopt", view);
  start(key, async () =>
    applyAnswer(
      await request("POST", `/api/v2/devices/${encodeURIComponent(name)}/adopt`, {
        resource: `device:${name}`,
        key,
        body: {},
      }),
    ),
  { device: name, owns: { membership: () => getState().devices.get(name)?.origin }, effects: { slot: ["epoch", "membership"] }, retireOnChange: true, label: "Adding…" });
  render(getState());
}

/**
 * Add device, in the slot `add-device` that the Devices page's empty state
 * shares.
 *
 * @param {HTMLFormElement} form
 */
function addDevice(form) {
  const data = new FormData(form);
  const mine = openings;
  start(
    "add-device",
    async () =>
      applyAnswer(
        await request("POST", "/api/v2/devices", {
          resource: `device:${data.get("name")}`,
          key: "add-device",
          body: { name: data.get("name"), type: data.get("type"), ip: data.get("ip") },
        }),
      ),
    {
      owns: { opening: () => openings, revision: () => addRevision },
      effects: { done: ["epoch", "opening", "revision"] },
      label: "Adding…",
      done: () => {
        if (mine === openings) /** @type {HTMLFormElement|null} */ (root?.querySelector("form.addf"))?.reset();
      },
      note: () => `Added ${data.get("name")}. pixdcon saved it to config.json and starts it now. Choose its scene on the device page.`,
    },
  );
  render(getState());
}

/**
 * Add device from its slot: busy label, the failure beside the button, or
 * what the last add said.
 */
function addState() {
  const form = /** @type {HTMLFormElement|null} */ (root?.querySelector("form.addf") ?? null);
  const slot = /** @type {HTMLElement|null} */ (root?.querySelector("#add .slot") ?? null);
  if (!form || !slot) return;
  const adding = op("add-device");
  const button = /** @type {HTMLButtonElement} */ (form.querySelector("button"));
  button.disabled = adding.busy || !ready(form);
  setHtml(button, adding.busy ? `${icon("spinner")}Adding…` : `${icon("plus")}Add device`);
  setHtml(
    slot,
    adding.failure
      ? `<span style="color:var(--bad);display:inline-flex;align-items:center;gap:6px">${icon("alert")}${esc(adding.failure)}</span>`
      : esc(adding.note ?? "pixdcon saves the device to config.json and starts it right away. Choose its scene on the device page."),
  );
}

/** @param {HTMLFormElement} form @returns {boolean} */
function ready(form) {
  const filled = (/** @type {string} */ field) =>
    String(/** @type {HTMLInputElement|null} */ (form.querySelector(`input[name="${field}"]`))?.value ?? "").trim() !== "";
  return filled("name") && filled("ip");
}

/** @param {Event} event */
function onClick(event) {
  const button = /** @type {HTMLElement} */ (event.target).closest?.("button");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return;
  if (button.closest("#theme-seg")) {
    setTheme(/** @type {"system"|"light"|"dark"} */ (button.getAttribute("value") ?? "system"));
    render(getState());
    return;
  }
  switch (button.dataset.act) {
    case "edit":
      visits += 1;
      open = open === button.dataset.device ? null : String(button.dataset.device);
      forgetIdle((key) => key.startsWith("patch:"));
      render(getState());
      break;
    case "cancel":
      visits += 1;
      open = null;
      render(getState());
      // The edit page of one display is its editor: closed, the way leads back to the display.
      backToDisplay();
      break;
    case "patch":
      patch(String(button.dataset.device));
      break;
    case "adopt":
      adopt(String(button.dataset.device));
      break;
  }
}

/** @param {Event} event */
function onInput(event) {
  if (/** @type {HTMLElement} */ (event.target).closest?.(".ct-edit form")) revision += 1;
  const form = /** @type {HTMLElement} */ (event.target).closest?.("form.addf");
  if (form instanceof HTMLFormElement) { addRevision += 1; addState(); }
}

/** @param {Event} event */
function onSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (form.classList.contains("addf") && ready(form)) addDevice(form);
}

/** @type {import("../router.js").Page} */
export const page = {
  mount(target, params) {
    root = target;
    mounted = ["settings", "device", "scenes", "overlays", "theme"].includes(String(params.view)) ? /** @type {any} */ (params.view) : "all";
    only = mounted === "device" ? String(params.device ?? "") : null;
    // "one": the edit page of one display, where the row's own Edit has nothing to open.
    root.className = only !== null ? "p-config one" : "p-config";
    // The edit page of one display opens with its editor open.
    open = only !== null ? only : params.open && params.open !== "add" ? params.open : null;
    openings += 1;
    visits += 1;
    // A fresh opening: what idle rows said before is gone; an operation that
    // runs keeps its slot and says its outcome when it comes.
    forgetIdle((key) => /^(patch|adopt):/.test(key) || key === "add-device");
    const devices = (/** @type {string} */ heading, /** @type {string} */ style) => `
  <section class="sec" aria-labelledby="h-cd"${style}>
    <div class="sec-h"><h2 id="h-cd">${heading}</h2><span class="t3">Saved in config.json; a change restarts only that device. To remove a device or change its IP or type, use the <a class="link" style="font-size:12px" href="#/config/raw">raw config.json</a>.</span></div>
    <div role="table" aria-labelledby="h-cd">
      <div class="ct-head" role="row"><span role="columnheader">Name</span><span role="columnheader">Display name</span><span role="columnheader">Type</span><span role="columnheader">IP address</span><span role="columnheader">Your scene choice</span><span role="columnheader"><span class="vh">Action</span></span></div>
      <div class="ct-body" role="rowgroup"></div>
    </div>
  </section>`;
    // System's sections (PIXD-149): one section of the settings page each, under its own heading.
    const scenesHtml = `
  <section class="sec" aria-labelledby="h-sc">
    <div class="sec-h"><h2 id="h-sc">Scenes</h2><span class="t3">Scene files registered in config.json. A changed file reloads by itself.</span></div>
    <div role="table" aria-labelledby="h-sc">
      <div class="st-head" role="row"><span role="columnheader">Key</span><span role="columnheader">Name</span><span role="columnheader">For</span><span role="columnheader">File</span></div>
      <div class="st-body" role="rowgroup"></div>
    </div>
  </section>`;
    const themeHtml = `
  <section class="sec" aria-labelledby="h-ui">
    <div class="sec-h"><h2 id="h-ui">This browser</h2></div>
    <div class="pref"><span>Theme</span><div class="seg" id="theme-seg" role="group" aria-label="Theme"><button type="button" value="system">System</button><button type="button" value="light">Light</button><button type="button" value="dark">Dark</button></div><span class="t3">Stored in this browser only.</span></div>
  </section>`;
    const section = (/** @type {string} */ title, /** @type {string} */ body) => `
  <div class="head"><h1 tabindex="-1">${title}</h1><span class="sub" role="status"></span></div>${body}`;
    if (mounted === "scenes" || mounted === "overlays" || mounted === "theme")
      root.innerHTML =
        mounted === "scenes" ? section("Scenes", scenesHtml)
        : mounted === "theme" ? section("Theme", themeHtml)
        : section("MQTT overlays", `<section data-part="overlays" aria-labelledby="h-ov"></section>`);
    else
    root.innerHTML = only !== null
      ? `
  <a class="crumb" href="#/devices/${encodeURIComponent(only)}">${icon("left")}<span class="crumb-t">${esc(only)}</span></a>
  <div class="head"><h1 tabindex="-1">Edit display</h1><span class="sub" role="status"></span></div>${devices("In config.json", ' style="margin-top:12px"')}`
      : `
  <div class="head"><h1 tabindex="-1">Settings</h1><span class="sub" role="status"></span><div class="right"><a class="btn" href="#/system/config">${icon("file")}Raw config.json</a></div></div>${mounted === "all" ? devices("Devices", ' style="margin-top:12px"') : ""}
  <section class="sec" id="add" aria-labelledby="h-add">
    <div class="sec-h"><h2 id="h-add">Add device</h2></div>
    <div style="padding-top:14px"><form class="addf" aria-label="Add device">
      <label>Name<input class="input mono" name="name" placeholder="ulanzi-58" autocomplete="off"></label>
      <label>Type<span class="select"><select name="type"><option value="ulanzi">Ulanzi / AWTRIX (32×8)</option><option value="pixoo">Pixoo64 (64×64)</option></select>${icon("down", "")}</span></label>
      <label>IP address<input class="input mono" name="ip" placeholder="192.168.1.xx" autocomplete="off" inputmode="decimal"></label>
      <button class="btn primary" type="submit" disabled>${icon("plus")}Add device</button>
    </form></div>
    <div class="slot" role="status" style="margin-top:10px">pixdcon saves the device to config.json and starts it right away. Choose its scene on the device page.</div>
  </section>
  <section class="sec" aria-labelledby="h-sc">
    <div class="sec-h"><h2 id="h-sc">Scenes</h2><span class="t3">Scene files registered in config.json. A changed file reloads by itself.</span></div>
    <div role="table" aria-labelledby="h-sc">
      <div class="st-head" role="row"><span role="columnheader">Key</span><span role="columnheader">Name</span><span role="columnheader">For</span><span role="columnheader">File</span></div>
      <div class="st-body" role="rowgroup"></div>
    </div>
  </section>
  ${mounted === "settings" ? `<section data-part="overlays" aria-labelledby="h-ov"></section>` : ""}
  <section class="sec" aria-labelledby="h-ui">
    <div class="sec-h"><h2 id="h-ui">This browser</h2></div>
    <div class="pref"><span>Theme</span><div class="seg" id="theme-seg" role="group" aria-label="Theme"><button type="button" value="system">System</button><button type="button" value="light">Light</button><button type="button" value="dark">Dark</button></div><span class="t3">Stored in this browser only.</span></div>
  </section>`;
    root.addEventListener("click", onClick);
    root.addEventListener("input", onInput);
    root.addEventListener("change", onInput);
    root.addEventListener("submit", onSubmit);
    unsubscribe = subscribe((state) => state, render);
    // The overlays no display's page shows: the config overlays, and the topics pixdcon listens on.
    if (mounted === "settings" || mounted === "overlays") overlaysView.mount(/** @type {HTMLElement} */ (root.querySelector('[data-part="overlays"]')), { rest: "1" });
    if (params.open === "add") {
      root.querySelector("#add")?.scrollIntoView();
      /** @type {HTMLInputElement|null} */ (root.querySelector('#add input[name="name"]'))?.focus();
    }
  },
  unmount() {
    openings += 1;
    unsubscribe?.();
    unsubscribe = null;
    if (mounted === "settings" || mounted === "overlays") overlaysView.unmount();
    mounted = "all";
    only = null;
    if (root) {
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      root.removeEventListener("change", onInput);
      root.removeEventListener("submit", onSubmit);
    }
    root = null;
  },
};

