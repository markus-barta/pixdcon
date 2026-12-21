/* global document, location */
/** OpenPaper connection sheet: credentials exist only in this temporary DOM,
 * never in shared state, storage, URLs or logs. Dismissal removes the values.
 */
import { call } from "./api.js";
import { icon } from "../js/dom.js";
import { clockShort, duration, esc } from "../js/format.js";
import { methodOf } from "./looks.js";
import { agoHtml, plural, slideshow, slideshowItem, statusItem } from "./parts.js";
import { labelOf } from "./settings.js";

// PIXD-185: replace only after real-frame measurements, never inferred estimates.
// Until each is a number the page says nothing of what test mode costs (openPaperCostText).
export const TEST_WAKE_MEASURED_SECONDS = "N (to be measured)";
export const TEST_BATTERY_MEASURED_PERCENT_PER_HOUR = "X (to be measured)";
// Mirror of src/frames/openpaper.js TRANSFER_DRAW_MS after a successful 200.
export const OPENPAPER_TRANSFER_DRAW_MS = 46_000;

/**
 * What test mode costs, said only once it was measured on a real frame: a
 * placeholder in either constant leaves no sentence, not one with a gap in it.
 *
 * @param {unknown} [wakeSeconds] @param {unknown} [batteryPercentPerHour]
 * @returns {string} "" unless both are real numbers
 */
export function openPaperCostText(wakeSeconds = TEST_WAKE_MEASURED_SECONDS, batteryPercentPerHour = TEST_BATTERY_MEASURED_PERCENT_PER_HOUR) {
  const measured = (/** @type {unknown} */ value) => typeof value === "number" && Number.isFinite(value) && value > 0;
  return measured(wakeSeconds) && measured(batteryPercentPerHour)
    ? `In test mode the frame wakes every ~${wakeSeconds} s and uses ~${batteryPercentPerHour} % battery per hour.`
    : "";
}

/**
 * What the page calls each kind of picture change. The server names a kind
 * in words of its own (clients.js `openPaperAction`: "Next photo", "Choose
 * photo", "Comparison card", "Photo again", "Settings: dither, fit", …); a kind is matched
 * whatever its case and whether its words are joined by spaces, dashes or
 * underscores, by what stands before a colon.
 */
const ACTION_LABELS = /** @type {Record<string, string>} */ ({
  "next": "Next photo",
  "next photo": "Next photo",
  "prev": "Previous photo",
  "previous": "Previous photo",
  "previous photo": "Previous photo",
  "choose": "Chosen photo",
  "choose photo": "Chosen photo",
  "chosen photo": "Chosen photo",
  "sent photo": "Sent photo",
  "setting": "Settings changed",
  "settings": "Settings changed",
  "settings changed": "Settings changed",
  "smart fill": "Smart fill",
  "smart crop": "Smart fill",
  "test card": "Test card",
  "comparison": "Comparison",
  "comparison card": "Comparison",
  "dither comparison": "Comparison",
  // "Back to the photos" ended a comparison (PIXD-190): the frame gets its photo again.
  "photo again": "Photo again",
  "test mode": "Test mode on",
  "test mode on": "Test mode on",
  "test mode off": "Test mode off",
});

/** @param {unknown} text @returns {string} its words, apart by single spaces */
function words(text) {
  return (typeof text === "string" ? text : "").replace(/[\s_-]+/g, " ").trim();
}

/**
 * The name of a picture change in the status line: "Next photo", "Chosen
 * photo", "Settings changed", … A kind this page has no name for is said in
 * its own words, capitalised ("firmware_update" → "Firmware update").
 *
 * @param {unknown} kind `pictureActions[].kind` @returns {string} never empty
 */
export function pictureActionLabel(kind) {
  const all = words(kind);
  const head = words(all.split(":")[0]).toLowerCase();
  if (Object.hasOwn(ACTION_LABELS, head)) return ACTION_LABELS[head];
  return all ? all.charAt(0).toUpperCase() + all.slice(1) : "Change";
}

/**
 * The same, with what a change of settings changed, for the unfolded list:
 * "Settings changed (Mixing method, Colour saturation)". The settings are named as
 * their form names them (settings.js).
 *
 * @param {unknown} kind @returns {string}
 */
export function pictureActionText(kind) {
  const label = pictureActionLabel(kind);
  if (label !== "Settings changed" || typeof kind !== "string" || !kind.includes(":")) return label;
  const keys = kind.slice(kind.indexOf(":") + 1).split(",").map((key) => key.trim()).filter(Boolean);
  return keys.length ? `${label} (${keys.map(labelOf).join(", ")})` : label;
}

