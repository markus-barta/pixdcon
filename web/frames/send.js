/* global document, Element, HTMLInputElement, HTMLSelectElement, Node */
/**
 * "Send a photo" (PIXD-174): one photo from this computer for one OpenPaper
 * frame, without the album. A dialog in two steps: the file (picked or
 * dropped), then its crop, its look and its preview. Send chooses it as
 * "Choose a photo" chooses one of the album, so the status line, the caption
 * and the frame's next fetch go on as for any other choice.
 *
 * The preview needs the photo in pixdcon, so it is uploaded as soon as it is
 * picked: a draft no frame shows. Closed without Send, the dialog deletes it
 * again; should that request get lost, pixdcon does after a day.
 *
 * The requests about the frame's picture and the look of a photo are
 * frames.js's (`page`), one at a time per frame like all of them. The crop
 * is the row of "Review smart crops" (crops.js), the drawing of the frame the
 * card's own (frames.css .dv).
 *
 * Owner: UI worker.
 */

import { fromHtml, icon, setAttr, setHtml } from "../js/dom.js";
import { ago, esc } from "../js/format.js";
import { call, reason, upload } from "./api.js";
import { makeRow } from "./crops.js";
import { lookFieldHtml, thumbSrc } from "./picker.js";

/** What pixdcon takes (sent-photos.js MAX_SENT_BYTES). */
export const MAX_SENT_MB = 32;
/** A crop waits for the photo's faces to be found, and that for the picture being rendered. */
const CROP_TIMEOUT_MS = 90_000;

/** Closes the dialog that is open: it is modal, so there is one. @type {(() => void)|null} */
let shut = null;

/** The page or the frame goes away under the dialog. */
export function closeSend() {
  shut?.();
}

/** @param {any} frame @returns {any} the photo last sent to it, if pixdcon still has it */
export function lastSent(frame) {
  return (Array.isArray(frame.sent) ? frame.sent : []).find((/** @type {any} */ photo) => photo.sentAt !== null);
}

/** @param {any} frame @returns {string} HTML of one <dialog> */
export function sendHtml(frame) {
  const last = lastSent(frame);
  const smart = frame.settings?.fit === "smart";
  const buffer = frame.effectiveOrientation?.buffer ?? Number(frame.settings?.orientation);
  return `<dialog class="pp sp" aria-labelledby="sp-h" data-name="${esc(frame.name)}">
    <header class="pp-head">
      <div class="pp-t"><h3 id="sp-h">Send a photo</h3><p class="pp-sub"><span>${esc(frame.displayName || frame.name)}</span><span class="pp-why">Shown until the next regular change. Not added to the album.</span></p></div>
      <button class="btn pp-x" type="button" data-send="close" aria-label="Close" title="Close">${icon("x", "")}</button>
    </header>
    <div class="pp-body">
      <div class="sp-pick">
        <label class="sp-drop"><input class="vh" type="file" accept="image/jpeg,image/png,image/webp">${icon("photo", "")}<b>Choose a file or drop it here</b><span>JPEG, PNG or WebP, up to ${MAX_SENT_MB} MB</span></label>
        ${last ? `<div class="sp-last"><img alt="" src="${esc(thumbSrc(last.guid))}"><span><b>Last sent photo</b> · ${esc(ago(last.sentAt, Date.now()))}</span><button class="btn" type="button" data-send="again">Use again</button><button class="btn" type="button" data-send="remove">${icon("trash")}Remove</button></div>` : ""}
      </div>
      <div class="sp-edit" hidden>
        <section><h4 class="fp-h">Crop</h4>${smart ? '<div class="sp-crop"></div>' : '<p class="sp-off">Select Smart fill in Fit to choose a crop.</p>'}</section>
        <section><h4 class="fp-h">Preview</h4><div class="dv" data-kind="openpaper" data-rot="${[0, 90, 180, 270].includes(buffer) ? buffer : 0}" data-state="loading"><div class="dv-body"><div class="dv-screen"></div></div><div class="dv-empty"></div></div></section>
      </div>
    </div>
    <footer class="pp-foot">
      ${lookFieldHtml(frame, "sp-look-s")}
      <p class="pp-pick slot" role="status" aria-live="polite"></p>
      <div class="pp-acts">
        <button class="btn" type="button" data-send="other" hidden>Another photo</button>
        <button class="btn" type="button" data-send="close">Cancel</button>
        <button class="btn primary" type="button" data-send="go">Send photo</button>
      </div>
    </footer>
  </dialog>`;
}

