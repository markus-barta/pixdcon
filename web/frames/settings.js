/* global HTMLButtonElement, HTMLElement, HTMLInputElement, HTMLSelectElement */
/**
 * The settings form of one frame (PIXD-136), built from the schema the frame
 * (or its type) gives: src/frames/schema.js, kinds enum, range, int, time and
 * window. Known settings get a human label, a unit, a hint and a group;
 * unknown ones show their key and a control by kind, so a frame that reports
 * a new setting is still editable.
 *
 * Controls: a few choices are radio buttons drawn as buttons (arrow keys and
 * the form work without script), many choices a select, a choice of false and
 * true a switch (read back as a boolean), a range a slider with its value, an
 * int with presets its presets plus "Custom", a window a switch with two
 * times.
 *
 * `readForm` reads the values back in the shape PATCH takes. The page's save
 * queue (saver.js) compares them with the first read after the form was
 * built (never with the server's values: a slider snaps a reported 0.73 to
 * its step, which is no edit) and sends the keys that differ, when they
 * change.
 *
 * No calls and no listeners here: frames.js owns both. Owner: UI worker.
 */

import { icon } from "../js/dom.js";
import { esc } from "../js/format.js";
import { FINE_ROWS, LOOKS, METHODS, OWN_ROWS, methodRules, pictureHtml, preparationOf, tunedText } from "./looks.js";
import { orientGlyph } from "./parts.js";

/** The key the frame's name on this page has in the read values (no setting key can be this). */
export const NAME_KEY = "@name";
/** The row of the frame's room (Display Admin, PIXD-138); like the name, not a setting of the frame. */
export const ROOM_KEY = "@room";

const minutes = (/** @type {number} */ n) =>
  n >= 1440 && n % 1440 === 0 ? `${n / 1440} ${n === 1440 ? "day" : "days"}` : n >= 60 && n % 60 === 0 ? `${n / 60} h` : `${n} min`;
const seconds = (/** @type {number} */ n) => (n >= 60 && n % 60 === 0 ? `${n / 60} min` : `${n} s`);
const share = (/** @type {number} */ n) => `${Math.round(n * 100)} %`;
/** "20-6" of the iPad → "20:00 – 06:00". */
const nightSpan = (/** @type {unknown} */ v) => {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(String(v));
  return match ? `${match[1].padStart(2, "0")}:00 – ${match[2].padStart(2, "0")}:00` : String(v) === "off" ? "Off" : String(v);
};

/**
 * @typedef {object} Field
 * @property {string} label
 * @property {"show"|"night"|"picture"|"screen"|"frame"|"other"} group
 * @property {string} [hint]
 * @property {string} [unit]
 * @property {(value: any) => string} [text] how a value reads
 * @property {Record<string, string>} [options] how an enum's values read
 * @property {(value: any, now: Date) => string} [valueHint] the hint for the chosen value (it follows the choice)
 */

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/**
 * What each "Photos from" choice shows, in plain words (PIXD-142; the iPad's
 * own sheet says the same since its release 22). "This month" and "On this
 * day" pick from every year, not only this one.
 * @param {any} value @param {Date} now @returns {string}
 */
function rangeHint(value, now) {
  /** @type {Record<string, string>} */
  const lines = {
    all: "Every photo in the album.",
    d30: "Photos taken in the last 30 days.",
    d90: "Photos taken in the last 90 days.",
    m12: "Photos taken in the last 12 months.",
    m24: "Photos taken in the last 24 months.",
    ytd: "Photos taken since 1 January this year.",
    lastyear: "Photos taken last year, January to December.",
    thismonth: `This month in every year: now every ${MONTHS[now.getMonth()]}.`,
    onthisday: "Around today's date in every year, a week either side.",
    years: "The years ticked below, one or more.",
  };
  return lines[String(value)] ?? "Which photos the frame shows.";
}