/**
 * How long until `at`: "14:32" (minutes and seconds) within the hour, "3 h 12 min" beyond it.
 * @param {number} at @param {number} now */
export function openPaperCountdown(at, now) {
  const seconds = Math.max(0, Math.ceil((at - now) / 1000));
  if (seconds >= 3600) return duration(seconds * 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * How the picture the frame gets next stands (PIXD-190; `frame.render`), as an item of its status line: ready; being
 * rendered, with how far it is when pixdcon knows; queued; not rendered yet; or not rendered, with what that means
 * for the frame (it keeps its picture; after three failures it gets the photo with the method until now). A row of
 * its own (`fp-next`): its name stays on one line, and what it says goes under the name where it has no room beside.
 *
 * @param {any} render `frame.render`
 * @returns {string} HTML of one item, "" without a candidate
 */
export function nextPictureItem(render) {
  if (!render || typeof render !== "object") return "";
  const item = (/** @type {string} */ tone, /** @type {string} */ mark, /** @type {string} */ text, /** @type {string} */ more = "") =>
    `<span class="fp-s fp-change fp-next ${tone}">${icon(mark)}<b>Next picture</b><span>${text}</span>${more}</span>`;
  if (render.state === "ready") return statusItem("Next picture", "ready");
  if (render.state === "rendering") {
    const pct = typeof render.progress === "number" ? Math.max(0, Math.min(100, Math.round(render.progress * 100))) : null;
    const left = typeof render.etaMs === "number" && render.etaMs > 0 ? Math.max(1, Math.ceil(render.etaMs / 1000)) : null;
    const figures = [pct === null ? "" : `<span class="num">${pct} %</span>`, left === null ? "" : `<span class="num">~${left} s</span>`].filter(Boolean).join(" · ");
    return item("wait", "spinner", `rendering…${figures ? ` ${figures}` : ""}`, pct === null ? "" : `<span class="chip-m" aria-hidden="true"><i style="width:${pct}%"></i></span>`);
  }
  if (render.state === "queued") return item("wait", "clock", "queued");
  if (render.state === "missing")
    return statusItem("Next picture", "not rendered yet", "", "It has no render. One is made before the frame gets it; until then the frame keeps its picture.");
  if (render.state === "failed")
    return render.fallback
      ? item("bad", "alert", `comes with ${esc(methodOf("jarvis-judice-ninke").name)} · ${esc(methodOf(render.mixing).name)} failed three times`)
      : item("bad", "alert", "not rendered · the frame keeps its picture");
  return "";
}

/**
 * The picture changes that have not reached the frame, as two groups (PIXD-191). `waiting`: no answer carried them
 * yet (`status: "pending"`). `sent`: a real fetch was answered with them (`status: "sent"`), and `sentAt` says when
 * the newest of those answers went out; the frame confirms them at its next fetch, so until then nothing says they
 * arrived. A status this page does not know waits: nothing is called sent or delivered that pixdcon did not call so.
 *
 * @param {any} frame
 * @returns {{waiting: any[], sent: any[], sentAt: number|null}} `sentAt` null without a known time
 */
export function pictureChanges(frame) {
  const actions = /** @type {any[]} */ (frame?.pictureActions ?? []);
  const sent = actions.filter((action) => action.status === "sent");
  const times = sent.map((action) => action.sentAt).filter((at) => typeof at === "number" && Number.isFinite(at));
  return {
    waiting: actions.filter((action) => !["sent", "delivered", "cancelled"].includes(action.status)),
    sent,
    sentAt: times.length ? Math.max(...times) : null,
  };
}

/** @param {unknown} at epoch ms @returns {string} HTML: "sent 15:21", "sent" without a known time */
function sentHtml(at) {
  return `sent${typeof at === "number" && Number.isFinite(at) ? ` <span class="num">${esc(clockShort(at))}</span>` : ""}`;
}

/** @param {any} frame @param {number} now @returns {boolean} the frame is in test mode */
export function openPaperTesting(frame, now) {
  return frame.type === "openpaper" && frame.testMode?.until > now;
}

/**
 * The status line of an OpenPaper frame (PIXD-186; what PIXD-185 said in
 * loose paragraphs): test mode with the time it has left, when the frame was
 * seen, when it fetches next, its battery, that its slideshow is paused
 * (PIXD-193), and whether what was changed in
 * the page has reached it: what still waits for the frame, what went out
 * with its last fetch and is confirmed at the next one (PIXD-191), a line
 * each when there is both, the newest changes first; with neither, the last
 * change that was delivered. Times that tick are left to the page's ticker
 * (`data-ago`, `data-op-countdown`), so the line is written anew only when
 * something changed.
 *
 * @param {any} frame @param {number} now
 * @param {{changesOpen?: boolean}} [view] the list of recent changes is unfolded
 * @returns {string} HTML of the line's items
 */
export function openPaperStatusHtml(frame, now, view = {}) {
  if (frame.type !== "openpaper") return "";
  const state = frame.state ?? {};
  const countdown = (/** @type {number} */ at) => `<span class="num" data-op-countdown="${at}">${openPaperCountdown(at, now)}</span>`;
  const items = [];
  if (openPaperTesting(frame, now))
    items.push(`<span class="fp-s on" title="Ends 15 minutes after the last picture change made here, on low battery, or when switched off">${icon("clock")}<b>Test mode</b><span>ends in ${countdown(frame.testMode.until)}</span></span>`);
  items.push(statusItem("Seen", typeof frame.lastSeenAt === "number" && frame.lastSeenAt > 0 ? agoHtml(frame.lastSeenAt) : "not yet"));
  const fetchAt = frame.nextFetchAt;
  items.push(
    typeof fetchAt !== "number"
      ? statusItem("Next fetch", "unknown", "", "Known once the frame has fetched a picture")
      : statusItem("Next fetch", fetchAt > now ? `<span class="num">${esc(clockShort(fetchAt))}</span> · in ${countdown(fetchAt)}` : `due since <span class="num">${esc(clockShort(fetchAt))}</span>`),
  );
  if (typeof state.volts === "number") {
    const low = state.volts <= 4.2;
    const more = [low ? "low" : "", state.usb === true ? "USB" : "", state.charging === true ? "charging" : ""].filter(Boolean).join(" · ");
    items.push(statusItem("Battery", `<span class="num">${state.volts.toFixed(2)} V</span>${more ? ` · ${more}` : ""}`, low ? "warn" : ""));
  }
  const next = nextPictureItem(frame.render);
  if (next) items.push(next);
  // Paused (PIXD-193): said where the frame's state is said; it still fetches when "Next fetch" says.
  const show = slideshowItem(frame);
  if (show) items.push(show);
  const actions = /** @type {any[]} */ (frame.pictureActions ?? []);
  if (actions.length) {
    const { waiting, sent, sentAt } = pictureChanges(frame);
    const latest = actions[actions.length - 1];
    // One change is called by its name, more by their number.
    const named = (/** @type {any[]} */ group) => (group.length === 1 ? esc(pictureActionLabel(group[0].kind)) : plural(group.length, "change"));
    // Newest first, as the list: what waits was changed after the answer that carried what was sent.
    const lines = [
      ...(waiting.length ? [`${icon("spinner")}<b>${named(waiting)}</b><span>waiting for the frame</span>`] : []),
      ...(sent.length ? [`${icon("arrowr")}<b>${named(sent)}</b><span>${sentHtml(sentAt)}, confirmed at the next fetch</span>`] : []),
    ];
    const tone = lines.length ? "wait" : latest.status === "cancelled" ? "" : "ok";
    if (!lines.length && latest.status === "cancelled")
      lines.push(`${icon("x")}<b>${esc(pictureActionLabel(latest.kind))}</b><span>cancelled</span>`);
    else if (!lines.length)
      lines.push(`${icon("check")}<b>${esc(pictureActionLabel(latest.kind))}</b><span>delivered${typeof latest.deliveredAt === "number" ? ` ${agoHtml(latest.deliveredAt)}` : ""}</span>`);
    // A line (`fp-l`) keeps its name whole: what is said of it stands beside the name or, without room, under it.
    const summary = lines.map((line) => `<span class="fp-l">${line}</span>`).join("");
    const how = (/** @type {any} */ action) =>
      action.status === "cancelled" ? "cancelled" :
      action.status === "delivered" ? "delivered" : action.status === "sent" ? `${sentHtml(action.sentAt)} · confirmed at next fetch` : "waiting for the frame";
    // One change says it all in its line; more of them unfold, newest first.
    items.push(
      actions.length === 1
        ? `<span class="fp-s fp-change ${tone}">${summary}</span>`
        : `<details class="fp-s fp-change fp-more ${tone}"${view.changesOpen ? " open" : ""}><summary data-act="fp-changes" data-name="${esc(frame.name)}"><span class="fp-ls">${summary}</span>${icon("down")}</summary><ul aria-label="Picture changes">${[...actions]
            .reverse()
            .map((action) => `<li>${esc(pictureActionText(action.kind))} · ${how(action)}</li>`)
            .join("")}</ul></details>`,
    );
  }
  return items.join("");
}

/**
 * What the screen reader hears of an OpenPaper frame's state: a sentence
 * that changes only with the mode, with a pause, with what waits for the frame or with
 * what was sent to it (and when: a time that stands), never with a countdown.
 *
 * @param {any} frame @param {number} now @returns {string}
 */
export function openPaperLiveText(frame, now) {
  if (frame.type !== "openpaper") return "";
  const { waiting, sent, sentAt } = pictureChanges(frame);
  const changes =
    (waiting.length ? ` ${plural(waiting.length, "change")} waiting for the frame.` : "") +
    (sent.length ? ` ${plural(sent.length, "change")} sent${sentAt === null ? "" : ` ${clockShort(sentAt)}`}, confirmed at the next fetch.` : "");
  const mode = `${openPaperTesting(frame, now) ? "Test mode is on." : "Normal operation."}${slideshow(frame).playing === false ? " The slideshow is paused." : ""}`;
  // How its next picture stands (PIXD-190), in a sentence per state: never a percentage.
  const next = /** @type {Record<string, string>} */ ({
    ready: " The next picture is ready.",
    rendering: " The next picture is being rendered.",
    queued: " The next picture is queued.",
    missing: " The next picture is not rendered yet.",
    failed: " The next picture was not rendered.",
  })[String(frame.render?.state)] ?? "";
  return `${mode}${changes}${next}`;
}

/**
 * Under the test mode switch: that a sleeping frame takes the mode only at
 * its next wake (and how to wake it), and, once it was measured, what the
 * mode costs. Nothing to say: nothing, and the place takes no room.
 *
 * @param {any} frame @param {number} now
 * @param {string} [cost] what the mode costs; by default what was measured (openPaperCostText), "" until then
 * @returns {string} HTML, "" when there is nothing to say
 */
export function openPaperModeHintHtml(frame, now, cost = openPaperCostText()) {
  if (frame.type !== "openpaper") return "";
  const fetchAt = frame.nextFetchAt;
  const asleep = openPaperTesting(frame, now) && (typeof fetchAt !== "number" || fetchAt > now + 60_000 + OPENPAPER_TRANSFER_DRAW_MS) &&
    (frame.lastSeenAt ?? 0) <= frame.testMode.startedAt;
  return `${asleep ? `<p class="fp-hint warn">${icon("info")}<span>The frame sleeps${typeof fetchAt === "number" ? ` until ${esc(clockShort(fetchAt))}` : ""} — press reset once to take test mode now.</span></p>` : ""}${cost ? `<p class="fp-hint">${esc(cost)}</p>` : ""}`;
}

/** @param {string} path @param {string} origin */
export function openPaperUrl(path, origin) {
  const url = new URL(path, origin).href;
  if (url.length > 128)
    throw new Error(
      "The frame URL exceeds 128 characters. Open pixdcon at a shorter address.",
    );
  return url;
}

/** @param {HTMLElement} host @param {{path: string, user: string, password: string}} credentials @param {string} origin */
export function showOpenPaperCredentials(host, credentials, origin) {
  const url = openPaperUrl(credentials.path, origin);
  host.replaceChildren();
  const sheet = document.createElement("section");
  sheet.className = "op-connection";
  sheet.setAttribute("aria-label", "OpenPaper connection");
  sheet.innerHTML = `<h4>OpenPaper connection</h4><p>Copy these into the frame's offline settings. They are not shown again.</p>`;
  for (const [label, value] of [
    ["URL", url],
    ["User", credentials.user],
    ["Password", credentials.password],
  ]) {
    const row = document.createElement("label");
    row.innerHTML = `${label}<input class="input mono" readonly autocomplete="off" data-1p-ignore><button class="btn" type="button">Copy ${label.toLowerCase()}</button>`;
    const input = row.querySelector("input");
    input.value = value;
    row.querySelector("button").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(input.value);
        row.querySelector("button").textContent = "Copied";
      } catch {
        input.focus();
        input.select();
        row.querySelector("button").textContent = "Selected — copy now";
      }
    });
    sheet.append(row);
  }
  const done = document.createElement("button");
  done.className = "btn";
  done.type = "button";
  done.textContent = "Done";
  done.addEventListener("click", () => host.replaceChildren());
  sheet.append(done);
  host.append(sheet);
  sheet.querySelector("input").focus();
}

