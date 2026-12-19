import { LOOKS, METHODS, COLOURS, preset } from "./looks.js";
/**
 * Photo frame client types: their capabilities, commands and settings schema
 * (PIXD-136; contract: PAIMOS knowledge `guideline photo-frame-client-api`).
 *
 * A frame fetches from pixdcon instead of being pushed to. Three types:
 *  - inkplate  Inkplate 6 e-paper frame (OPS-827). Sleeps, syncs once a day,
 *              gets a playlist of rendered pictures. Its settings use the
 *              firmware's names; order, fit, orientation, date and gamma are
 *              read only by the server's renderer, overlay_style by both.
 *  - openpaper OpenPaper L offline firmware, Basic-authenticated current.bmp;
 *              the server owns photo selection and all render settings.
 *  - ipad      iPad slideshow (OPS-828, frame-remote.py). Syncs its own album
 *              and owns its settings: it reports them and the values each takes
 *              (`capabilities.settings`, which replace the defaults below, so the
 *              page offers exactly what the frame takes); the page changes them
 *              with a `set` command.
 *
 * A setting is one of:
 *   enum    {kind: "enum", values: [...]}             one of the values (numbers or strings)
 *   range   {kind: "range", from, to, step?, presets?} a number in [from, to]
 *   int     {kind: "int", min, max, presets?}         an integer in [min, max], or one of the
 *                                                     presets that is a name ("morning")
 *   time    {kind: "time"}                            "HH:MM", 24 h
 *   window  {kind: "window", nullable: true, presets?, step_minutes?}
 *                                                     {start: "HH:MM", end: "HH:MM"} or null
 *   set     {kind: "set", values: [...]}              a list of some of the values (iPad range_years)
 *
 * A frame that owns its settings reports its choices in these shapes (iPad
 * settings v2): an array is an enum, {from, to} a range, and an object with
 * `kind` the spec itself.
 *
 * Owner: frames worker.
 */

/**
 * @typedef {{kind: "enum", values: Array<string|number|boolean>, default: string|number|boolean}
 *   | {kind: "range", from: number, to: number, step?: number, presets?: number[], default: number}
 *   | {kind: "int", min: number, max: number, presets?: Array<number|string>, default: number|string}
 *   | {kind: "time", default: string}
 *   | {kind: "window", nullable: true, presets?: Array<{start: string, end: string}>, step_minutes?: number, default: {start: string, end: string}|null}
 *   | {kind: "set", values: Array<string|number>, default: Array<string|number>}} SettingSpec
 */

/**
 * @typedef {object} ClientType
 * @property {string} label
 * @property {string[]} capabilities  "images" (gets a playlist), "commands" (long poll), "battery"
 * @property {string[]} commands      command names the type takes by default: queued for a frame with the "commands"
 *                                    capability; for one without it, what pixdcon carries out itself (pause, resume)
 * @property {Record<string, SettingSpec>} settings
 * @property {string[]} renderKeys    settings the server's renderer reads (part of an image id)
 * @property {"server"|"frame"} settingsBy who owns the settings: the server (handed out with sync) or the frame (reported in state, changed by a `set` command)
 */

/** A new OpenPaper frame is Natural as Natural sets it: the defaults of the two settings a look's method is made of
 * are that preset's (looks.js), never a second list here. */
const NATURAL = preset("natural");
/** What an e-paper frame's slideshow takes from the page (PIXD-193). pixdcon runs that slideshow, so it carries
 * these out itself: nothing is queued, and the type has no "commands" capability. */
const SLIDESHOW = Object.freeze(["pause", "resume"]);

