/**
 * The picture of an OpenPaper frame, as its settings show it (PIXD-190): nine
 * finished looks, each with a sample of the photo on the frame, and under
 * them Fine-tune, what the look set, open to change. Its first row is the
 * mixing method: a list, not a dropdown, the methods tuned to this panel's
 * inks first, each with a sentence on what it is good at and two small
 * pictures (the panel from a distance, and its ink dots).
 *
 * Pure: values in, HTML and words out; no DOM, no calls, no listeners. The
 * form (settings.js) asks for this group's HTML and gives it the plain rows
 * (a switch, a slider) it builds for every frame. Each control here is a row
 * like those (`.fs-row[data-key][data-kind]`), so the form is read back, saved
 * on change and marked like every other. frames.js asks pixdcon which renders
 * the samples are and puts their pictures in (`data-sample` names the slot).
 *
 * The looks and methods are pixdcon's (src/frames/looks.js): the names, the
 * sentences and the groups are this page's. What a look sets comes with the
 * frames' answer (`types.openpaper.looks`); nothing of that table is copied
 * here. A look or method pixdcon adds later shows under its own word.
 *
 * Owner: UI worker.
 */

import { icon } from "../js/dom.js";
import { esc } from "../js/format.js";

/** The looks, in the order pixdcon lists them: what each is called and what it does, in a few words. */
export const LOOKS = /** @type {ReadonlyArray<{id: string, name: string, desc: string}>} */ ([
  { id: "natural", name: "Natural", desc: "Calibrated colours, Feedback" },
  { id: "vivid", name: "Vivid", desc: "More colour and contrast" },
  { id: "bw", name: "Black and white", desc: "Two inks, mixed to greys" },
  { id: "poster", name: "No dither", desc: "Flat areas of the six inks" },
  { id: "ink", name: "Ink drawing", desc: "Black and white, no greys" },
  { id: "twotone", name: "Two-tone", desc: "Black, white and one colour" },
  { id: "twotone-warm", name: "Two-tone warm", desc: "Red and yellow, like sepia" },
  { id: "newspaper", name: "Newspaper", desc: "A regular dot pattern" },
  { id: "grain", name: "Grain", desc: "Fine, even noise" },
]);

/**
 * The mixing methods as the list shows them: the three tuned to this panel
 * first. `short` is the word on a chip and in the comparison's quarters.
 */
export const METHODS = /** @type {ReadonlyArray<{id: string, name: string, short: string, group: "new"|"classic"|"plain", desc: string}>} */ ([
  { id: "feedback", name: "Feedback", short: "Feedback", group: "new", desc: "Believable faces, neutral whites, green trees. First in the research." },
  { id: "balance", name: "Balance", short: "Balance", group: "new", desc: "Smoothest skin up close. A little less exact from across the room." },
  { id: "print", name: "Print", short: "Print", group: "new", desc: "More contrast and colour, like a print. Livelier, less exact." },
  { id: "jarvis-judice-ninke", name: "Jarvis–Judice–Ninke", short: "JJN", group: "classic", desc: "Soft, even grain. The fallback when a render fails." },
  { id: "floyd-steinberg", name: "Floyd–Steinberg", short: "Floyd–Steinberg", group: "classic", desc: "Finer, tighter grain." },
  { id: "atkinson", name: "Atkinson", short: "Atkinson", group: "classic", desc: "Crisp, with more contrast. Bright and dark areas lose detail." },
  { id: "sierra-2", name: "Sierra 2", short: "Sierra 2", group: "classic", desc: "Close to Jarvis–Judice–Ninke, with a little more texture in skies." },
  { id: "bayer", name: "Bayer", short: "Bayer", group: "plain", desc: "A regular pattern, as in newspaper print." },
  { id: "blue-noise", name: "Blue noise", short: "Blue noise", group: "plain", desc: "Fine grain without a direction." },
  { id: "none", name: "None", short: "No mixing", group: "plain", desc: "Every dot takes its nearest ink." },
]);

const GROUPS = { new: "New: tuned to how this panel's inks really mix", classic: "Classic error diffusion", plain: "Without diffusion" };

