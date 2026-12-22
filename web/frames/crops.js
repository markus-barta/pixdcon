/* global document */
import { call, reason } from "./api.js";
import { esc } from "../js/format.js";

import {
  decisionLine,
  visibleDecision,
  moveCrop,
  initialCrop,
  previewHtml,
  position,
} from "./crop-preview.js";

/** A photo with its crop, to look at and to change. `title` goes before its shape. `tell(saving, failed)`: how its last
 * change stands, for who must not go on without it; a cancelled one is none ("Send a photo"). When a change fails, all
 * that got lost may be its answer: Cancel then goes back to the crop pixdcon has, which it asks for, and is through only
 * with that. */
export function makeRow(title, decision, url, refresh, tell = () => {}) {
  const row = document.createElement("article");
  let draft,
    drag,
    saving = false,
    // The last change failed, so `decision` may no longer be the crop pixdcon has.
    unsure = false;
  function paint() {
    row.className = "sc-row" + (draft ? " editing" : "");
    row.dataset.exception = String(Number(visibleDecision(decision, true)));
    row.innerHTML = `${previewHtml(decision, draft)}
      <div class="sc-detail"><b>${esc(title)} · ${decision.shape.width} × ${decision.shape.height}</b>
      <p>${esc(decisionLine(decision))}</p>
      ${draft ? "<p>Drag to move. Resize from the bottom right. A manual crop may cut faces.</p>" : ""}
      <div class="sc-actions">${draft ? '<button class="btn primary" data-crop="save">Save crop</button>' : ""}${draft || unsure ? '<button class="btn" data-crop="cancel">Cancel</button>' : '<button class="btn" data-crop="edit">Edit crop</button>'}
      ${decision.rule === "manual" ? '<button class="btn" data-crop="reset">Reset to automatic</button>' : ""}</div>
      <span role="status">${esc(decision.warning ?? "")}</span></div>`;
  }
  paint();
  function move(start, dx, dy, resize) {
    draft = moveCrop(decision, start, dx, dy, resize);
    row.querySelector(".sc-window").style.cssText = position(
      draft,
      decision.image,
    );
  }
  row.addEventListener("pointerdown", (e) => {
    if (!draft || saving || !e.target.closest(".sc-window") || !e.isPrimary)
      return;
    const rect = row.querySelector(".sc-stage").getBoundingClientRect();
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      rect,
      start: draft,
      resize: e.target.matches(".sc-grip"),
    };
    row.setPointerCapture(e.pointerId);
  });
  row.addEventListener("pointermove", (e) => {
    if (drag?.id !== e.pointerId || !row.hasPointerCapture(e.pointerId)) return;
    move(
      drag.start,
      ((e.clientX - drag.x) * decision.image.width) / drag.rect.width,
      ((e.clientY - drag.y) * decision.image.height) / drag.rect.height,
      drag.resize,
    );
  });
  row.addEventListener("lostpointercapture", () => {
    drag = null;
  });
  row.addEventListener("keydown", (e) => {
    if (!draft || saving || !e.target.matches(".sc-stage")) return;
    const step = Math.max(1, Math.round(decision.image.width / 100));
    const delta = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    }[e.key];
    if (!delta) return;
    e.preventDefault();
    move(draft, ...delta, e.shiftKey);
  });
  row.addEventListener("click", async (e) => {
    const action = e.target.dataset.crop;
    if (!action || saving) return;
    if (action === "edit" || (action === "cancel" && !unsure)) {
      draft = action === "edit" ? initialCrop(decision) : null;
      if (!draft) tell(false, "");
      paint();
      row.querySelector(draft ? ".sc-stage" : "button").focus();
      return;
    }
    saving = true;
    let saved = false;
    tell(true, "");
    for (const button of row.querySelectorAll("button")) button.disabled = true;
    try {
      decision =
        action === "cancel"
          ? await call("GET", url)
          : await call("PUT", url, {
              source: decision.source,
              aspect: decision.aspect,
              crop: action === "reset" ? null : draft,
            });
      saved = true;
      unsure = false;
      tell(false, "");
      draft = null;
      if (row.isConnected) paint();
      await refresh();
    } catch (error) {
      if (!saved) {
        unsure = true;
        paint();
        tell(false, reason(error));
      }
      row.querySelector('[role="status"]').textContent = reason(error);
    } finally {
      saving = false;
      for (const button of row.querySelectorAll("button"))
        button.disabled = false;
    }
  });
  return row;
}

/** One bounded request at a time. Closing discards the scan and its late answer. */
export async function inspectCrops(host, frame, refresh) {
  const dialog = document.createElement("dialog");
  dialog.className = "sc-review";
  dialog.setAttribute("aria-label", "Smart fill");
  const active = frame.settings?.fit === "smart";
  const available = frame.schema?.fit?.values?.includes("smart");
  dialog.innerHTML = `<header><h3>Smart fill · ${esc(frame.displayName || frame.name)}</h3>
    <button class="btn" type="button">Close</button>
    <p>${active ? "" : available ? "Preview only. Select Smart fill in Fit to apply these crops. " : "Preview only. This frame hasn’t reported Smart fill support. "}Hover or focus a photo for guides. Gold marks faces, green protects them. Dashed faces are ignored.</p>
    <div class="sc-controls"><label>Shape <select>
      <option value="">Current</option>
      <option value="portrait">Portrait</option>
      <option value="landscape">Landscape</option>
    </select></label>
    <label><input type="checkbox"> Exceptions only</label></div><span role="status">Loading photos…</span></header>
    <div class="sc-list"></div>`;
  const status = dialog.querySelector('[role="status"]');
  const list = dialog.querySelector(".sc-list");
  const filter = dialog.querySelector("input");
  const shape = dialog.querySelector("select");
  dialog
    .querySelector("button")
    .addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  filter.addEventListener("change", () =>
    list.classList.toggle("exceptions", filter.checked),
  );
  shape.addEventListener("change", scan);
  host.append(dialog);
  dialog.showModal();
  const base = `/api/v2/frames/clients/${encodeURIComponent(frame.name)}`;
  let generation = 0;
  let running = false;
  // Coalesce rapid switches. Finish the outstanding GET before starting
  // another scan, but discard its answer as soon as the shape changes.
  async function scan() {
    generation++;
    list.replaceChildren();
    status.textContent = "Loading photos…";
    if (running) return;
    running = true;
    try {
      let id;
      do {
        id = generation;
        const query = shape.value ? "?shape=" + shape.value : "";
        await load(
          query,
          () => dialog.open && dialog.isConnected && id === generation,
        );
      } while (dialog.open && dialog.isConnected && id !== generation);
    } finally {
      running = false;
    }
  }
  async function load(query, current) {
    try {
      const { photos } = await call("GET", base + "/photos" + query);
      if (!current()) return;
      let checked = 0,
        exceptions = 0,
        failed = 0;
      if (!photos.length) status.textContent = "No available photos.";
      for (const photo of photos) {
        const url = base + "/crops/" + encodeURIComponent(photo.guid) + query;
        try {
          const d = await call("GET", url);
          if (!current()) return;
          if (d.exceptions.length) exceptions++;
          list.append(makeRow(photo.taken, d, url, refresh));
        } catch (error) {
          if (!current()) return;
          failed++;
          const note = document.createElement("p");
          note.textContent = photo.taken + " · " + reason(error);
          list.append(note);
        }
        status.textContent = `${++checked}/${photos.length} checked · ${exceptions} exceptions${failed ? " · " + failed + " unavailable" : ""}`;
      }
    } catch (error) {
      if (current()) status.textContent = reason(error);
    }
  }
  await scan();
}