/** @type {Record<string, Field>} */
const FIELDS = {
  interval_min: { label: "Change the picture every", group: "show", unit: "min", text: minutes },
  interval: { label: "Change the photo every", group: "show", unit: "s", text: seconds },
  order: { label: "Order", group: "show", options: { date: "By date", random: "Shuffled" } },
  night: { label: "Night pause", group: "night", hint: "No picture changes during these hours.", text: nightSpan },
  night_style: { label: "At night", group: "night", hint: "What the screen does during the night pause.", options: { dim: "Dim", dark: "Dark (screen off)" } },
  night_wake: { label: "A wake lasts", group: "night", unit: "min", hint: "How long a tap or a Next, Previous or Resume from here keeps the frame awake in a dark night; Pause does not wake it.", text: (v) => (v === "morning" ? "Until morning" : minutes(Number(v))) },
  range: { label: "Photos from", group: "show", options: { all: "All", d30: "Last 30 days", d90: "Last 90 days", m12: "Last 12 months", m24: "Last 24 months", ytd: "This year", lastyear: "Last year", thismonth: "This month", onthisday: "On this day", years: "Chosen years" }, valueHint: rangeHint },
  range_years: { label: "Years", group: "show", hint: "For “Chosen years”: tick one or more.", text: (v) => String(v) },
  effect: { label: "Transition", group: "show", options: { none: "None", fade: "Fade", slide: "Slide", zoom: "Zoom", flip: "Flip", random: "Mixed" } },
  motion: { label: "Slow zoom", group: "show", hint: "A gentle zoom across the photo while it is up.", options: { off: "Off", weak: "Weak", medium: "Medium", strong: "Strong" } },
  motion_target: { label: "Zoom towards", group: "show", options: { eyes: "The eyes", center: "The middle", random: "Anywhere" } },
  motion_faces: { label: "Zoom to faces", group: "show" },
  motion_way: { label: "Zoom", group: "show", options: { in: "In", out: "Out", both: "In and out" } },
  motion_time: { label: "Zoom lasts", group: "show", unit: "s", text: (v) => (v === "half" ? "Half the time" : v === "full" ? "The whole time" : seconds(Number(v))) },
  motion_ease: { label: "Ease the zoom", group: "show" },
  date_faint: { label: "Faint date", group: "screen", hint: "The date in a lighter tone." },
  night_weekend: { label: "Weekends one hour longer", group: "night", hint: "The night ends an hour later on Saturday and Sunday." },
  night_brightness: { label: "Brightness at night", group: "night", text: share },
  fit: { label: "Fit", group: "picture", hint: "Fill crops the edges; the whole photo leaves bars.", options: { fill: "Fill the screen", fit: "Whole photo", smart: "Smart fill" } },
  match_orientation: { label: "Matching photos only", group: "picture", hint: "Match the frame shape; near-square photos match both. If none match, show all." },
  orientation: { label: "Orientation", group: "picture", hint: "Clockwise turn seen from the front; OpenPaper starts in portrait, Inkplate in landscape.", text: (v) => `${v}°` },
  date: { label: "Date on the picture", group: "screen", hint: "When the photo was taken, in a corner.", options: { off: "Off", year: "Year", month: "Month", day: "Day" } },
  overlay_style: { label: "Date, number and status marks", group: "screen", hint: "How the date, the photo number and the frame's battery and status marks sit on the photo.", options: { fade: "Dark fade", soft: "Soft outline", outline: "Outline", raster: "Raster", tint: "Grey tint", plate: "White plate" } },
  number: { label: "Photo number", group: "screen", hint: "The photo's place in the album by date, small, bottom right.", options: { off: "Off", x: "#15", "x/y": "15/196" } },
  // OpenPaper's caption letters (PIXD-194): its date and number, beside them.
  caption_font: { label: "Caption", group: "screen", hint: "Tiny and Small are white pixel letters, 5 and 7 dots high.", options: { classic: "Classic", tiny: "Tiny", small: "Small" } },
  caption_edge: { label: "Edge", group: "screen", hint: "Black dots round the letters: Shadow lower right, Ring all round.", options: { none: "None", shadow: "Shadow", ring: "Ring" } },
  mark_battery: { label: "Battery mark", group: "screen", hint: "Top right while the frame runs on its battery (or on USB once full); at 15 % or less it shows anyway." },
  mark_charging: { label: "Charging mark", group: "screen", hint: "Top right while it charges: the battery with “lädt” and the time to full." },
  // The looks and the mixing methods are named in looks.js, which draws their rows for OpenPaper (PIXD-190).
  look: { label: "Look", group: "picture", hint: "Choosing a look resets the fine-tuning controls.", options: Object.fromEntries(LOOKS.map((look) => [look.id, look.name])) },
  inks: { label: "Inks", group: "picture", options: { calibrated: "Calibrated", original: "Original", custom: "Custom", bw: "Black and white", accent: "One colour", warm: "Red and yellow" } },
  accent: { label: "Two-tone colour", group: "picture", options: { red:"Red", blue:"Blue", yellow:"Yellow", green:"Green" } },
  custom_inks: { label: "Custom inks", group: "picture", hint: "Black and white are always included." },
  prepare: { label: "Colour preparation", group: "picture", options: { calibrated: "Calibrated", mixtures: "Ink mixtures" } },
  optimize: { label: "Automatic tone", group: "picture", hint: "Sets exposure and contrast from each photo." },
  saturation: { label: "Colour saturation", group: "picture", text: (v) => Number(v).toFixed(2) },
  contrast: { label: "Contrast", group: "picture", text: (v) => Number(v).toFixed(2) },
  dither: { label: "Mixing method", group: "picture", options: Object.fromEntries(METHODS.map((method) => [method.id, method.name])) },
  serpentine: { label: "Serpentine scan", group: "picture", hint: "Alternate the scan direction on each row." },
  caption_inset: { label: "Caption inset", group: "screen", unit: "px", hint: "Keeps date and number clear of the mat." },
  gamma: { label: "E-paper gamma", group: "picture", hint: "Lower lifts the shadows; 1 leaves the photo as it is.", text: (v) => Number(v).toFixed(2) },
  brightness: { label: "Brightness", group: "picture", text: share },
  sync_at: { label: "Daily sync at", group: "frame", hint: "When the frame wakes to fetch pictures and settings." },
  battery_mah: { label: "Battery capacity", group: "frame", unit: "mAh", hint: "For the estimate of the time left." },
  menu_previews: { label: "Previews in the menu", group: "frame", hint: "Small pictures of the previous and next photo in the frame's menu. Off opens the menu faster." },
};