/** The four colour inks as the panel shows them (src/frames/spectra.js CALIBRATION), for the two-tone colour's dots. */
export const INKS = /** @type {ReadonlyArray<[string, string, string]>} */ ([
  ["red", "Red", "#62201e"],
  ["blue", "Blue", "#233f8e"],
  ["green", "Green", "#35563a"],
  ["yellow", "Yellow", "#c1bb1e"],
]);

/** A word of pixdcon's this page has no name for, readable: "blue_noise" → "Blue noise". @param {unknown} id */
function plain(id) {
  const words = String(id ?? "").replaceAll(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

/** @param {unknown} id @returns {{id: string, name: string, desc: string}} a look, known here or not */
export function lookOf(id) {
  return LOOKS.find((look) => look.id === id) ?? { id: String(id), name: plain(id), desc: "" };
}

/** @param {unknown} id @returns {{id: string, name: string, short: string, group: "new"|"classic"|"plain", desc: string}} a method, known here or not */
export function methodOf(id) {
  return METHODS.find((method) => method.id === id) ?? { id: String(id), name: plain(id), short: plain(id), group: "plain", desc: "" };
}

/** @param {unknown} dither @returns {boolean} one of the methods that work from the panel's measured ink mixtures */
export const isNew = (dither) => methodOf(dither).group === "new";
/** @param {unknown} dither @returns {boolean} one of the four that scan row by row */
export const isClassic = (dither) => methodOf(dither).group === "classic";

/**
 * The colour preparation a method brings (pixdcon selects it with the method, src/frames/looks.js picturePatch):
 * the ink mixtures for the three new methods, the calibrated inks for every other. The look's own method brings
 * what the look sets.
 *
 * @param {unknown} dither the method @param {Record<string, any>|undefined} sets what the look sets
 * @returns {string}
 */
export function preparationOf(dither, sets) {
  if (isNew(dither)) return "mixtures";
  return dither === sets?.dither ? (sets?.prepare ?? "calibrated") : "calibrated";
}

/** What Fine-tune holds, and how each setting is called when it differs from the look. */
const TUNE = /** @type {Record<string, string>} */ ({
  dither: "Mixing method",
  serpentine: "Serpentine scan",
  prepare: "Colour preparation",
  inks: "Inks",
  custom_inks: "Custom inks",
  brightness: "Brightness",
  contrast: "Contrast",
  saturation: "Colour saturation",
  optimize: "Automatic tone",
});

/**
 * Which fine-tune settings differ from what the look set. A method brings
 * its colour preparation with it (preparationOf), so the preparation is a
 * change only where it is not the one the chosen method brings: Natural
 * with Jarvis–Judice–Ninke on the calibrated inks is one change, the method.
 * The custom inks count only while they are in use; the two-tone colour is
 * kept across looks and is never a change.
 *
 * @param {Record<string, any>} settings the frame's, or the form's
 * @param {Record<string, any>|undefined} sets what the look sets (`types.openpaper.looks[look]`)
 * @returns {string[]} setting keys, in Fine-tune's order; empty when the answer has no presets
 */
export function tuned(settings, sets) {
  if (!sets || !settings) return [];
  const expected = { ...sets, prepare: preparationOf(settings.dither, sets) };
  const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) =>
    Array.isArray(a) && Array.isArray(b) ? JSON.stringify([...a].sort()) === JSON.stringify([...b].sort()) : a === b;
  return Object.keys(TUNE).filter(
    (key) => Object.hasOwn(settings, key) && Object.hasOwn(expected, key) && (key !== "custom_inks" || settings.inks === "custom") && !same(settings[key], expected[key]),
  );
}

/**
 * What stands beside "Fine-tune": "As Natural sets it", "Mixing method
 * changed from Natural", "3 changes to Natural".
 *
 * @param {Record<string, any>} settings @param {Record<string, any>|undefined} sets
 * @returns {{text: string, changed: number}}
 */
export function tunedText(settings, sets) {
  const name = lookOf(settings?.look).name;
  const changed = tuned(settings, sets);
  if (!sets) return { text: "", changed: 0 };
  if (changed.length === 0) return { text: `As ${name} sets it`, changed: 0 };
  return { text: changed.length === 1 ? `${TUNE[changed[0]]} changed from ${name}` : `${changed.length} changes to ${name}`, changed: changed.length };
}

/**
 * A render's name on a chip and in a line: the look, and the method where
 * it is not the look's own ("Natural · Feedback"). A comparison and a test
 * card are named as what they are.
 *
 * @param {unknown} look @param {unknown} mixing
 * @param {Record<string, any>|undefined} [looks] what each look sets; without it the method is always said
 * @param {unknown} [kind] "photo", "comparison" or "card"
 * @returns {string}
 */
export function renderName(look, mixing, looks, kind = "photo") {
  if (kind === "comparison") return "Comparison";
  if (kind === "card") return "Test card";
  const name = lookOf(look).name;
  if (mixing === undefined || mixing === null || mixing === "") return name;
  return looks?.[String(look)]?.dither === mixing ? name : `${name} · ${methodOf(mixing).short}`;
}

/**
 * What a change of the look sends: the look, and with it the two-tone colour
 * as it is chosen. pixdcon resets a look's controls to its preset, the colour
 * too; sent along, it stays.
 *
 * @param {Record<string, unknown>|undefined} settings a PATCH's settings
 * @param {unknown} accent the colour chosen in the form
 * @returns {Record<string, unknown>|undefined} the same, with `accent` when a look goes without one
 */
export function lookPatch(settings, accent) {
  if (!settings || settings.look === undefined || settings.accent !== undefined || typeof accent !== "string") return settings;
  return { ...settings, accent };
}

/**
 * @param {string} id a render's key @param {number} turn the frame's buffer turn @param {boolean} [dots]
 * @param {unknown} [crop] the crop pixdcon holds that render in (a sample's `geometry`): with it the address names
 *   one picture, and a render made anew under the key (a refreshed focus) has another address
 * @returns {string} the address of its small picture
 */
export function sampleSrc(id, turn, dots = false, crop = null) {
  return `/api/v2/frames/renders/${encodeURIComponent(id)}.${dots ? "png" : "webp"}?turn=${Number(turn) || 0}${typeof crop === "string" && crop ? `&g=${encodeURIComponent(crop)}` : ""}`;
}

/** A sample's two pictures, empty until frames.js knows its render: the panel from a distance, and its dots in a circle. @param {string} name the slot, "look:vivid" */
function sampleHtml(name) {
  return `<span class="lk-sw" data-sample="${esc(name)}" data-keep="${esc(name)}"><img class="lk-img" alt="" decoding="async"><span class="lk-loupe" aria-hidden="true"><img alt="" decoding="async"></span><span class="lk-wait" aria-hidden="true"></span></span>`;
}

/**
 * The look's row: nine cards, one choice. It is the frame's look, for all
 * its photos (PIXD-193: the heading and its first line say so, and where a
 * single photo gets its own). The two-tone card carries its
 * colour, a row of its own inside the card (its change is the colour's, and
 * picks the look: frames.js).
 *
 * @param {string} uid @param {any} frame
 * @returns {string} HTML
 */
function looksHtml(uid, frame) {
  const settings = frame.settings ?? {};
  const values = /** @type {string[]} */ (frame.schema?.look?.values ?? LOOKS.map((look) => look.id));
  const accents = /** @type {string[]} */ (frame.schema?.accent?.values ?? []);
  const id = `${uid}-look`;
  const cards = values
    .map((value, i) => {
      const look = lookOf(value);
      const inks =
        value === "twotone" && accents.length
          ? `<div class="lk-ink fs-row" data-key="accent" data-kind="enum" role="radiogroup" aria-label="Two-tone colour">${accents
              .map((accent, k) => {
                const ink = INKS.find(([name]) => name === accent);
                const word = ink?.[1] ?? plain(accent);
                return `<label title="${esc(word)}"><input class="vh" type="radio" id="${uid}-accent-${k}" name="${uid}-accent" value="${esc(JSON.stringify(accent))}" aria-label="${esc(word)}"${accent === settings.accent ? " checked" : ""}><i style="--ink:${ink?.[2] ?? "currentColor"}"></i></label>`;
              })
              .join("")}<span class="fs-mark" role="status"></span></div>`
          : "";
      return `<div class="lk" data-look="${esc(value)}"><label class="lk-pick"><input class="vh" type="radio" id="${id}-${i}" name="${id}" value="${esc(JSON.stringify(value))}"${value === settings.look ? " checked" : ""}><span class="lk-box">${sampleHtml(`look:${value}`)}<span class="lk-tick" aria-hidden="true">${icon("check", "")}</span></span><span class="lk-n">${esc(look.name)}</span><span class="lk-d">${esc(look.desc)}</span></label>${inks}</div>`;
    })
    .join("");
  return `<div class="lk-row fs-row" data-key="look" data-kind="enum" data-radio="${id}">
    <div class="lk-top"><span class="lk-h"><span class="fs-label" id="${id}-l">Look for all photos</span><span class="fs-mark" role="status"></span></span><span class="fs-hint">The frame's look: every photo gets it, unless it has its own (Look for this photo, under the picture or on the Photos page).</span><span class="fs-hint">A look sets the inks, the mixing and the tone in one step. Each sample is the photo on the frame as the panel shows it from a distance; the circle shows its ink dots.</span><span class="fs-hint lk-of"></span></div>
    <div class="lk-grid" role="radiogroup" aria-labelledby="${id}-l">${cards}</div>
  </div>`;
}

/**
 * The mixing method's row: one choice of a list, in three groups. Each
 * method says what it is good at; how long one picture takes and its two
 * small pictures are filled in by frames.js (from the last renders, and
 * from the samples: the photo in the frame's look as the look sets it, so
 * the methods are compared on equal terms; the row's hint says so). While a
 * method's sample is not there, the line under its sentence says how it
 * stands (`mx-st`: queued, being rendered, not rendered with pixdcon's
 * reason), as a look's card does; the two small boxes have no room for
 * words. The little square beside a name says which quarter of
 * a comparison is that method's.
 *
 * @param {string} uid @param {any} frame
 * @returns {string} HTML
 */
function methodsHtml(uid, frame) {
  const settings = frame.settings ?? {};
  const offered = /** @type {string[]} */ (frame.schema?.dither?.values ?? []);
  // The page's order (new first), then whatever pixdcon offers that this page does not know yet.
  const order = [...METHODS.map((method) => method.id).filter((method) => offered.includes(method)), ...offered.filter((method) => !METHODS.some((known) => known.id === method))];
  const id = `${uid}-dither`;
  let group = "";
  const rows = order
    .map((value, i) => {
      const method = methodOf(value);
      const head =
        method.group === group
          ? ""
          : `<div class="mx-g"><span>${GROUPS[method.group]}</span>${group === "" ? `<span class="mx-cols" aria-hidden="true"><span>1 m</span><span>Dots</span></span>` : ""}</div>`;
      group = method.group;
      return `${head}<label class="mx-o" data-m="${esc(value)}"><input class="vh" type="radio" id="${id}-${i}" name="${id}" value="${esc(JSON.stringify(value))}"${value === settings.dither ? " checked" : ""}><span class="mx-r"><span class="mx-rd" aria-hidden="true"></span><span class="mx-t"><span class="mx-n"><span>${esc(method.name)}</span>${method.group === "new" ? '<span class="tag-new">New</span>' : ""}<svg class="mx-q" data-m="${esc(value)}" viewBox="0 0 14 14" role="img" hidden><title></title><rect x=".75" y=".75" width="12.5" height="12.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="1.5" y="1.5" width="5.5" height="5.5" fill="currentColor"/></svg></span><span class="mx-d">${esc(method.desc)}</span><span class="mx-st"></span></span><span class="mx-ms num" title="How long one picture takes to render here, from the last renders"></span><span class="mx-pv" data-sample="dither:${esc(value)}" data-keep="dither:${esc(value)}" aria-hidden="true"><span class="mx-view"><img alt="" decoding="async"></span><span class="mx-dots"><img alt="" decoding="async"></span></span></span></label>`;
    })
    .join("");
  return `<div class="mx-row fs-row" data-key="dither" data-kind="enum">
    <div class="ft-k"><span class="fs-label" id="${id}-l">Mixing method</span><span class="fs-hint">How the six inks are placed to make every other colour. The pictures show this photo as ${esc(lookOf(settings.look).name)} sets it, with each method.</span><span class="ft-cp"></span><span class="fs-mark" role="status"></span></div>
    <div class="mx" role="radiogroup" aria-labelledby="${id}-l">${rows}</div>
  </div>`;
}

/** Fine-tune's rows after the mixing method, in this order; a key the frame does not have is left out. */
export const FINE_ROWS = ["serpentine", "prepare", "inks", "custom_inks", "brightness", "contrast", "saturation", "optimize"];
/** The settings this group draws itself: the form builds no plain row for them. */
export const OWN_ROWS = ["look", "accent", "dither"];

/**
 * The first rows of an OpenPaper frame's Picture group: the looks, and
 * Fine-tune under them. Fine-tune is folded while it is as the look sets it
 * and nobody opened it; its line says how it stands either way.
 *
 * @param {string} uid prefix of the form's element ids
 * @param {any} frame a frame of GET /api/v2/frames
 * @param {{rows: Record<string, string>, looks?: Record<string, any>, fineOpen?: boolean|null}} view `rows`: the plain rows of
 *   Fine-tune by key, HTML; `looks`: what each look sets; `fineOpen`: as the person left it, null or absent for "as it stands"
 * @returns {string} HTML
 */
export function pictureHtml(uid, frame, view) {
  const settings = frame.settings ?? {};
  const sets = view.looks?.[String(settings.look)];
  const summary = tunedText(settings, sets);
  const open = view.fineOpen ?? summary.changed > 0;
  const name = esc(frame.name);
  const rows = FINE_ROWS.map((key) => view.rows[key] ?? "").join("");
  const look = lookOf(settings.look).name;
  return `${frame.schema?.look ? looksHtml(uid, frame) : ""}
    <details class="ft"${open ? " open" : ""}>
      <summary id="${uid}-ft-sum"><span class="ft-t">Fine-tune</span><span class="ft-sum${summary.changed ? " chg" : ""}">${esc(summary.text)}</span>${icon("down", "")}</summary>
      <div class="ft-b">
        ${frame.schema?.dither ? methodsHtml(uid, frame) : ""}
        ${rows}
        <div class="ft-end"><button class="link" type="button" data-act="ft-reset" data-name="${name}"${summary.changed ? "" : " disabled"}>${icon("undo")}Reset to ${esc(look)}</button></div>
      </div>
    </details>`;
}

/**
 * What the rows of Fine-tune say that follows the chosen method: the
 * serpentine scan is the classic methods' alone, and a method that works
 * from the ink mixtures has its preparation fixed.
 *
 * @param {unknown} dither the method chosen in the form
 * @param {unknown} prepare the preparation chosen in the form
 * @returns {{serpentine: {off: boolean, hint: string}, prepare: {off: boolean, hint: string}}}
 */
export function methodRules(dither, prepare) {
  const fixed = isNew(dither);
  return {
    serpentine: isClassic(dither)
      ? { off: false, hint: "Alternate the scan direction on each row." }
      : { off: true, hint: "Only the four classic methods scan row by row." },
    prepare: fixed
      ? { off: true, hint: `${methodOf(dither).name} always uses the ink mixtures.` }
      : { off: false, hint: prepare === "mixtures" ? "Colours are chosen from the ink mixtures measured on this panel." : "Each ink by its measured colour." },
  };
}

/**
 * "Look for this photo": the field that gives one photo its own look, or the frame's again (its first choice;
 * frames.js names the frame's look on it and sets what is chosen). One control and one request
 * (`PATCH …/photos/<guid>/look`) wherever a single photo's look is set: in the gallery's view of one photo (gallery.js),
 * and under an OpenPaper frame's picture for the photo drawn there (PIXD-193). It takes a choice once frames.js
 * says for which photo.
 *
 * @param {any} frame @param {string} cls the select's class, which says whose photo it is for
 * @returns {string} HTML, "" for a frame without looks
 */
export function lookFieldHtml(frame, cls) {
  if (frame.type !== "openpaper" || !Array.isArray(frame.schema?.look?.values)) return "";
  return `<label class="lk-photo"><span>Look for this photo</span><span class="select"><select class="${cls}" data-name="${esc(frame.name)}" disabled><option value="">As the frame</option>${frame.schema.look.values
    .map((/** @type {string} */ look) => `<option value="${esc(look)}">${esc(lookOf(look).name)}</option>`)
    .join("")}</select>${icon("down", "")}</span></label>`;
}