// Offline-frame creation belongs to the frames part, like pairing. Capture
// the originating form/host; a departed page gets no late DOM outcome.
const adding = new WeakSet();
const addNotes = new WeakMap();
/** @param {HTMLFormElement} form */
export function openPaperAddReady(form) {
  const data = new FormData(form);
  const name = String(data.get("name") ?? "").trim();
  try {
    openPaperUrl(`/api/v2/clients/${name}/current.bmp`, location.origin);
  } catch {
    return false;
  }
  return !adding.has(form) && /^[a-z0-9][a-z0-9-]{0,39}$/.test(name);
}
/** @param {HTMLFormElement} form */
export function paintOpenPaperAdd(form) {
  const openpaper = form.querySelector('[name="type"]').value === "openpaper";
  const room = form.querySelector(".op-room-slot");
  // Pixel display forms keep their existing paint path. Only an OpenPaper
  // choice, or switching back from it, changes these controls.
  if (!openpaper && !room.querySelector("input")) return;
  form.querySelector('[name="ip"]').closest("label").hidden = openpaper;
  if (openpaper && !room.querySelector("input"))
    room.innerHTML =
      '<label>Room<input class="input" name="room" maxlength="40" autocomplete="off"></label>';
  if (!openpaper) room.replaceChildren();
  const hint = form.querySelector(".adm-add-h");
  if (openpaper) {
    try {
      openPaperUrl(
        `/api/v2/clients/${String(new FormData(form).get("name") ?? "").trim()}/current.bmp`,
        location.origin,
      );
      hint.textContent =
        "1–40 lowercase letters, digits or dashes. Starts with a letter or digit.";
    } catch (error) {
      hint.textContent = error.message;
    }
    form.querySelector(".adm-add-s").textContent =
      addNotes.get(form) ??
      "Add OpenPaper, then copy its connection into the frame's offline settings.";
  } else
    hint.textContent =
      "Starts with a letter or digit; then letters, digits, dot, dash or underscore; no spaces; up to 63 characters.";
}
/** @param {HTMLFormElement} form */
export async function addOpenPaper(form) {
  if (!openPaperAddReady(form)) return;
  const data = new FormData(form);
  const host = form.parentElement.querySelector(".adm-credentials");
  const button = form.querySelector('button[type="submit"]');
  adding.add(form);
  button.disabled = true;
  try {
    const credentials = await call("POST", "/api/v2/frames/openpaper", {
      name: String(data.get("name")).trim(),
      room: String(data.get("room") ?? "").trim(),
    });
    if (!form.isConnected) return;
    showOpenPaperCredentials(host, credentials, location.origin);
    addNotes.set(form, "OpenPaper added. Copy its connection below.");
    form.reset();
  } catch (error) {
    if (form.isConnected)
      addNotes.set(
        form,
        error instanceof Error ? error.message : String(error),
      );
  } finally {
    adding.delete(form);
    if (form.isConnected) {
      button.disabled = !openPaperAddReady(form);
      paintOpenPaperAdd(form);
    }
  }
}

