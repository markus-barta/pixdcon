/* global document, Element, HTMLInputElement, HTMLSelectElement, Node */
/**
 * "Send a photo" (PIXD-174): one photo from this computer for one OpenPaper
 * frame, without the album. A dialog in two steps: the file (picked or
 * dropped), then its crop, its look and its preview. Send chooses it as
 * The gallery chooses one of the album, so the status line, the caption
 * and the frame's next fetch go on as for any other choice.
 *
 * The preview needs the photo in pixdcon, so it is uploaded as soon as it is
 * picked: a draft no frame shows. "Use again" makes a new draft of the last
 * one, so nothing that is changed here touches the photo on the frame. When
 * the dialog closes it lets go of its draft; whether that was sent after all
 * is pixdcon's to know, so it decides. Should that request get lost, it
 * deletes the draft after a day.
 *
 * Send waits for the look and the crop: what is on the screen is what goes to
 * the frame. One that was not saved is said until it is. While Send runs
 * nothing can be changed, and it runs until pixdcon said whether it has the
 * photo: what is changed on a photo that was sent changes the frame. Remove
 * runs until pixdcon said whether it is gone.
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
import { turnOf } from "../js/view/displays-model.js";
import { call, reason, upload } from "./api.js";
import { makeRow } from "./crops.js";
import { lookFieldHtml } from "./looks.js";
import { thumbSrc } from "./parts.js";

/** What pixdcon takes (sent-photos.js MAX_SENT_BYTES). */
export const MAX_SENT_MB = 32;
/** What needs the renderer waits for the picture it is at: a crop for the photo's faces, a copy for its file's check. */
const RENDERER_TIMEOUT_MS = 90_000;

/** One modal dialog. @type {{name: string, dialog: HTMLDialogElement, turned: () => void}|null} */
let active = null;

/** The page or the frame goes away under the dialog. */
export function closeSend() {
  active?.dialog.close();
}

/** Follow this frame's latest overview, including turns while a draft is uploading.
 * @param {any} frame */
export function updateSend(frame) {
  if (!active || active.name !== frame.name) return;
  const device = active.dialog.querySelector(".dv");
  const turn = String(turnOf(frame));
  if (!device || device.getAttribute("data-rot") === turn) return;
  setAttr(device, "data-rot", turn);
  active.turned();
}

/** @param {any} frame @returns {any} the photo last sent to it, if pixdcon still has it */
export function lastSent(frame) {
  return (Array.isArray(frame.sent) ? frame.sent : []).find((/** @type {any} */ photo) => photo.sentAt !== null);
}

/** What becomes of a photo that is sent, as the owner decided it (sent-photos.js SENT_POLICY).
 * @param {{stay?: string, keepLast?: boolean}} [policy] @returns {string} */
export function fateText(policy) {
  const gone = policy?.keepLast === false ? ", then deleted" : "";
  return `Shown until ${policy?.stay === "until-removed" ? "you remove it or choose another picture" : "the next regular change"}${gone}. Not added to the album.`;
}

