/* global document, location */
/** OpenPaper connection sheet: credentials exist only in this temporary DOM,
 * never in shared state, storage, URLs or logs. Dismissal removes the values.
 */
import { call } from "./api.js";
import { esc } from "../js/format.js";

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

/** @param {Array<{guid: string, taken: string}>} photos @param {string} name */
export function photoPickerHtml(photos, name) {
  return `<form class="op-picker" data-name="${esc(name)}"><label>Choose a photo<select class="input" name="photo">${photos.map((p, i) => `<option value="${esc(p.guid)}">${i + 1} · ${esc(p.taken)}</option>`).join("")}</select></label><button class="btn" type="submit"${photos.length ? "" : " disabled"}>Choose</button></form>`;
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
  const photo =
    !frame.testCard && typeof next?.guid === "string"
      ? `photo=${encodeURIComponent(next.guid)}&`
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
