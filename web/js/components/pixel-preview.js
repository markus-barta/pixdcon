/* global document, getComputedStyle */
/**
 * Component: pixel preview.
 *
 * A canvas at a whole-number scale with `image-rendering: pixelated`.
 * In a list: Pixoo 2× (128×128), Ulanzi 4× (128×32). A display's page: Pixoo 5×
 * (320×320), Ulanzi 10× (320×80). Enlarged: the largest whole-number scale
 * that fits. The pixel grid (device setting) is drawn at 4× and above.
 * Offline: the last frame under a 55 to 60 % black veil. No frame yet: a
 * black box with the reason. A frame is checked before it is drawn; a bad one
 * shows "Unreadable picture" (matrix B-180). Each preview holds its own canvas
 * element, never an id derived from the device name (B-178).
 *
 * The Devices rows (PIXD-114 B7) show every display in a box of their own
 * (Pixoo 80 px, Ulanzi 176 × 44, smaller on a phone): with `box: "css"` the
 * canvas keeps its whole-number scale and the page's stylesheet sizes it. A
 * built-in mode draws without pixdcon (B2): `icon` puts a tile with that
 * icon in place of a reason, the reason being its tooltip.
 *
 * Owner: UI worker.
 */

/** Opacity of the grid lines, as the mockups draw them. */
const GRID = 0.85;

/**
 * @param {HTMLElement} host
 * @param {{scale: number|"fit", grid: boolean, veil?: number, size?: {width: number, height: number}, label?: string, box?: "css"}} options veil: opacity of the offline veil (0.55 table, 0.6 device page); size: the display's size, for the box before the first frame; box "css": the stylesheet sizes the box
 * @returns {{draw: (frame: {width: number, height: number, rgb: Uint8Array|null}|null, state: {veil: boolean, reason: string|null, spinner?: boolean, icon?: string|null}) => void, destroy: () => void, setGrid: (grid: boolean) => void, resize: () => void, scale: () => number}}
 */
export function createPixelPreview(host, options) {
  const canvas = document.createElement("canvas");
  canvas.className = "pv";
  canvas.setAttribute("role", "img");
  if (options.label) canvas.setAttribute("aria-label", options.label);
  const empty = document.createElement("div");
  empty.className = "pv pv-empty";
  empty.setAttribute("role", "img");
  host.append(canvas, empty);
  let grid = options.grid;
  const sized = options.box !== "css";
  /** @type {{frame: any, veil: boolean, reason: string|null, spinner: boolean, icon: string|null, scale: number}|null} */
  let last = null;

  /** @param {number} width @param {number} height @returns {number} */
  function scaleFor(width, height) {
    if (options.scale !== "fit") return options.scale;
    // The box inside the host's padding (the enlarged view's stage has 16 px).
    const style = getComputedStyle(host);
    const across = host.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const down = host.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return Math.max(1, Math.floor(Math.min(across / width, down / height)));
  }

  /**
   * @param {{width: number, height: number, rgb: Uint8Array|null}|null} frame
   * @param {{veil: boolean, reason: string|null, spinner?: boolean, icon?: string|null}} state
   */
  function draw(frame, state) {
    const size = frame ?? options.size ?? { width: 64, height: 64 };
    const scale = scaleFor(size.width, size.height);
    const spinner = Boolean(state.spinner);
    const tile = frame === null ? (state.icon ?? null) : null;
    if (
      last &&
      last.frame === frame &&
      last.veil === state.veil &&
      last.reason === state.reason &&
      last.spinner === spinner &&
      last.icon === tile &&
      last.scale === scale
    )
      return;
    last = { frame, veil: state.veil, reason: state.reason, spinner, icon: tile, scale };
    const usable =
      frame !== null &&
      frame.rgb instanceof Uint8Array &&
      frame.rgb.length === frame.width * frame.height * 3;
    if (!usable) {
      canvas.hidden = true;
      empty.hidden = false;
      if (sized) {
        empty.style.width = `${size.width * scale}px`;
        empty.style.height = `${size.height * scale}px`;
      }
      const reason = frame !== null && !usable ? "Unreadable picture" : (state.reason ?? "");
      empty.replaceChildren();
      empty.className = tile ? "pv pv-empty pv-built" : "pv pv-empty";
      if (tile) {
        empty.setAttribute("title", reason);
        empty.setAttribute("aria-label", reason);
        empty.innerHTML = `<svg class="i" aria-hidden="true"><use href="#i-${tile}"/></svg>`;
        return;
      }
      empty.removeAttribute("title");
      empty.removeAttribute("aria-label");
      if (spinner && size.height * scale >= 64) {
        const wrap = document.createElement("span");
        wrap.style.cssText =
          "display:flex;flex-direction:column;align-items:center;gap:8px;font-size:12px";
        wrap.innerHTML = `<svg class="i spin" aria-hidden="true"><use href="#i-spinner"/></svg>`;
        wrap.append(reason);
        empty.append(wrap);
      } else empty.append(reason);
      return;
    }
    canvas.hidden = false;
    empty.hidden = true;
    const { width, height, rgb } = /** @type {{width: number, height: number, rgb: Uint8Array}} */ (frame);
    const w = width * scale;
    const h = height * scale;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    if (sized) {
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    const context = canvas.getContext("2d");
    if (!context) return;
    const image = context.createImageData(w, h);
    const out = image.data;
    const dim = state.veil ? 1 - (options.veil ?? 0.6) : 1;
    const lines = grid && scale >= 4;
    for (let y = 0; y < h; y += 1) {
      const sy = Math.floor(y / scale);
      const lineY = lines && y % scale === 0;
      for (let x = 0; x < w; x += 1) {
        const sx = Math.floor(x / scale);
        const from = (sy * width + sx) * 3;
        let factor = dim;
        if (lineY || (lines && x % scale === 0)) factor *= 1 - GRID;
        const to = (y * w + x) * 4;
        out[to] = rgb[from] * factor;
        out[to + 1] = rgb[from + 1] * factor;
        out[to + 2] = rgb[from + 2] * factor;
        out[to + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);
    glow(rgb, width * height, dim);
  }

  /**
   * The light the display throws on the wall: the mean colour of its lit
   * pixels, at full strength, and how much of the display is lit. The
   * stylesheet draws it as a soft halo around the preview (--glow, --glow-a
   * in app.css); a dark or veiled display throws little or none.
   *
   * @param {Uint8Array} rgb @param {number} pixels @param {number} dim
   */
  function glow(rgb, pixels, dim) {
    let [r, g, b, lit] = [0, 0, 0, 0];
    for (let i = 0; i < rgb.length; i += 3) {
      if (rgb[i] + rgb[i + 1] + rgb[i + 2] < 48) continue;
      r += rgb[i];
      g += rgb[i + 1];
      b += rgb[i + 2];
      lit += 1;
    }
    const peak = Math.max(r, g, b, 1);
    const colour = lit ? [r, g, b].map((sum) => Math.round((255 * sum) / peak)).join(" ") : "0 0 0";
    const strength = lit ? Math.min(0.5, 0.16 + (0.9 * lit) / pixels) * dim : 0;
    canvas.style.setProperty("--glow", colour);
    canvas.style.setProperty("--glow-a", strength.toFixed(2));
  }

  return {
    draw,
    destroy() {
      canvas.remove();
      empty.remove();
    },
    setGrid(value) {
      if (grid === value) return;
      grid = value;
      last = null;
    },
    resize() {
      last = null;
    },
    /** @returns {number} the whole-number scale of the last drawing */
    scale: () => last?.scale ?? 1,
  };
}