/**
 * @param {HTMLElement} host the frame's card
 * @param {any} frame
 * @param {{send: (guid: string) => Promise<void>, remove: (guid: string) => Promise<void>, refresh: () => Promise<void>,
 *   saveLook: (guid: string, look: string|null) => Promise<string|null>,
 *   lookField: (select: HTMLSelectElement, guid: string, can: boolean) => void}} page what frames.js does for it:
 *   Send and Remove throw why they did not go through; saveLook and lookField are the chooser's
 */
export function openSend(host, frame, page) {
  closeSend();
  const base = `/api/v2/frames/clients/${encodeURIComponent(frame.name)}`;
  const dialog = /** @type {HTMLDialogElement} */ (fromHtml(sendHtml(frame)));
  const part = (/** @type {string} */ selector) => /** @type {any} */ (dialog.querySelector(selector));
  const closed = new AbortController();
  /** The photo it is about, "" before there is one. */
  let guid = "";
  /** That photo was uploaded here and not sent. */
  let draft = false;
  /** What runs: one thing at a time, and no other is taken meanwhile. @type {""|"upload"|"send"|"remove"} */
  let busy = "";
  /** Previews asked for: each has an address of its own. */
  let views = 0;

  /** The dialog from its state, and what there is to say. @param {string} [text] @param {boolean} [bad] */
  function paint(text = "", bad = false) {
    part(".sp-pick").hidden = guid !== "";
    part(".sp-edit").hidden = guid === "";
    part('[data-send="other"]').hidden = guid === "";
    for (const button of dialog.querySelectorAll('[data-send]:not([data-send="close"])')) setAttr(button, "aria-disabled", busy ? "true" : null);
    setAttr(part('[data-send="go"]'), "aria-disabled", guid && !busy ? null : "true");
    part("input").disabled = busy !== "";
    const look = part(".sp-look-s");
    if (look) page.lookField(look, guid, guid !== "" && !busy);
    part(".pp-pick").classList.toggle("bad", bad);
    setHtml(part(".pp-pick"), text ? `${busy ? icon("spinner") : bad ? icon("alert") : ""}<span>${esc(text)}</span>` : "");
  }

  /** @param {string} id a draft nobody will send */
  async function discard(id) {
    try {
      await call("DELETE", `${base}/photos/${encodeURIComponent(id)}`);
    } catch {
      // pixdcon deletes it by itself (with the next upload, or after a day).
    }
  }

  /** @param {File} file */
  async function take(file) {
    if (busy) return;
    if (file.size > MAX_SENT_MB * 1024 ** 2) return paint(`The photo is larger than ${MAX_SENT_MB} MB`, true);
    busy = "upload";
    paint("Uploading…");
    let failed = "";
    try {
      // An earlier draft of this dialog goes with it: pixdcon keeps the newest.
      const photo = await upload(`${base}/photos`, file, closed.signal);
      if (closed.signal.aborted) return void discard(photo.guid);
      guid = photo.guid;
      draft = true;
      failed = photo.warning ?? "";
    } catch (error) {
      if (closed.signal.aborted) return;
      busy = "";
      return paint(`Not uploaded: ${reason(error)}`, true);
    }
    busy = "";
    paint(failed, failed !== "");
    await show();
  }

  /** The photo's crop, then its picture as the frame would draw it: that needs the crop, and pixdcon renders one at a time. */
  async function show() {
    const id = guid;
    const slot = part(".sp-crop");
    part(".dv-screen").replaceChildren();
    part(".dv").dataset.state = "loading";
    part(".dv-empty").textContent = "";
    if (slot) {
      slot.textContent = "Loading…";
      const url = `${base}/crops/${encodeURIComponent(id)}`;
      try {
        const decision = await call("GET", url, undefined, CROP_TIMEOUT_MS);
        if (closed.signal.aborted || id !== guid) return;
        slot.replaceChildren(
          makeRow("Crop", decision, url, async () => {
            if (id === guid) draw();
            await page.refresh();
          }),
        );
      } catch (error) {
        if (closed.signal.aborted || id !== guid) return;
        slot.textContent = reason(error);
      }
    }
    draw();
  }

  /** Ask for the preview. A picture of its own each time, so an earlier one that comes late is not in the page. */
  function draw() {
    if (closed.signal.aborted) return;
    const img = document.createElement("img");
    img.alt = "The photo as the frame draws it";
    img.src = `${base}/preview.png?photo=${encodeURIComponent(guid)}&r=${++views}`;
    part(".dv-screen").replaceChildren(img);
    part(".dv").dataset.state = "loading";
    part(".dv-empty").innerHTML = '<span class="dv-wait">Rendering the preview…</span>';
  }

  /** Send, or remove the last one: frames.js's request, and how it went. @param {"send"|"remove"} what @param {string} id */
  async function run(what, id) {
    busy = what;
    paint(what === "send" ? "Sending…" : "Removing…");
    let failed = "";
    try {
      await (what === "send" ? page.send(id) : page.remove(id));
    } catch (error) {
      failed = `Not ${what === "send" ? "sent" : "removed"}: ${reason(error)}`;
    }
    busy = "";
    if (closed.signal.aborted) return;
    if (!failed && what === "send") {
      draft = false;
      return dialog.close();
    }
    if (!failed) part(".sp-last").remove();
    paint(failed, failed !== "");
  }

  /** @param {MouseEvent} event */
  async function onClick(event) {
    const button = event.target instanceof Element ? event.target.closest("[data-send]") : null;
    const act = button?.getAttribute("data-send");
    if (act === "close") return dialog.close();
    if (!act || button?.getAttribute("aria-disabled") === "true") return;
    if (act === "other") part("input").click();
    else if (act === "retry") draw();
    else if (act === "remove") await run("remove", lastSent(frame).guid);
    else if (act === "again") {
      guid = lastSent(frame).guid;
      paint();
      await show();
    } else if (act === "go") {
      // A crop that was dragged and not saved would not be on the picture.
      if (part(".sc-row.editing")) paint("Save the crop or cancel it first", true);
      else await run("send", guid);
    }
  }

  /** @param {Event} event */
  async function onChange(event) {
    const field = event.target;
    if (field instanceof HTMLInputElement && field.type === "file") {
      const file = field.files?.[0];
      if (file) await take(file);
      // The same file can be picked again.
      field.value = "";
    } else if (field instanceof HTMLSelectElement && field.classList.contains("sp-look-s")) {
      const id = guid;
      const failed = await page.saveLook(id, field.value || null);
      if (failed === null || closed.signal.aborted || id !== guid) return;
      paint(failed && `The look was not saved: ${failed}`, failed !== "");
      if (!failed) draw();
    }
  }

  /** A file dropped anywhere on the dialog; elsewhere the browser would open it in place of the page. @param {DragEvent} event */
  async function onDrag(event) {
    event.preventDefault();
    if (event.type === "dragleave" && event.relatedTarget instanceof Node && dialog.contains(event.relatedTarget)) return;
    dialog.toggleAttribute("data-drop", event.type === "dragover" && !busy);
    if (event.type !== "drop") return;
    const files = event.dataTransfer?.files;
    if (files?.length === 1) await take(files[0]);
    else if (files?.length && !busy) paint("One photo at a time", true);
  }

  /** The preview is there, or could not be had. @param {Event} event */
  function onPicture(event) {
    if (event.target !== part(".dv-screen img")) return;
    const ready = event.type === "load";
    part(".dv").dataset.state = ready ? "ready" : "failed";
    if (!ready) part(".dv-empty").innerHTML = '<b>No preview</b><button class="btn" type="button" data-send="retry">Try again</button>';
  }

  dialog.addEventListener("click", onClick);
  dialog.addEventListener("change", onChange);
  for (const type of ["dragover", "dragleave", "drop"]) dialog.addEventListener(type, /** @type {any} */ (onDrag));
  for (const type of ["load", "error"]) dialog.addEventListener(type, onPicture, true);
  dialog.addEventListener("close", () => {
    shut = null;
    closed.abort();
    dialog.remove();
    // A draft on its way to the frame is no longer one to delete.
    if (draft && busy !== "send") void discard(guid);
  });
  shut = () => dialog.close();
  host.append(dialog);
  paint();
  dialog.showModal();
}
