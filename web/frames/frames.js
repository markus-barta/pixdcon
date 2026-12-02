/* global document, HTMLElement, HTMLInputElement, CSS, confirm */
/**
 * Page /frames.html (PIXD-136). Photo frames that fetch from pixdcon: the iCloud
 * album they show, pairing requests to accept, and per frame its state,
 * settings (a form built from the frame's schema), commands and preview.
 *
 * A page of its own beside the device app (web/js), which it does not load:
 * the frames live outside the device store and its ordering model. It asks
 * GET /api/v2/frames itself, every 5 s, and redraws. It shares app.css and
 * the pure helpers dom.js and format.js. A
 * card that is being edited is not redrawn until it is saved or left
 * unchanged, so a poll never takes a half-typed value away.
 *
 * Contract of the frames: PAIMOS knowledge `guideline photo-frame-client-api`.
 *
 * Owner: UI worker.
 */

import { icon } from "../js/dom.js";
import { ago, esc } from "../js/format.js";

const POLL_MS = 5000;

/** Labels for the settings both frame types know; others show their key. */
const LABELS = {
  interval_min: "Change every (minutes)",
  interval: "Change every (seconds)",
  night: "Night pause",
  sync_at: "Daily sync at",
  battery_mah: "Battery (mAh)",
  order: "Order",
  fit: "Display",
  orientation: "Orientation (°)",
  date: "Date",
  gamma: "E-paper gamma",
  night_brightness: "Night brightness",
  brightness: "Day brightness",
};

/** @type {HTMLElement|null} */
let root = null;
/** @type {any} */
let last = null;
let message = "";
/** Frames whose form has unsaved edits. @type {Set<string>} */
const editing = new Set();

/**
 * @param {string} method @param {string} path @param {unknown} [body]
 * @returns {Promise<any>}
 */