/** @param {any} frame @param {{stay?: string, keepLast?: boolean}} [policy] @returns {string} HTML of one <dialog> */
export function sendHtml(frame, policy) {
  const last = lastSent(frame);
  const smart = frame.settings?.fit === "smart";
  return `<dialog class="pp sp" aria-labelledby="sp-h" data-name="${esc(frame.name)}">
    <header class="pp-head">
      <div class="pp-t"><h3 id="sp-h">Send a photo</h3><p class="pp-sub"><span>${esc(frame.displayName || frame.name)}</span><span class="pp-why">${esc(fateText(policy))}</span></p></div>
      <button class="btn pp-x" type="button" data-send="close" aria-label="Close" title="Close">${icon("x", "")}</button>
    </header>
    <div class="pp-body">
      <div class="sp-pick">
        <label class="sp-drop"><input class="vh" type="file" accept="image/jpeg,image/png,image/webp">${icon("photo", "")}<b>Choose a file or drop it here</b><span>JPEG, PNG or WebP, up to ${MAX_SENT_MB} MB</span></label>
        ${last ? `<div class="sp-last">${last.state === "broken"
          ? "<span><b>Last sent photo</b> · could not be read. Choose it on your device again.</span>"
          : `<img alt="" src="${esc(thumbSrc(last.guid))}"><span><b>Last sent photo</b> · ${esc(ago(last.sentAt, Date.now()))}</span><button class="btn" type="button" data-send="again">Use again</button>`}<button class="btn" type="button" data-send="remove">${icon("trash")}Remove</button></div>` : ""}
      </div>
      <div class="sp-edit" hidden>
        <section><h4 class="fp-h">Crop</h4>${smart ? '<div class="sp-crop"></div>' : '<p class="sp-off">Select Smart fill in Fit to choose a crop.</p>'}</section>
        <section><h4 class="fp-h">Preview</h4><div class="dv" data-kind="openpaper" data-rot="${turnOf(frame)}" data-state="loading"><div class="dv-body"><div class="dv-screen"></div></div><div class="dv-empty"></div></div></section>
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
 * @param {{policy?: {stay?: string, keepLast?: boolean}, send: (guid: string, stop: AbortSignal, unsure: () => void) => Promise<void>,
 *   remove: (guid: string, stop: AbortSignal, unsure: () => void) => Promise<string>, refresh: () => Promise<void>,
 *   saveLook: (guid: string, look: string|null) => Promise<string|null>,
 *   lookField: (select: HTMLSelectElement, guid: string, can: boolean, own: string|null) => void}} page what frames.js
 *   does for it: Send and Remove throw why they did not go through and say `unsure` while they cannot tell, Remove
 *   answers with what is left to say; saveLook and lookField are the gallery's
 */
export function openSend(host, frame, page) {
  closeSend();
  const base = `/api/v2/frames/clients/${encodeURIComponent(frame.name)}`;
  const dialog = /** @type {HTMLDialogElement} */ (fromHtml(sendHtml(frame, page.policy)));
  const part = (/** @type {string} */ selector) => /** @type {any} */ (dialog.querySelector(selector));
  const closed = new AbortController();
  /** The photo it is about, a draft of this dialog; "" before there is one. */
  let guid = "";
  /** What runs: one thing at a time, and no other is taken meanwhile. @type {""|"upload"|"send"|"remove"} */
  let busy = "";
  /** How the last change of that photo's look and of its crop stand: being saved, or why it was not. `want`: the look. */
  let edits = unchanged();
  /** pixdcon has a crop for it that somebody made: a draft of the last photo comes with that one's. */
  let cropped = false;
  /** Previews asked for: each has an address of its own. */
  let views = 0;
  /** A turn can ask for another shape while the previous crop is still loading. */
  let cropRequest = 0;

  /** @param {string|null} [look] the look it starts with, as pixdcon said it when it made the draft */
  function unchanged(look = null) {
    return { look: { saving: false, failed: "", want: look }, crop: { saving: false, failed: "" } };
  }

  /** The dialog from its state, and what there is to say: a change that was not saved until it is.
   * @param {string} [text] @param {boolean} [bad] */
  function paint(text = "", bad = false) {
    const { look: ofLook, crop: ofCrop } = edits;
    const said = text ? [`<span>${esc(text)}</span>`] : [];
    if (!busy && ofLook.failed)
      said.push(`<span>The look was not saved: ${esc(ofLook.failed)} <button class="link" type="button" data-send="look">Try again</button></span>`);
    if (!busy && ofCrop.failed) said.push(`<span>The crop was not saved: ${esc(ofCrop.failed)}</span>`);
    const saved = !ofLook.saving && !ofLook.failed && !ofCrop.saving && !ofCrop.failed;
    bad ||= !busy && !!(ofLook.failed || ofCrop.failed);
    part(".sp-pick").hidden = guid !== "";
    part(".sp-edit").hidden = guid === "";
    // The crop's buttons are not this dialog's own: none of them while something runs.
    part(".sp-edit").toggleAttribute("inert", busy !== "");
    part('[data-send="other"]').hidden = guid === "";
    for (const button of dialog.querySelectorAll('[data-send]:not([data-send="close"])')) setAttr(button, "aria-disabled", busy ? "true" : null);
    setAttr(part('[data-send="go"]'), "aria-disabled", guid && !busy && saved ? null : "true");
    part("input").disabled = busy !== "";
    const look = part(".sp-look-s");
    // It shows what the draft came with or what was asked for since: when that failed, Send waits for it, or for
    // another choice. The overview may be older than both.
    if (look) page.lookField(look, guid, guid !== "" && !busy, ofLook.want);
    part(".pp-pick").classList.toggle("bad", bad);
    setHtml(part(".pp-pick"), said.length ? `${busy ? icon("spinner") : bad ? icon("alert") : ""}${said.join(" ")}` : "");
  }

  /** The dialog is done with a photo. pixdcon keeps it if it was sent. @param {string} id */
  async function discard(id) {
    try {
      await call("DELETE", `${base}/photos/${encodeURIComponent(id)}/draft`);
    } catch {
      // pixdcon deletes it by itself after a day.
    }
  }

  /** @param {File} file */
  async function take(file) {
    if (busy) return;
    if (file.size > MAX_SENT_MB * 1024 ** 2) return paint(`The photo is larger than ${MAX_SENT_MB} MB`, true);
    await open("Uploading…", "Not uploaded", () => upload(`${base}/photos`, file, closed.signal));
  }

  /** A new draft is what the dialog is about, in place of the one before. @param {string} doing @param {string} not
   * @param {() => Promise<any>} ask */
  async function open(doing, not, ask) {
    busy = "upload";
    paint(doing);
    let photo;
    try {
      photo = await ask();
    } catch (error) {
      if (closed.signal.aborted) return;
      busy = "";
      return paint(`${not}: ${reason(error)}`, true);
    }
    if (closed.signal.aborted) return void discard(photo.guid);
    if (guid) void discard(guid);
    guid = photo.guid;
    edits = unchanged(photo.look);
    cropped = photo.cropped;
    busy = "";
    paint(photo.warning ?? "", !!photo.warning);
    await show();
  }

  function turned() {
    if (!guid) return;
    if (part(".sc-row.editing") || edits.crop.saving || edits.crop.failed) draw();
    else void show();
  }

  /** The photo's crop, then its picture as the frame would draw it: that needs the crop, and pixdcon renders one at a time. */
  async function show() {
    const id = guid;
    const turn = part(".dv").dataset.rot;
    const request = ++cropRequest;
    const current = () => !closed.signal.aborted && id === guid && request === cropRequest;
    const slot = part(".sp-crop");
    part(".dv-screen").replaceChildren();
    part(".dv").dataset.state = "loading";
    part(".dv-empty").textContent = "";
    if (slot) {
      slot.textContent = "Loading…";
      const url = `${base}/crops/${encodeURIComponent(id)}`;
      try {
        const decision = await call("GET", url, undefined, RENDERER_TIMEOUT_MS);
        if (!current()) return;
        slot.replaceChildren(
          makeRow("Crop", decision, url, async () => {
            if (current()) draw();
            await page.refresh();
          }, (saving, failed) => {
            if (!current()) return;
            edits.crop = { saving, failed };
            paint();
            if (!saving && !failed && turn !== part(".dv").dataset.rot) void show();
          }),
        );
      } catch (error) {
        if (!current()) return;
        slot.textContent = `${reason(error)}${cropped ? ". The crop saved for this photo is kept." : ""}`;
      }
    }
    draw();
  }

  /** Ask for the preview. A picture of its own each time, so an earlier one that comes late is not in the page. */
  function draw() {
    if (closed.signal.aborted) return;
    const img = document.createElement("img");
    img.alt = "The photo as the frame draws it";
    img.src = `${base}/preview.png?photo=${encodeURIComponent(guid)}&h=${part(".dv").dataset.rot}&r=${++views}`;
    part(".dv-screen").replaceChildren(img);
    part(".dv").dataset.state = "loading";
    part(".dv-empty").innerHTML = '<span class="dv-wait">Rendering the preview…</span>';
  }

  /** Send, or remove the last one: frames.js's request, and how it went. @param {"send"|"remove"} what @param {string} id */
  async function run(what, id) {
    busy = what;
    paint(what === "send" ? "Sending…" : "Removing…");
    const unsure = () => paint(`pixdcon does not answer. Checking whether the photo was ${what === "send" ? "sent" : "removed"}…`);
    let failed = "";
    /** @type {string|void} */
    let left = "";
    try {
      left = await (what === "send" ? page.send(id, closed.signal, unsure) : page.remove(id, closed.signal, unsure));
    } catch (error) {
      failed = `Not ${what === "send" ? "sent" : "removed"}: ${reason(error)}`;
    }
    busy = "";
    // Closed meanwhile: only now is the photo no longer on its way.
    if (closed.signal.aborted) return void (what === "send" && failed && discard(id));
    if (!failed && what === "send") {
      guid = "";
      return dialog.close();
    }
    if (!failed) part(".sp-last").remove();
    paint(failed || (left ?? ""), !!(failed || left));
  }

  /** The photo's own look, or the frame's again. @param {string|null} want */
  async function setLook(want) {
    const id = guid;
    edits.look = { saving: true, failed: "", want };
    const saving = page.saveLook(id, want);
    paint();
    const failed = await saving;
    // Joined to the request that runs: that one says how the newest choice went.
    if (failed === null || closed.signal.aborted || id !== guid) return;
    edits.look = { ...edits.look, saving: false, failed };
    paint();
    if (!failed) draw();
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
    else if (act === "look") await setLook(edits.look.want);
    else if (act === "again") {
      await open("Opening…", "Not opened", () => call("POST", `${base}/photos/${encodeURIComponent(lastSent(frame).guid)}/copy`, undefined, RENDERER_TIMEOUT_MS));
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
      await setLook(field.value || null);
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
    if (active?.dialog === dialog) active = null;
    closed.abort();
    dialog.remove();
    // One on its way to the frame is asked about when that request is through (`run`).
    if (guid && busy !== "send") void discard(guid);
  });
  active = { name: frame.name, dialog, turned };
  host.append(dialog);
  paint();
  dialog.showModal();
}