/** @type {Readonly<Record<"inkplate"|"ipad"|"openpaper", ClientType>>} */
export const CLIENT_TYPES = Object.freeze({
  inkplate: {
    label: "Inkplate 6 (e-paper)",
    capabilities: ["images", "battery"],
    commands: [...SLIDESHOW],
    settings: {
      interval_min: {
        kind: "int",
        min: 5,
        max: 1440,
        presets: [10, 30, 60, 180, 1440],
        default: 60,
      },
      night: {
        kind: "window",
        nullable: true,
        default: { start: "23:00", end: "07:00" },
      },
      sync_at: { kind: "time", default: "03:30" },
      battery_mah: { kind: "int", min: 100, max: 20000, default: 1200 },
      order: { kind: "enum", values: ["date", "random"], default: "date" },
      fit: { kind: "enum", values: ["fill", "fit", "smart"], default: "fill" },
      orientation: { kind: "enum", values: [0, 90, 180, 270], default: 0 },
      date: {
        kind: "enum",
        values: ["off", "year", "month", "day"],
        default: "month",
      },
      gamma: { kind: "range", from: 0.4, to: 1, step: 0.05, default: 0.65 },
      // How the date and number (server) and the firmware's battery and
      // status marks sit on the photo (eink.js module comment). Markus's
      // choice of INK's test styles; "subtle" was dropped (load maps it to
      // the default).
      overlay_style: { kind: "enum", values: ["soft", "outline", "raster", "tint", "plate"], default: "soft" },
      // The photo's number in the album (by date, oldest 1), small, bottom
      // right: "x" draws "#15", "x/y" draws "15/196".
      number: { kind: "enum", values: ["off", "x", "x/y"], default: "off" },
      // The firmware's menu shows small previews of the previous and next
      // photo, decoded from the cached pictures (about 1.5 s each, once);
      // off opens the menu faster (INK, Markus 2026-12-03). The firmware
      // only: not a render key, so a change loads nothing.
      menu_previews: { kind: "enum", values: [false, true], default: true },
      // The firmware's permanent marks, top right (INK ui.cpp; Markus
      // 2026-12-03: switch each on or off). mark_battery: the battery cell,
      // with the time left at 30 % or less, while it does not charge (also on
      // USB once full: "plugged in" cannot be measured, charging is read from
      // the voltage). mark_charging: the cell with "lädt …" while it charges.
      // At 15 % or less the cell shows anyway, as a warning; error marks
      // always show. The firmware only: not render keys.
      mark_battery: { kind: "enum", values: [false, true], default: true },
      mark_charging: { kind: "enum", values: [false, true], default: true },
    },
    renderKeys: ["fit", "orientation", "date", "gamma", "overlay_style", "number"],
    settingsBy: "server",
  },
  openpaper: {
    label: "OpenPaper L (13.3\" colour e-paper)",
    capabilities: ["images", "battery"],
    commands: [...SLIDESHOW],
    settingsBy: "server",
    settings: {
      interval_min: { kind: "int", min: 5, max: 1440, presets: [30, 60, 180, 720, 1440], default: 180 },
      night: { kind: "window", nullable: true, default: { start: "23:00", end: "07:00" } },
      order: { kind: "enum", values: ["date", "random"], default: "date" },
      fit: { kind: "enum", values: ["fill", "fit", "smart"], default: "smart" },
      orientation: { kind: "enum", values: ["auto", 0, 180, 90, 270], default: "auto" },
      match_orientation: { kind: "enum", values: [false, true], default: false },
      date: { kind: "enum", values: ["off", "year", "month", "day"], default: "month" },
      number: { kind: "enum", values: ["off", "x", "x/y"], default: "off" },
      look: { kind: "enum", values: LOOKS, default: "natural" },
      inks: { kind: "enum", values: ["calibrated","original","custom","bw","accent","warm"], default: "calibrated" },
      custom_inks: { kind: "set", values: COLOURS, default: COLOURS },
      accent: { kind: "enum", values: COLOURS, default: "red" },
      prepare: { kind: "enum", values: ["mixtures","calibrated"], default: NATURAL.prepare },
      optimize: { kind: "enum", values: [false, true], default: false },
      brightness: { kind: "range", from: 0.5, to: 1.5, step: 0.05, default: 1 },
      saturation: { kind: "range", from: 0, to: 2, step: 0.05, default: 1 },
      contrast: { kind: "range", from: 0.5, to: 1.5, step: 0.05, default: 1 },
      dither: { kind: "enum", values: METHODS, default: NATURAL.dither },
      serpentine: { kind: "enum", values: [false, true], default: true },
      caption_inset: { kind: "int", min: 0, max: 240, default: 36 },
      // How the date and the number are drawn (PIXD-194, Markus 2026-12-19): classic is the Cormorant caption with
      // its white ring, as until then; tiny (3×5) and small (5×7) are white pixel letters (pixel-font.js), with the
      // black edge of caption_edge, which only they have. The date and number settings still switch each off.
      caption_font: { kind: "enum", values: ["classic", "tiny", "small"], default: "tiny" },
      caption_edge: { kind: "enum", values: ["none", "shadow", "ring"], default: "ring" },
    },
    renderKeys: ["fit", "orientation", "date", "number", "look", "inks", "custom_inks", "accent", "prepare", "optimize", "brightness", "saturation", "contrast", "dither", "serpentine", "caption_inset", "caption_font", "caption_edge"],
  },
  ipad: {
    label: "iPad frame",
    capabilities: ["commands"],
    // `set` is sent only to a frame that lists it in capabilities.commands (clients.js).
    commands: ["next", "prev", "pause", "resume"],
    settings: {
      interval: {
        kind: "enum",
        values: [5, 10, 20, 30, 60, 120, 300, 900],
        default: 60,
      },
      order: { kind: "enum", values: ["date", "random"], default: "date" },
      fit: { kind: "enum", values: ["fit", "fill"], default: "fill" },
      date: {
        kind: "enum",
        values: ["off", "year", "month", "day"],
        default: "off",
      },
      night: {
        kind: "enum",
        values: ["off", "20-6", "21-7", "22-7", "23-7"],
        default: "off",
      },
      night_brightness: {
        kind: "enum",
        values: [0.05, 0.1, 0.2, 0.3],
        default: 0.1,
      },
      orientation: { kind: "enum", values: [0, 90, 180, 270], default: 90 },
      brightness: { kind: "range", from: 0, to: 1, default: 1 },
    },
    renderKeys: [],
    settingsBy: "frame",
  },
});