/** @type {Array<[Field["group"], string]>} */
const GROUPS = [
  ["show", "Slideshow"],
  ["night", "Night"],
  ["picture", "Picture"],
  ["screen", "On the screen"],
  ["frame", "Frame"],
  ["other", "More"],
];
/** OpenPaper (PIXD-190): the picture first, its looks on top; then how its renders stand, then the rest. */
const PAPER_GROUPS = /** @type {typeof GROUPS} */ ([GROUPS[0], GROUPS[2], GROUPS[1], ...GROUPS.slice(3)]);

/** What a setting without an entry above has: its key as words, in the last group. @type {Field} */
const FALLBACK = { label: "", group: "other" };

/** @param {string} key @returns {Field} */
function fieldOf(key) {
  return Object.hasOwn(FIELDS, key) ? FIELDS[key] : FALLBACK;
}

/** @param {string} key @param {unknown} value @returns {string} how a value reads */
export function valueText(key, value) {
  const field = fieldOf(key);
  if (field.options && Object.hasOwn(field.options, String(value))) return field.options[String(value)];
  if (field.text) return field.text(value);
  if (typeof value === "number") return String(Math.round(value * 100) / 100);
  // A choice of a setting this page has no words for: its own word, readable ("dim_slow" → "Dim slow").
  const words = String(value).replaceAll("_", " ");
  return field === FALLBACK ? words.charAt(0).toUpperCase() + words.slice(1) : String(value);
}