async function call(method, path, body) {
  const headers =
    method === "GET"
      ? { Accept: "application/json" }
      : { Accept: "application/json", "Content-Type": "application/json" };
  const response = await fetch(path, {
    method,
    headers,
    cache: "no-store",
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `pixdcon answered ${response.status}`);
  return data;
}

/** @param {string} text */
function say(text) {
  message = text;
  const slot = root?.querySelector(".fr-msg");
  if (slot) slot.textContent = text;
}

async function refresh() {
  try {
    last = await call("GET", "/api/v2/frames");
    render();
  } catch (error) {
    say(`Could not load the frames: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** @param {number|null|undefined} at */
function seen(at) {
  return at ? ago(at, Date.now()) : "never";
}

/** @param {string} key @param {any} spec @param {unknown} value */
function fieldHtml(key, spec, value) {
  const id = `f-${key}`;
  const label = `<label for="${id}">${esc(LABELS[/** @type {keyof typeof LABELS} */ (key)] ?? key)}</label>`;
  if (spec.kind === "enum") {
    const options = spec.values
      .map((/** @type {string|number} */ v) => `<option value="${esc(JSON.stringify(v))}"${v === value ? " selected" : ""}>${esc(String(v))}</option>`)
      .join("");
    return `${label}<select id="${id}" name="${esc(key)}" data-kind="enum">${options}</select>`;
  }
  if (spec.kind === "range") {
    const step = spec.step ?? (spec.to - spec.from) / 20;
    return `${label}<span class="fr-range"><input id="${id}" name="${esc(key)}" data-kind="number" type="range" min="${spec.from}" max="${spec.to}" step="${step}" value="${esc(String(value))}"><output>${esc(String(value))}</output></span>`;
  }
  if (spec.kind === "int") {
    const list = spec.presets ? `<datalist id="${id}-p">${spec.presets.map((/** @type {number} */ p) => `<option value="${p}">`).join("")}</datalist>` : "";
    return `${label}<span><input id="${id}" name="${esc(key)}" data-kind="int" type="number" min="${spec.min}" max="${spec.max}" step="1" value="${esc(String(value))}"${spec.presets ? ` list="${id}-p"` : ""}>${list}</span>`;
  }
  if (spec.kind === "time")
    return `${label}<input id="${id}" name="${esc(key)}" data-kind="time" type="time" value="${esc(String(value))}">`;
  if (spec.kind === "window") {
    const window = /** @type {{start: string, end: string}|null} */ (value);
    const on = window !== null;
    return `${label}<span class="fr-window" data-window="${esc(key)}"><label><input type="checkbox" data-part="on"${on ? " checked" : ""}> on</label><input type="time" data-part="start" value="${esc(window?.start ?? "23:00")}"><span class="t3">to</span><input type="time" data-part="end" value="${esc(window?.end ?? "07:00")}"></span>`;
  }
  return "";
}

/** @param {any} frame */
function photoHtml(frame) {
  if (frame.capabilities.includes("images"))
    return `<img class="fr-shot" alt="What ${esc(frame.name)} shows" src="/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?r=${frame.settingsRev}-${esc(String(frame.state?.photo?.id ?? ""))}" loading="lazy">`;
  const id = frame.state?.photo?.id;
  return id && /^[A-Za-z0-9-]{1,64}$/.test(id)
    ? `<img class="fr-shot" alt="The photo ${esc(frame.name)} shows" src="/api/v2/frames/photos/${encodeURIComponent(id)}.jpg" loading="lazy">`
    : `<div class="fr-shot fr-none t3">No photo reported yet</div>`;
}

/**
 * Save button and its status line. A frame that owns its settings (iPad)
 * gets a change as a `set` command; the line says whether it arrived.
 *
 * @param {any} frame
 */
function actionsHtml(frame) {
  if (frame.settingsBy !== "frame")
    return `<button class="btn primary" type="submit">Save settings</button><span class="t3">The frame takes them at its next sync · settings revision ${frame.settingsRev}</span>`;
  const last = frame.lastSet;
  const keys = last ? Object.keys(last.args).join(", ") : "";
  const status = !last
    ? "Values as the frame reports them."
    : last.status === "pending"
      ? `Sent to the frame (${esc(keys)}), waiting for it…`
      : last.status === "done"
        ? frame.ignored.length
          ? `The frame took the change, except ${esc(frame.ignored.join(", "))}.`
          : `The frame took the change (${esc(keys)}).`
        : `Did not arrive (${esc(keys)}): the frame was not reachable within 30 s. It keeps its values.`;
  const tone = last?.status === "expired" || (last?.status === "done" && frame.ignored.length) ? " warn" : "";
  return `<button class="btn primary" type="submit">Send to the frame</button><span class="t3${tone}">${status}</span>`;
}

/** @param {any} frame */
function cardHtml(frame) {
  const s = frame.state ?? {};
  const battery = s.battery ?? {};
  const facts = [
    ["Last seen", seen(frame.lastSeenAt)],
    frame.capabilities.includes("images") ? ["Last sync", seen(frame.lastSyncAt)] : null,
    battery.pct !== undefined ? ["Battery", `${battery.pct} %${battery.charging ? " · charging" : ""}${battery.leftMin ? ` · ~${Math.round(battery.leftMin / 60)} h left` : ""}`] : null,
    s.playing !== undefined ? ["Slideshow", s.playing ? "playing" : "paused"] : null,
    s.photo?.taken ? ["Photo taken", s.photo.taken] : null,
    s.position?.index !== undefined ? ["Position", `${s.position.index + 1} of ${s.position.total ?? "?"}`] : null,
    s.release ? ["Release", s.release] : null,
    s.error ? ["Last error", s.error] : null,
  ].filter(Boolean);
  // `set` has no button: the settings form sends it with its values.
  const commands = frame.commands
    .filter((/** @type {string} */ c) => c !== "set")
    .map((/** @type {string} */ c) => `<button class="btn" type="button" data-act="command" data-name="${esc(frame.name)}" data-command="${esc(c)}">${esc(c)}</button>`)
    .join("");
  const fields = Object.entries(frame.schema)
    .map(([key, spec]) => `<div class="fr-field${frame.ignored.includes(key) ? " fr-ignored" : ""}">${fieldHtml(key, spec, frame.settings[key])}${frame.ignored.includes(key) ? `<span class="t3 warn">the frame did not take this value</span>` : ""}</div>`)
    .join("");
  return `<article class="sec fr-card" data-frame="${esc(frame.name)}">
    <div class="sec-h"><h2>${esc(frame.displayName || frame.name)}</h2><span class="t3">${esc(frame.name)} · ${esc(frame.typeLabel)}</span>
      <span class="right">${frame.capabilities.includes("images") ? `<a class="btn" href="/api/v2/frames/clients/${encodeURIComponent(frame.name)}/wedge.png" target="_blank" rel="noopener">Calibration wedge</a>` : ""}<button class="btn" type="button" data-act="remove" data-name="${esc(frame.name)}">${icon("trash")}Remove</button></span></div>
    <div class="fr-body">
      ${photoHtml(frame)}
      <div>
        <dl class="kv">${facts.map((f) => `<dt>${esc(/** @type {string[]} */ (f)[0])}</dt><dd>${esc(/** @type {string[]} */ (f)[1])}</dd>`).join("")}</dl>
        ${commands ? `<div class="fr-commands">${commands}</div>` : ""}
      </div>
    </div>
    <form class="fr-settings" data-name="${esc(frame.name)}">
      <div class="fr-field"><label for="f-dn-${esc(frame.name)}">Name in this page</label><input id="f-dn-${esc(frame.name)}" name="displayName" data-kind="text" maxlength="60" value="${esc(frame.displayName)}"></div>
      ${fields}
      <div class="fr-actions">${actionsHtml(frame)}</div>
    </form>
  </article>`;
}

function render() {
  if (!root || !last) return;
  const album = last.album ?? {};
  const head = /** @type {HTMLElement} */ (root.querySelector(".head .sub"));
  head.textContent = `${last.clients.length} frame${last.clients.length === 1 ? "" : "s"} · album ${album.set ? `${album.photos ?? 0} photos` : "not set"}`;
  const albumSlot = /** @type {HTMLElement} */ (root.querySelector(".fr-album-status"));
  albumSlot.innerHTML = album.set
    ? `<dl class="kv"><dt>Photos</dt><dd>${esc(String(album.photos ?? 0))}</dd><dt>Last sync</dt><dd>${album.syncing ? "running…" : seen(album.lastSyncAt)}</dd><dt>Last good sync</dt><dd>${seen(album.lastOkAt)}</dd>${album.lastError ? `<dt>Last error</dt><dd class="warn">${esc(album.lastError)}</dd>` : ""}</dl>`
    : `<p class="t3">No album set. Paste the link of a public iCloud shared album; it is kept on the server only and never shown again.</p>`;
  const pairing = /** @type {HTMLElement} */ (root.querySelector(".fr-pairing"));
  pairing.hidden = last.pairing.length === 0;
  /** @type {HTMLElement} */ (pairing.querySelector(".fr-pairing-rows")).innerHTML = last.pairing
    .map((/** @type {any} */ p) => `<div class="fr-pair"><strong>${esc(p.name)}</strong><span>${esc(last.types[p.type]?.label ?? p.type)}</span><span class="fr-code num">${esc(p.code)}</span><span class="t3">${seen(p.at)}${p.release ? ` · ${esc(p.release)}` : ""}</span>
      <button class="btn primary" type="button" data-act="accept" data-name="${esc(p.name)}" data-code="${esc(p.code)}">Accept: the frame shows ${esc(p.code)}</button>
      <button class="btn" type="button" data-act="reject" data-name="${esc(p.name)}">Reject</button></div>`)
    .join("");
  const list = /** @type {HTMLElement} */ (root.querySelector(".fr-list"));
  const names = last.clients.map((/** @type {any} */ c) => c.name);
  for (const card of [...list.querySelectorAll("[data-frame]")])
    if (!names.includes(card.getAttribute("data-frame"))) card.remove();
  for (const frame of last.clients) {
    const existing = list.querySelector(`[data-frame="${CSS.escape(frame.name)}"]`);
    if (existing && editing.has(frame.name)) continue;
    const html = cardHtml(frame);
    if (existing) existing.outerHTML = html;
    else list.insertAdjacentHTML("beforeend", html);
  }
  /** @type {HTMLElement} */ (root.querySelector(".fr-empty")).hidden = last.clients.length > 0;
  say(message);
}

/** @param {HTMLFormElement} form */
function formValues(form) {
  /** @type {Record<string, unknown>} */
  const settings = {};
  let displayName = "";
  for (const element of form.querySelectorAll("input[name], select[name]")) {
    const input = /** @type {HTMLInputElement|HTMLSelectElement} */ (element);
    const kind = input.getAttribute("data-kind");
    if (input.name === "displayName") displayName = input.value;
    else if (kind === "enum") settings[input.name] = JSON.parse(input.value);
    else if (kind === "number") settings[input.name] = Number(input.value);
    else if (kind === "int") settings[input.name] = Math.round(Number(input.value));
    else settings[input.name] = input.value;
  }
  for (const window of form.querySelectorAll("[data-window]")) {
    const part = (/** @type {string} */ p) => /** @type {HTMLInputElement} */ (window.querySelector(`[data-part="${p}"]`));
    settings[/** @type {string} */ (window.getAttribute("data-window"))] = part("on").checked
      ? { start: part("start").value, end: part("end").value }
      : null;
  }
  return { displayName, settings };
}

/** @param {Event} event */
async function onClick(event) {
  const target = /** @type {HTMLElement} */ (event.target);
  const button = /** @type {HTMLElement|null} */ (target.closest("[data-act]"));
  if (!button) return;
  const act = button.getAttribute("data-act");
  const name = button.getAttribute("data-name") ?? "";
  try {
    if (act === "accept") {
      await call("POST", `/api/v2/frames/pairing/${encodeURIComponent(name)}/accept`, { code: button.getAttribute("data-code") });
      say(`${name} is paired.`);
    } else if (act === "reject") {
      await call("POST", `/api/v2/frames/pairing/${encodeURIComponent(name)}/reject`);
      say(`The request of ${name} was rejected.`);
    } else if (act === "command") {
      const command = button.getAttribute("data-command");
      await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/commands`, { name: command });
      say(`${command} sent to ${name}; it reaches the frame within seconds or is dropped after 30 s.`);
    } else if (act === "remove") {
      if (!confirm(`Remove ${name}? It stops working until it is paired again.`)) return;
      await call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(name)}`);
      editing.delete(name);
      say(`${name} was removed.`);
    } else if (act === "album-save") {
      const input = /** @type {HTMLInputElement} */ (root?.querySelector("#fr-album-url"));
      await call("PUT", "/api/v2/frames/album", { url: input.value.trim() || null });
      input.value = "";
      say("Album link saved; the first sync is running.");
    } else if (act === "album-clear") {
      if (!confirm("Clear the album link? The frames keep what they have.")) return;
      await call("PUT", "/api/v2/frames/album", { url: null });
      say("Album link cleared.");
    } else if (act === "album-sync") {
      const result = await call("POST", "/api/v2/frames/album/sync");
      say(result.ok ? `Album synced: ${result.photos} photos (${result.added} new, ${result.removed} removed).` : `Album sync failed: ${result.error}`);
    }
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
  }
  await refresh();
}

/** @param {Event} event */
async function onSubmit(event) {
  const form = /** @type {HTMLFormElement} */ (event.target);
  if (!form.classList.contains("fr-settings")) return;
  event.preventDefault();
  const name = form.getAttribute("data-name") ?? "";
  try {
    await call("PATCH", `/api/v2/frames/clients/${encodeURIComponent(name)}`, formValues(form));
    editing.delete(name);
    say(`Settings of ${name} saved.`);
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
  }
  await refresh();
}

/** @param {Event} event */
function onInput(event) {
  const target = /** @type {HTMLElement} */ (event.target);
  const form = target.closest(".fr-settings");
  if (form) editing.add(form.getAttribute("data-name") ?? "");
  if (target instanceof HTMLInputElement && target.type === "range") {
    const output = target.parentElement?.querySelector("output");
    if (output) output.textContent = target.value;
  }
}

/** @param {HTMLElement} target */
function mount(target) {
  root = target;
  root.className = "p-frames";
  editing.clear();
  message = "";
  root.innerHTML = `
  <div class="head"><h1 tabindex="-1">Frames</h1><span class="sub num" role="status"></span></div>
  <p class="fr-msg" role="status" aria-live="polite"></p>
  <section class="sec fr-pairing" aria-labelledby="h-pair" hidden>
    <div class="sec-h"><h2 id="h-pair">Pairing requests</h2><span class="t3">Accept only when the frame shows the same code</span></div>
    <div class="fr-pairing-rows"></div>
  </section>
  <section class="sec" aria-labelledby="h-album">
    <div class="sec-h"><h2 id="h-album">Album</h2><span class="t3">iCloud shared album, synced every 15 minutes</span></div>
    <div class="fr-album-status"></div>
    <div class="fr-album-set"><input id="fr-album-url" type="password" autocomplete="off" placeholder="https://www.icloud.com/sharedalbum/#…" aria-label="Album link">
      <button class="btn primary" type="button" data-act="album-save">Save link</button>
      <button class="btn" type="button" data-act="album-sync">Sync now</button>
      <button class="btn" type="button" data-act="album-clear">Clear</button></div>
  </section>
  <div class="fr-list"></div>
  <p class="fr-empty t3" hidden>No frame is paired yet. Start a frame: it shows a code and asks to be paired here.</p>`;
  root.addEventListener("click", onClick);
  root.addEventListener("submit", onSubmit);
  root.addEventListener("input", onInput);
  setInterval(() => void refresh(), POLL_MS);
  void refresh();
}

const app = document.getElementById("app");
if (app instanceof HTMLElement) mount(app);