/** @typedef {keyof typeof CLIENT_TYPES} ClientTypeName */

/** @param {unknown} type @returns {type is ClientTypeName} */
export function isClientType(type) {
  return typeof type === "string" && Object.hasOwn(CLIENT_TYPES, type);
}

const SETTING_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The schema a client's settings follow: its type's, narrowed and extended by
 * what the client reported in `capabilities.settings` (enum: an array of
 * values; range: {from, to}). Keys the client reported win; for a type whose
 * frame reports its choices (ipad), keys it did not report are left out.
 *
 * @param {ClientTypeName} type
 * @param {unknown} [reported] `capabilities.settings` of the client's last state
 * @returns {Record<string, SettingSpec>}
 */
export function schemaFor(type, reported) {
  const base = CLIENT_TYPES[type].settings;
  if (!reported || typeof reported !== "object" || Array.isArray(reported))
    return structuredClone(base);
  /** @type {Record<string, SettingSpec>} */
  const schema = {};
  for (const [key, choice] of Object.entries(reported)) {
    if (!SETTING_KEY.test(key)) continue;
    const known = base[key];
    if (Array.isArray(choice)) {
      const values = choice
        .filter(
          (value) =>
            (typeof value === "number" && Number.isFinite(value)) ||
            (typeof value === "string" && value.length <= 40) ||
            // a yes/no setting the frame offers as [false, true] (iPad night_weekend)
            typeof value === "boolean",
        )
        .slice(0, 64);
      if (values.length === 0) continue;
      const fallback =
        known && "default" in known && values.includes(/** @type {any} */ (known.default))
          ? /** @type {string|number|boolean} */ (known.default)
          : values[0];
      schema[key] = { kind: "enum", values, default: fallback };
    } else if (choice && typeof choice === "object" && typeof (/** @type {any} */ (choice).kind) === "string") {
      const spec = reportedSpec(/** @type {any} */ (choice), known);
      if (spec) schema[key] = spec;
    } else if (
      choice &&
      typeof choice === "object" &&
      typeof (/** @type {any} */ (choice).from) === "number" &&
      typeof (/** @type {any} */ (choice).to) === "number" &&
      /** @type {any} */ (choice).from < /** @type {any} */ (choice).to
    ) {
      const { from, to } = /** @type {{from: number, to: number}} */ (choice);
      const fallback =
        known?.kind === "range" && known.default >= from && known.default <= to
          ? known.default
          : to;
      schema[key] = { kind: "range", from, to, default: fallback };
    }
  }
  if (type !== "ipad")
    for (const [key, spec] of Object.entries(base))
      if (!schema[key]) schema[key] = structuredClone(spec);
  return schema;
}