/** @param {string} key @returns {string} the label of a setting */
export function labelOf(key) {
  if (key === NAME_KEY) return "Name";
  if (key === ROOM_KEY) return "Room";
  const field = fieldOf(key);
  if (field !== FALLBACK) return field.label;
  const words = key.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A choice of exactly false and true is a switch: its row has the kind
 * "bool", and its value is read back as a boolean, never as a string.
 *
 * @param {any} spec @returns {boolean}
 */
function isSwitch(spec) {
  const values = Array.isArray(spec?.values) ? spec.values : [];
  return spec?.kind === "enum" && values.length === 2 && values.includes(true) && values.includes(false);
}

/**
 * @param {string} id @param {string} key @param {any} spec @param {unknown} value
 * @param {Field} field @param {any} frame
 * @returns {{html: string, own: boolean}} the control; own: it is one input the row's label names with `for`
 */
function control(id, key, spec, value, field, frame) {
  if (isSwitch(spec)) {
    const on = value === true;
    return {
      own: false,
      html: `<label class="sw"><input class="vh" type="checkbox" role="switch" id="${id}" aria-labelledby="${id}-l"${on ? " checked" : ""}><span class="sw-t" aria-hidden="true"></span><span class="sw-l" aria-hidden="true">${on ? "On" : "Off"}</span></label>`,
    };
  }
  if (spec.kind === "enum") {
    const values = /** @type {Array<string|number>} */ (spec.values ?? []);
    if (values.length > 8 || (key === "inks" && frame.type === "openpaper")) {
      const options = values
        .map((v) => `<option value="${esc(JSON.stringify(v))}"${v === value ? " selected" : ""}>${esc(valueText(key, v))}</option>`)
        .join("");
      return { own: true, html: `<span class="select fs-select"><select id="${id}">${options}</select>${icon("down", "")}</span>` };
    }
    const openpaper = key === "orientation" && frame.type === "openpaper";
    const choiceText = (v) => openpaper
      ? ({ auto: "Auto", 0: "Portrait", 180: "Portrait 180", 90: "Landscape", 270: "Landscape 180" })[v]
      : valueText(key, v);
    const glyphs = key === "orientation" && !openpaper;
    // OpenPaper's colour preparation: the calibrated inks first, the one the new methods bring marked as new.
    const prepare = key === "prepare" && frame.type === "openpaper";
    const options = (prepare ? [...values].sort((a, b) => Number(a === "mixtures") - Number(b === "mixtures")) : values)
      .map(
        (v, i) =>
          `<label class="ch-o"><input class="vh" type="radio" id="${id}-${i}" name="${id}" value="${esc(JSON.stringify(v))}"${v === value ? " checked" : ""}><span>${glyphs ? orientGlyph(Number(v)) : ""}${esc(choiceText(v))}${prepare && v === "mixtures" ? '<span class="tag-new">New</span>' : ""}</span></label>`,
      )
      .join("");
    // One choice of a few: a segmented control (the approved frame-settings design, PIXD-138).
    return { own: false, html: `<div class="ch fs-seg${glyphs ? " glyphs" : ""}" role="radiogroup" aria-labelledby="${id}-l">${options}</div>` };
  }
  if (spec.kind === "range") {
    const step = spec.step ?? (spec.to - spec.from) / 20;
    const wedge =
      key === "gamma" && frame.capabilities.includes("images")
        ? `<a class="fs-wedge" href="/api/v2/frames/clients/${encodeURIComponent(frame.name)}/wedge.png" target="_blank" rel="noopener" title="The calibration wedge with the saved gamma: eight grey steps that should look evenly spaced on the frame">
            <img class="fs-wedge-img" alt="" width="48" height="36" data-rot="${Number(frame.settings?.orientation) || 0}" loading="lazy" decoding="async" src="/api/v2/frames/clients/${encodeURIComponent(frame.name)}/wedge.png?r=${Number(frame.settingsRev) || 0}"><span>Calibration wedge</span></a>`
        : "";
    return {
      own: true,
      html: `<span class="fs-range"><input id="${id}" type="range" min="${Number(spec.from)}" max="${Number(spec.to)}" step="${Number(step)}" value="${esc(String(value))}"><output class="val num" for="${id}">${esc(valueText(key, value))}</output></span>${wedge}`,
    };
  }
  if (spec.kind === "int") {
    // Presets may include a name ("morning"): radio values are JSON, so a name comes back as a string.
    const presets = /** @type {Array<number|string>} */ (spec.presets ?? []);
    const unit = field.unit ? `<span class="fs-unit">${esc(field.unit)}</span>` : "";
    const range = `${Number(spec.min)} to ${Number(spec.max)}${field.unit ? ` ${field.unit}` : ""}`;
    const custom = typeof value === "number" ? String(value) : "";
    const number = (/** @type {boolean} */ hidden, /** @type {string} */ name) =>
      `<span class="fs-num"${hidden ? " hidden" : ""}><input class="input num" id="${id}" type="number" inputmode="numeric" min="${Number(spec.min)}" max="${Number(spec.max)}" step="1" required value="${esc(custom)}"${name} title="${esc(range)}">${unit}</span>`;
    if (presets.length === 0) return { own: true, html: number(false, "") };
    const isPreset = presets.includes(/** @type {number|string} */ (value));
    const options = [...presets, "custom"]
      .map(
        (v, i) =>
          `<label class="ch-o"><input class="vh" type="radio" id="${id}-${i}" name="${id}-p" value="${v === "custom" && i === presets.length ? "custom" : esc(JSON.stringify(v))}"${(i === presets.length ? !isPreset : v === value) ? " checked" : ""}><span>${i === presets.length ? "Custom" : esc(valueText(key, v))}</span></label>`,
      )
      .join("");
    // The frame's presets as dots on a line, the picked one large; Custom at its end opens the number (the approved
    // frame-settings design, PIXD-138). The arrow keys step from dot to dot (a radio group).
    return {
      own: false,
      // Many dots (more than 6): only the first, the last and the picked one carry their label on the line; the
      // others show it on hover and focus, and every dot keeps its name for a screen reader.
      // Under the choices of an e-paper frame's interval: until when its batteries last with each (PIXD-219). The slot
      // is frames.js's, which reckons the days (battery.js whatIf); it is out of sight while there is nothing to say.
      html: `<div class="ch line${presets.length + 1 > 6 ? " dense" : ""}" role="radiogroup" aria-labelledby="${id}-l" style="--n:${presets.length + 1}">${options}</div>${key === "interval_min" && frame.capabilities?.includes("battery") ? '<div class="wi" hidden></div>' : ""}${number(isPreset, ` aria-label="${esc(`${labelOf(key)}, custom, ${range}`)}"`)}`,
    };
  }
  if (spec.kind === "set") {
    // Some of the values (iPad range_years): one chip per value, any number of them on.
    const values = /** @type {Array<string|number>} */ (spec.values ?? []);
    const picked = Array.isArray(value) ? value : [];
    const options = values
      .map(
        (v, i) =>
          `<label class="ch-o"><input class="vh" type="checkbox" id="${id}-${i}" value="${esc(JSON.stringify(v))}"${picked.includes(v) ? " checked" : ""}><span>${esc(valueText(key, v))}</span></label>`,
      )
      .join("");
    return { own: false, html: `<div class="ch" role="group" aria-labelledby="${id}-l">${options}</div>` };
  }
  if (spec.kind === "time")
    return { own: true, html: `<input class="input num fs-time" id="${id}" type="time" required value="${esc(String(value))}">` };
  if (spec.kind === "window") {
    const window = /** @type {{start: string, end: string}|null} */ (value);
    const fallback = spec.default ?? { start: "23:00", end: "07:00" };
    const on = window !== null && typeof window === "object";
    const off = on ? "" : " disabled";
    return {
      own: false,
      html: `${bandHtml(on ? window : null, fallback)}<span class="fs-window"><label class="sw"><input class="vh" type="checkbox" role="switch" id="${id}" data-part="on" aria-labelledby="${id}-l"${on ? " checked" : ""}><span class="sw-t" aria-hidden="true"></span><span class="sw-l" aria-hidden="true">${on ? "On" : "Off"}</span></label>
        <span class="fs-times"><input class="input num fs-time" id="${id}-s" type="time" required data-part="start" aria-label="${esc(`${labelOf(key)} from`)}" value="${esc(window?.start ?? fallback.start)}"${off}><span class="t3">to</span><input class="input num fs-time" id="${id}-e" type="time" required data-part="end" aria-label="${esc(`${labelOf(key)} until`)}" value="${esc(window?.end ?? fallback.end)}"${off}></span></span>`,
    };
  }
  return { own: false, html: "" };
}

/**
 * A night's hours on a day's band, noon to noon (the approved frame-settings
 * design, PIXD-138): the window lit, its ends as dots; off, the band is dim
 * and shows where the night would be. Drawn from the times; the times are the
 * control.
 *
 * @param {{start: string, end: string}|null} window null: off
 * @param {{start: string, end: string}} fallback the times shown while off
 * @returns {string} HTML
 */
export function bandHtml(window, fallback) {
  const at = (/** @type {string} */ hhmm) => {
    // HH:MM (a time input may add seconds); anything else draws no band (Codex P3 on #78).
    const match = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/.exec(String(hhmm ?? ""));
    if (!match) return null;
    return (((Number(match[1]) * 60 + Number(match[2]) - 720) % 1440) + 1440) % 1440 / 1440;
  };
  const times = window ?? fallback;
  const s = at(times.start);
  // A night that ends at noon ends at the band's end, not its start (Codex P3 on #78).
  const e0 = at(times.end);
  const e = e0 === 0 && s !== null && s > 0 ? 1 : e0;
  /** @type {Array<[number, number]>} */
  const parts = s === null || e === null ? [] : s <= e ? [[s, e]] : [[s, 1], [0, e]];
  const lit = parts.map(([a, b]) => `<i style="left:${(a * 100).toFixed(2)}%;width:${((b - a) * 100).toFixed(2)}%"></i>`).join("");
  const ends = s === null || e === null ? "" : `<b style="left:${(s * 100).toFixed(2)}%"></b><b style="left:${(e * 100).toFixed(2)}%"></b>`;
  const ticks = ["12:00", "18:00", "00:00", "06:00", "12:00"].map((t, i) => `<span style="left:${i * 25}%">${t}</span>`).join("");
  return `<span class="fs-band"${window ? "" : " data-off"} aria-hidden="true"><span class="fs-band-t">${lit}${ends}</span>${ticks}</span>`;
}

/**
 * @param {string} id @param {string} key @param {string} kind @param {string} label
 * @param {string|undefined} hint @param {{html: string, own: boolean}} body @param {boolean} ignored
 * @param {boolean} [off] the row does not apply as things stand: it is dimmed, its controls take no input, its hint says why
 */
function row(id, key, kind, label, hint, body, ignored, off = false) {
  const name = body.own
    ? `<label class="fs-label" id="${id}-l" for="${id}">${esc(label)}</label>`
    : `<span class="fs-label" id="${id}-l">${esc(label)}</span>`;
  const html = off ? body.html.replaceAll("<input ", "<input disabled ") : body.html;
  return `<div class="fs-row${ignored ? " ignored" : ""}${off ? " off" : ""}" data-key="${esc(key)}" data-kind="${esc(kind)}">
    <div class="fs-k">${name}${hint ? `<span class="fs-hint">${esc(hint)}</span>` : ""}</div>
    <div class="fs-c">${html}${ignored ? `<span class="fs-flag">${icon("alert")}The frame did not take this value</span>` : ""}<span class="fs-mark" role="status"></span></div>
  </div>`;
}

/** OpenPaper's rows outside Fine-tune that follow another row too: the caption's edge is the pixel letters' (PIXD-194). */
const FOLLOWING = ["caption_edge"];

/** What a row of Fine-tune, or one of FOLLOWING, says that follows the form's other values: whether it applies, and its hint. @param {string} key @param {Record<string, any>} values */
function fineRule(key, values) {
  if (key === "serpentine" || key === "prepare") return methodRules(values.dither, values.prepare)[key];
  if (key === "custom_inks") return { off: values.inks !== "custom", hint: values.inks === "custom" ? "Black and white are always included." : "Used with the inks set to Custom. Black and white are always included." };
  if (key === "caption_edge") return { off: values.caption_font === "classic", hint: values.caption_font === "classic" ? "Used with Tiny and Small." : (FIELDS.caption_edge.hint ?? "") };
  return null;
}

/**
 * The form of one frame: its status line (what happens to a change, how the
 * last one went), its name on this page and its settings by group. Each row
 * has a slot for how its own change went (`.fs-mark`). There is no Save: the
 * page sends a change when it is made.
 *
 * @param {any} frame a frame of GET /api/v2/frames
 * @param {string} uid prefix of the form's element ids
 * @param {string} [zone] the server's time zone, said beside the clock settings
 * @param {{looks?: Record<string, any>, fineOpen?: boolean|null}} [view] OpenPaper (PIXD-190): what each look sets
 *   (`types.openpaper.looks`), and whether Fine-tune is unfolded as the person left it
 * @returns {string} HTML
 */
export function formHtml(frame, uid, zone, view = {}) {
  /** @type {Record<string, string[]>} */
  const groups = { show: [], night: [], picture: [], screen: [], frame: [], other: [] };
  const paper = frame.type === "openpaper";
  /** OpenPaper's fine-tune rows by key: looks.js puts them under the looks, in its own order. @type {Record<string, string>} */
  const fine = {};
  groups.frame.push(
    row(`${uid}-name`, NAME_KEY, "text", "Name", "What pixdcon calls the frame.", {
      own: true,
      html: `<input class="input fs-name" id="${uid}-name" type="text" maxlength="60" autocomplete="off" placeholder="${esc(frame.name)}" value="${esc(frame.displayName ?? "")}">`,
    }, false),
    row(`${uid}-room`, ROOM_KEY, "text", "Room", "Where it hangs; the Display Admin groups the displays by it.", {
      own: true,
      html: `<input class="input fs-name" id="${uid}-room" type="text" maxlength="40" autocomplete="off" placeholder="No room" value="${esc(frame.room ?? "")}">`,
    }, false),
  );
  const known = Object.keys(FIELDS);
  const keys = Object.keys(frame.schema ?? {}).sort((a, b) => {
    const [ia, ib] = [known.indexOf(a), known.indexOf(b)];
    return (ia < 0 ? known.length : ia) - (ib < 0 ? known.length : ib);
  });
  for (const key of keys) {
    const spec = frame.schema[key];
    const field = fieldOf(key);
    const id = `${uid}-${esc(key)}`;
    const body = control(id, key, spec, frame.settings?.[key], field, frame);
    if (!body.html) continue;
    const clock = (spec.kind === "time" || spec.kind === "window") && zone ? ` Times in ${zone}.` : "";
    const hint = key === "fit" && frame.schema.fit.values?.includes("smart") ? "Smart fill protects faces and shows the whole photo when they don’t fit." : frame.type === "openpaper" && key === "orientation" ? "Auto follows the latest valid sensor reading. Sensor 0 also means flat or unclear and selects landscape. Keep Auto Rotation on in the frame settings." : field.valueHint ? field.valueHint(frame.settings?.[key], new Date()) : (field.hint ?? "");
    // OpenPaper's look, its two-tone colour and its mixing method are drawn by looks.js; the rest of Fine-tune are plain rows it places.
    if (paper && OWN_ROWS.includes(key)) continue;
    const rule = paper && (FINE_ROWS.includes(key) || FOLLOWING.includes(key)) ? fineRule(key, frame.settings ?? {}) : null;
    const html = row(id, key, isSwitch(spec) ? "bool" : spec.kind, labelOf(key), `${rule?.hint ?? hint}${clock}`.trim() || undefined, body, (frame.ignored ?? []).includes(key), rule?.off === true);
    if (paper && FINE_ROWS.includes(key)) fine[key] = html;
    else groups[field.group].push(html);
  }
  if (paper) {
    groups.picture.unshift(pictureHtml(uid, frame, { rows: fine, looks: view.looks, fineOpen: view.fineOpen }));
  }
  // After OpenPaper's picture: how its renders stand, for all frames. The slots are frames.js's; an element with
  // `data-keep` is carried over when the form is built anew, so what it shows and holds stays. "Last renders" is an
  // element of its own beside the queue's slot, written here once: the queue is written anew with every answer while a
  // render runs, and what the keyboard stands on (the summary) must not go with it. It is out of sight until there is one.
  const renders = paper
    ? `<section class="fs-g rg" data-group="rendering" data-keep="rendering" aria-labelledby="${uid}-rq-h"><div class="rg-h"><h5 id="${uid}-rq-h" tabindex="-1">Rendering</h5><span class="rg-sum"></span></div><div class="rq"></div><details class="rq-recent" hidden><summary id="${uid}-rq-recent"><span>Last renders</span><span class="t3 num rq-recent-n"></span>${icon("down")}</summary><ul></ul></details></section>
       <section class="fs-g rg" data-group="cache" data-keep="cache" aria-labelledby="${uid}-rc-h"><div class="rg-h"><h5 id="${uid}-rc-h">Render cache</h5><span class="rg-sum"></span></div><div class="rc-slot"></div><p class="vh rg-live" aria-live="polite"></p></section>`
    : "";
  const sections = (paper ? PAPER_GROUPS : GROUPS).filter(([group]) => groups[group].length)
    .map(([group, title]) => `<fieldset class="fs-g" data-group="${group}"><legend>${title}</legend>${groups[group].join("")}</fieldset>${group === "picture" ? renders : ""}`)
    .join("");
  return `<form class="fs" data-name="${esc(frame.name)}" novalidate>
    <div class="fs-h"><h4>Settings</h4><p class="fs-status" role="status" aria-live="polite"></p></div>
    ${sections}
  </form>`;
}

/** @param {HTMLElement} row @returns {unknown} the value of one row; undefined when nothing is chosen */
function readRow(row) {
  const kind = row.dataset.kind;
  const q = (/** @type {string} */ selector) => /** @type {HTMLInputElement|null} */ (row.querySelector(selector));
  if (kind === "text") return q("input")?.value.trim() ?? "";
  if (kind === "bool") return Boolean(q("input[type=checkbox]")?.checked);
  if (kind === "set")
    return [...row.querySelectorAll("input[type=checkbox]:checked")].map((input) => JSON.parse(/** @type {HTMLInputElement} */ (input).value));
  if (kind === "enum") {
    const select = row.querySelector("select");
    // A row that holds another row's choices (the looks, with the two-tone colour on its card) names its own radios.
    const own = row.dataset.radio ? `input[type=radio][name="${row.dataset.radio}"]:checked` : "input[type=radio]:checked";
    const raw = select instanceof HTMLSelectElement ? select.value : q(own)?.value;
    return raw === undefined ? undefined : JSON.parse(raw);
  }
  if (kind === "int") {
    const picked = q("input[type=radio]:checked");
    if (picked && picked.value !== "custom") return JSON.parse(picked.value);
    const text = q("input[type=number]")?.value ?? "";
    return text === "" ? null : Math.round(Number(text));
  }
  if (kind === "range") return Number(q("input[type=range]")?.value);
  if (kind === "time") return q("input[type=time]")?.value ?? "";
  if (kind === "window")
    return q('[data-part="on"]')?.checked ? { start: q('[data-part="start"]')?.value ?? "", end: q('[data-part="end"]')?.value ?? "" } : null;
  return undefined;
}

/**
 * @param {HTMLElement} form
 * @returns {Record<string, unknown>} the form's values by setting key, the name under NAME_KEY
 */
export function readForm(form) {
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const element of form.querySelectorAll(".fs-row[data-key]")) {
    const row = /** @type {HTMLElement} */ (element);
    const value = readRow(row);
    if (value !== undefined) values[/** @type {string} */ (row.dataset.key)] = value;
  }
  return values;
}

