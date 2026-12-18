/** @typedef {import("../../src/frames/smart-crop.js").Decision} Decision */
/** @typedef {import("../../src/frames/smart-crop.js").Rect} Rect */
/** @typedef {import("../../src/frames/smart-crop.js").Size} Size */
/** @typedef {Decision & {guid:string,shape:Size,source:string}} View */

/** @param {Decision} d */
export function decisionLine(d) {
  const count = d.faces.filter((f) => f.used).length;
  return [
    count + (count === 1 ? " face" : " faces"),
    d.fallback ? d.fallback + " → fitted" : d.rule,
    d.eyesOnThird && "eyes on 1/3",
    !d.fallback && `crop ${Math.round(d.share * 100)}%`,
    ...d.exceptions.filter((e) => e !== d.fallback),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** @param {Decision} d @param {boolean} onlyExceptions */
export function visibleDecision(d, onlyExceptions) {
  return !onlyExceptions || d.exceptions.length > 0;
}

// Every pointer move starts from the original rectangle. Work in upright
// source pixels even if the responsive preview is much smaller.
/** @param {{image:Size,shape:Size}} view @param {Rect} start @param {number} dx @param {number} dy @param {boolean} resize */
export function moveCrop({ image, shape }, start, dx, dy, resize) {
  /** @param {number} n @param {number} max */
  const clamp = (n, max) => Math.min(max, Math.max(0, Math.round(n)));
  const { left, top, width, height } = start;
  if (!resize)
    return {
      ...start,
      left: clamp(left + dx, image.width - width),
      top: clamp(top + dy, image.height - height),
    };
  const ratio = shape.width / shape.height;
  const max = Math.min(image.width - left, (image.height - top) * ratio);
  const desired =
    width + (Math.abs(dx) >= Math.abs(dy * ratio) ? dx : dy * ratio);
  const w = Math.min(
    max,
    Math.max(Math.min(max, Math.max(1, ratio, image.width * 0.03)), desired),
  );
  // Choose one integral side first to limit the aspect error to half a pixel.
  const pixels = Math.max(1, Math.round(w));
  const rows = Math.max(1, Math.round(w / ratio));
  return ratio >= 1
    ? {
        left,
        top,
        width: pixels,
        height: Math.max(1, Math.round(pixels / ratio)),
      }
    : { left, top, width: Math.max(1, Math.round(rows * ratio)), height: rows };
}

/** @param {View} d */
export function initialCrop(d) {
  if (d.mode === "crop") return d.crop;
  const { width, height } = d.image;
  const box = moveCrop(d, { left: 0, top: 0, width, height }, 0, 0, true);
  return {
    ...box,
    left: Math.round((width - box.width) / 2),
    top: Math.round((height - box.height) / 2),
  };
}

/** @param {Rect} box @param {Size} image */
export function position(box, image) {
  return `left:${(100 * box.left) / image.width}%;top:${(100 * box.top) / image.height}%;width:${(100 * box.width) / image.width}%;height:${(100 * box.height) / image.height}%`;
}

/** @param {View} d @param {Rect|null} [draft] */
export function previewHtml(d, draft) {
  const { image, faces } = d;
  const marks = faces
    .map(
      (
        f,
      ) => `<span class="sc-face ${f.used ? "" : "ignored"}" style="${position(f.box, image)}"></span>
    ${f.used ? `<span class="sc-zone" style="${position(f.zone, image)}"></span>` : ""}
    ${f.eyes.map(([x, y]) => `<i class="sc-eye" style="left:${(100 * x) / image.width}%;top:${(100 * y) / image.height}%"></i>`).join("")}`,
    )
    .join("");
  return `<div class="sc-stage" style="aspect-ratio:${image.width}/${image.height};max-width:${((draft ? 54 : 24) * image.width) / image.height}vh" tabindex="0" aria-label="${draft ? "Use arrow keys to move. Hold Shift to resize." : "Show crop and face guides"}">
    <img alt="" draggable="false" loading="lazy" src="/api/v2/frames/photos/${encodeURIComponent(d.guid)}.jpg?r=${encodeURIComponent(d.source)}">
    <div class="sc-guides">${marks}<span class="sc-window" style="${position(draft ?? d.crop, image)}">${draft ? '<i class="sc-grip"></i>' : ""}</span></div></div>`;
}

/** Place the upright thumbnail behind the mini's screen. A different reported
 * aspect gets bars instead of another crop. Until a decision arrives show all.
 * @param {{mode:string,image:Size,crop:Rect}|undefined} preview @param {number} turn */
export function tabletStyle(preview, turn) {
  if (preview?.mode !== "crop") return null;
  const { image, crop } = preview;
  const screen = turn === 0 || turn === 180 ? 3 / 4 : 4 / 3;
  const ratio = crop.width / crop.height;
  const x = Math.min(1, ratio / screen),
    y = Math.min(1, screen / ratio);
  const left = crop.left / image.width,
    top = crop.top / image.height;
  const right = 1 - (crop.left + crop.width) / image.width;
  const bottom = 1 - (crop.top + crop.height) / image.height;
  const w = (x * image.width) / crop.width,
    h = (y * image.height) / crop.height;
  return `object-fit:fill;width:${100 * w}%;height:${100 * h}%;left:${50 * (1 - x) - 100 * w * left}%;top:${50 * (1 - y) - 100 * h * top}%;clip-path:inset(${100 * top}% ${100 * right}% ${100 * bottom}% ${100 * left}%)`;
}