/**
 * A spec a frame reported in the schema's own language (an object with
 * `kind`), checked and trimmed; null when it is not one pixdcon can offer.
 *
 * @param {any} choice @param {SettingSpec|undefined} known the type's own spec for the key
 * @returns {SettingSpec|null}
 */
function reportedSpec(choice, known) {
  const num = (/** @type {unknown} */ v) => typeof v === "number" && Number.isFinite(v);
  const name = (/** @type {unknown} */ v) => typeof v === "string" && v.length > 0 && v.length <= 40;
  const plain = (/** @type {unknown} */ v) => num(v) || name(v) || typeof v === "boolean";
  switch (choice.kind) {
    case "enum": {
      const values = Array.isArray(choice.values) ? choice.values.filter(plain).slice(0, 64) : [];
      if (values.length === 0) return null;
      const fallback = known && "default" in known && values.includes(/** @type {any} */ (known.default)) ? known.default : values[0];
      return { kind: "enum", values, default: /** @type {string|number|boolean} */ (fallback) };
    }
    case "int": {
      if (!Number.isInteger(choice.min) || !Number.isInteger(choice.max) || choice.min >= choice.max) return null;
      const presets = Array.isArray(choice.presets)
        ? choice.presets.filter((/** @type {unknown} */ v) => (Number.isInteger(v) && /** @type {number} */ (v) >= choice.min && /** @type {number} */ (v) <= choice.max) || name(v)).slice(0, 16)
        : [];
      const fits = (/** @type {unknown} */ v) => (Number.isInteger(v) && /** @type {number} */ (v) >= choice.min && /** @type {number} */ (v) <= choice.max) || presets.includes(/** @type {any} */ (v));
      const fallback = known && "default" in known && fits(known.default) ? known.default : (presets[0] ?? choice.min);
      return { kind: "int", min: choice.min, max: choice.max, ...(presets.length ? { presets } : {}), default: /** @type {number|string} */ (fallback) };
    }
    case "range": {
      if (!num(choice.from) || !num(choice.to) || choice.from >= choice.to) return null;
      const step = num(choice.step) && choice.step > 0 ? choice.step : undefined;
      const presets = Array.isArray(choice.presets) ? choice.presets.filter((/** @type {unknown} */ v) => num(v) && /** @type {number} */ (v) >= choice.from && /** @type {number} */ (v) <= choice.to).slice(0, 16) : [];
      // The type's own default when it fits (also from an enum the frame offered before, iPad night_brightness).
      const own = /** @type {any} */ (known)?.default;
      const fallback = num(own) && own >= choice.from && own <= choice.to ? own : choice.to;
      return { kind: "range", from: choice.from, to: choice.to, ...(step ? { step } : {}), ...(presets.length ? { presets } : {}), default: fallback };
    }
    case "window": {
      const presets = Array.isArray(choice.presets)
        ? choice.presets.filter((/** @type {any} */ w) => checkValue({ kind: "window", nullable: true, default: null }, w).ok && w !== null).slice(0, 16)
        : [];
      const step = Number.isInteger(choice.step_minutes) && choice.step_minutes > 0 && choice.step_minutes <= 60 ? choice.step_minutes : undefined;
      const fallback = known?.kind === "window" ? known.default : null;
      return { kind: "window", nullable: true, ...(presets.length ? { presets: presets.map((/** @type {any} */ w) => ({ start: w.start, end: w.end })) } : {}), ...(step ? { step_minutes: step } : {}), default: fallback };
    }
    case "set": {
      const values = Array.isArray(choice.values) ? choice.values.filter((/** @type {unknown} */ v) => num(v) || name(v)).slice(0, 64) : [];
      if (values.length === 0) return null;
      return { kind: "set", values, default: [] };
    }
    default:
      return null;
  }
}