/**
 * After an input in a row: the slider's value, the custom number of an int
 * with presets, the times of a window that is off.
 *
 * @param {HTMLElement} row
 */
export function syncRow(row) {
  const kind = row.dataset.kind;
  const key = row.dataset.key ?? "";
  // A hint that explains the chosen value follows the choice (PIXD-142).
  const valueHint = fieldOf(key).valueHint;
  const hintEl = row.querySelector(".fs-hint");
  if (valueHint && hintEl) hintEl.textContent = valueHint(readRow(row), new Date());
  // "Chosen years" needs a year (the server refuses it without): picking it
  // with none ticks the newest, so both go out in the same save.
  if (key === "range" && readRow(row) === "years") {
    const years = row.closest("form")?.querySelector('.fs-row[data-key="range_years"]');
    if (years && !years.querySelector("input[type=checkbox]:checked")) {
      // The newest by value, not by place (the frame's order of years is not promised).
      const boxes = /** @type {HTMLInputElement[]} */ ([...years.querySelectorAll("input[type=checkbox]")]);
      const year = (/** @type {HTMLInputElement} */ box) => Number(JSON.parse(box.value)) || 0;
      const newest = boxes.reduce((/** @type {HTMLInputElement|undefined} */ best, box) => (!best || year(box) > year(best) ? box : best), undefined);
      if (newest) newest.checked = true;
    }
  }
  if (kind === "range") {
    const input = row.querySelector("input[type=range]");
    const output = row.querySelector("output");
    if (input instanceof HTMLInputElement && output) output.textContent = valueText(key, Number(input.value));
  } else if (kind === "int") {
    const picked = row.querySelector("input[type=radio]:checked");
    const wrap = row.querySelector(".fs-num");
    const number = wrap?.querySelector("input");
    if (picked instanceof HTMLInputElement && wrap instanceof HTMLElement && number instanceof HTMLInputElement) {
      const custom = picked.value === "custom";
      wrap.hidden = !custom;
      if (!custom) {
        const preset = JSON.parse(picked.value);
        if (typeof preset === "number") number.value = String(preset);
      }
    }
  } else if (kind === "bool") {
    const on = row.querySelector("input[type=checkbox]");
    const text = row.querySelector(".sw-l");
    if (on instanceof HTMLInputElement && text) text.textContent = on.checked ? "On" : "Off";
  } else if (kind === "window") {
    const on = row.querySelector('[data-part="on"]');
    if (!(on instanceof HTMLInputElement)) return;
    for (const time of row.querySelectorAll("input[type=time]")) /** @type {HTMLInputElement} */ (time).disabled = !on.checked;
    const text = row.querySelector(".sw-l");
    if (text) text.textContent = on.checked ? "On" : "Off";
    // The band follows the times as they are typed.
    const band = row.querySelector(".fs-band");
    const start = /** @type {HTMLInputElement|null} */ (row.querySelector('[data-part="start"]'))?.value ?? "";
    const end = /** @type {HTMLInputElement|null} */ (row.querySelector('[data-part="end"]'))?.value ?? "";
    if (band) band.outerHTML = bandHtml(on.checked ? { start, end } : null, { start, end });
  }
}