/** Both the list thumbnail and frame card follow the server's render identity.
 * @param {any} frame @param {any} render
 */
export function openPaperPreview(frame, render) {
  const next = render?.next;
  const key = frame.testCard
    ? frame.cardKey
    : (next?.previewKey ?? render?.showing?.previewKey);
  if (typeof key !== "string") return null;
  // Pin even the current photo: the pointer can advance between overview
  // and GET, while the look selector still belongs to this overview.
  const guid = next?.guid ?? render?.showing?.guid;
  const photo =
    !frame.testCard && typeof guid === "string"
      ? `photo=${encodeURIComponent(guid)}&`
      : "";
  return {
    key,
    src: `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?${photo}r=${encodeURIComponent(key)}`,
  };
}

/** Confirmation precedes the request that irreversibly invalidates the device's password.
 * @param {HTMLElement} host @param {string} name @param {string} origin
 * @param {(message: string) => boolean} confirm
 */
export async function renewOpenPaperPassword(host, name, origin, confirm) {
  if (
    !confirm(
      "Create a new password? The frame stops connecting until you enter the new password on it.",
    )
  )
    return;
  openPaperUrl(`/api/v2/clients/${name}/current.bmp`, origin);
  const credentials = await call(
    "POST",
    `/api/v2/frames/clients/${encodeURIComponent(name)}/password`,
  );
  showOpenPaperCredentials(host, credentials, origin);
}