/** @param {Record<string, SettingSpec>} schema @returns {Record<string, unknown>} */
export function defaultsOf(schema) {
  return Object.fromEntries(
    Object.entries(schema).map(([key, spec]) => [key, structuredClone(spec.default)]),
  );
}

/**
 * Check one value against its spec.
 *
 * @param {SettingSpec|undefined} spec
 * @param {unknown} value
 * @returns {{ok: true, value: unknown} | {ok: false, reason: string}}
 */
export function checkValue(spec, value) {
  if (!spec) return { ok: false, reason: "unknown setting" };
  switch (spec.kind) {
    case "enum":
      return spec.values.some((choice) => choice === value)
        ? { ok: true, value }
        : { ok: false, reason: `one of ${spec.values.join(", ")}` };
    case "range":
      return typeof value === "number" &&
        Number.isFinite(value) &&
        value >= spec.from &&
        value <= spec.to
        ? { ok: true, value: Math.round(value * 1000) / 1000 }
        : { ok: false, reason: `a number from ${spec.from} to ${spec.to}` };
    case "int": {
      const named = (spec.presets ?? []).filter((preset) => typeof preset === "string");
      if (typeof value === "string" && named.includes(value)) return { ok: true, value };
      return Number.isInteger(value) &&
        /** @type {number} */ (value) >= spec.min &&
        /** @type {number} */ (value) <= spec.max
        ? { ok: true, value }
        : { ok: false, reason: `a whole number from ${spec.min} to ${spec.max}${named.length ? ` or ${named.join(", ")}` : ""}` };
    }
    case "set": {
      if (!Array.isArray(value)) return { ok: false, reason: "a list" };
      const picked = [...new Set(value)];
      return picked.every((v) => spec.values.some((choice) => choice === v))
        ? { ok: true, value: picked.every((v) => typeof v === "string") ? picked.sort() : picked }
        : { ok: false, reason: `a list of ${spec.values.join(", ")}` };
    }
    case "time":
      return typeof value === "string" && HHMM.test(value)
        ? { ok: true, value }
        : { ok: false, reason: "a time HH:MM" };
    case "window": {
      if (value === null) return { ok: true, value: null };
      const window = /** @type {any} */ (value);
      return window &&
        typeof window === "object" &&
        typeof window.start === "string" &&
        typeof window.end === "string" &&
        HHMM.test(window.start) &&
        HHMM.test(window.end) &&
        window.start !== window.end
        ? { ok: true, value: { start: window.start, end: window.end } }
        : { ok: false, reason: 'null or {"start": "HH:MM", "end": "HH:MM"}' };
    }
  }
}

/**
 * Bring stored settings in line with a schema: keep valid values, fill the
 * rest with defaults, drop keys the schema does not know.
 *
 * @param {Record<string, SettingSpec>} schema
 * @param {Record<string, unknown>} settings
 * @returns {Record<string, unknown>}
 */
export function conform(schema, settings) {
  /** @type {Record<string, unknown>} */
  const result = {};
  for (const [key, spec] of Object.entries(schema)) {
    const checked = checkValue(spec, settings[key]);
    result[key] = checked.ok ? checked.value : structuredClone(spec.default);
  }
  return result;
}