/**
 * Mark the rows that differ from the baseline.
 *
 * @param {HTMLElement} form @param {string[]} changed keys
 */
export function markChanged(form, changed) {
  for (const element of form.querySelectorAll(".fs-row[data-key]"))
    element.classList.toggle("changed", changed.includes(element.getAttribute("data-key") ?? ""));
}

/**
 * After an input in an OpenPaper frame's picture rows (PIXD-190), what
 * follows from it in the form, before the change is sent:
 *  - a two-tone colour picked on the Two-tone card picks that look;
 *  - a mixing method brings its colour preparation (pixdcon selects it with
 *    the method: here the form shows it at once, and both go together);
 *  - the rows that follow the method say whether they apply (the serpentine
 *    scan, the preparation, the custom inks), and so does the caption's edge
 *    (Tiny and Small have one, Classic its own ring);
 *  - Fine-tune's line says how it stands against the look.
 *
 * @param {HTMLElement} form the frame's settings form
 * @param {Record<string, any>|undefined} looks what each look sets (`types.openpaper.looks`)
 * @param {string} [key] the row that was edited; without it only the rows' states are set
 */
export function syncPicture(form, looks, key = "") {
  const rowOf = (/** @type {string} */ name) => /** @type {HTMLElement|null} */ (form.querySelector(`.fs-row[data-key="${name}"]`));
  /** @param {string} name @param {unknown} value check the radio of a row that stands for `value` */
  const choose = (name, value) => {
    for (const input of rowOf(name)?.querySelectorAll("input[type=radio]") ?? [])
      if (input instanceof HTMLInputElement && (!rowOf(name)?.dataset.radio || input.name === rowOf(name)?.dataset.radio)) input.checked = input.value === JSON.stringify(value);
  };
  if (key === "accent") choose("look", "twotone");
  let values = /** @type {Record<string, any>} */ (readForm(form));
  if (key === "dither") {
    choose("prepare", preparationOf(values.dither, looks?.[String(values.look)]));
    values = /** @type {Record<string, any>} */ (readForm(form));
  }
  for (const name of [...FINE_ROWS, ...FOLLOWING]) {
    const rule = fineRule(name, values);
    const row = rowOf(name);
    if (!rule || !row) continue;
    row.classList.toggle("off", rule.off);
    for (const input of row.querySelectorAll("input")) input.disabled = rule.off;
    const hint = row.querySelector(".fs-hint");
    if (hint && hint.textContent !== rule.hint) hint.textContent = rule.hint;
  }
  // A look just chosen resets Fine-tune at pixdcon: its line follows with the form built from the answer.
  if (key === "look" || key === "accent") return;
  const summary = tunedText(values, looks?.[String(values.look)]);
  const line = form.querySelector(".ft-sum");
  if (line) {
    line.classList.toggle("chg", summary.changed > 0);
    if (line.textContent !== summary.text) line.textContent = summary.text;
  }
  const reset = form.querySelector('[data-act="ft-reset"]');
  if (reset instanceof HTMLButtonElement) reset.disabled = summary.changed === 0;
}
