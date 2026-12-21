/** OpenPaper presets. Selecting one resets only the picture controls.
 * Explicit controls in the same patch win. Black and white are anchors.
 * Natural mixes with Feedback (Markus, 2026-12-19, PIXD-193): the first of
 * the methods tuned to this panel, with the ink mixtures it works from.
 * Jarvis–Judice–Ninke (METHODS[0]) is what the other photo looks mix with,
 * what a photo falls back to after three failed renders, and the last
 * quarter of a comparison whose photo has one of the three.
 */
export const LOOKS = [
  "natural",
  "vivid",
  "bw",
  "poster",
  "ink",
  "twotone",
  "twotone-warm",
  "newspaper",
  "grain",
];
export const RESEARCH = ["feedback", "balance", "print"];
export const METHODS = [
  "jarvis-judice-ninke",
  "floyd-steinberg",
  "atkinson",
  "sierra-2",
  ...RESEARCH,
  "none",
  "bayer",
  "blue-noise",
];
export const COLOURS = ["blue", "green", "red", "yellow"];
/** Raised when a preset changes what a stored frame that follows it must
 * take (clients.js keeps the number a frame's settings were last brought to;
 * followPresets below is the step). */
export const PRESETS_REV = 2;

/** The four quarters of a comparison as they lie on the panel: the three
 * research methods, then the photo's own. When that is one of the three,
 * the last quarter is the method until now, so no method shows twice.
 * @param {unknown} current the method the photo has now */
export function comparisonMethods(current) {
  return [
    ...RESEARCH,
    RESEARCH.includes(String(current)) ? METHODS[0] : String(current),
  ];
}

/** @param {string} look */
export function preset(look) {
  if (!LOOKS.includes(look)) throw new RangeError("Invalid OpenPaper look");
  const dither =
    look === "poster" || look === "ink"
      ? "none"
      : look === "newspaper"
        ? "bayer"
        : look === "grain"
          ? "blue-noise"
          : look === "natural"
            ? RESEARCH[0]
            : METHODS[0];
  return {
    look,
    inks:
      look === "bw" || look === "ink"
        ? "bw"
        : look === "twotone"
          ? "accent"
          : look === "twotone-warm"
            ? "warm"
            : "calibrated",
    accent: "red",
    custom_inks: [...COLOURS],
    // The preparation its method brings, as a change of the method alone would (picturePatch).
    prepare: RESEARCH.includes(dither) ? "mixtures" : "calibrated",
    brightness: 1,
    contrast: look === "vivid" ? 1.1 : 1,
    saturation: look === "vivid" ? 1.3 : 1,
    optimize: false,
    serpentine: true,
    dither,
  };
}

/**
 * Stored settings from before a preset changed, brought to it once
 * (PRESETS_REV). PIXD-193: a frame on Natural that still mixes as Natural
 * did until then (Jarvis–Judice–Ninke on the calibrated inks, also where an
 * older file leaves either out) follows the look to Feedback. A frame whose
 * method was chosen (any other method, or the ink mixtures with the classic
 * one) keeps it, and so does every frame afterwards: Jarvis–Judice–Ninke
 * picked in Fine-tune stays.
 *
 * @param {Record<string, unknown>} settings as clients.json holds them
 * @returns {Record<string, unknown>}
 */
export function followPresets(settings) {
  // Fill missing values as the old schema did before deciding who followed
  // Natural. The current schema's defaults would change unrelated looks.
  const legacy = { dither: METHODS[0], prepare: "calibrated", ...settings };
  if ((settings.look ?? "natural") !== "natural" || legacy.dither !== METHODS[0] || legacy.prepare !== "calibrated")
    return legacy;
  const { dither, prepare } = preset("natural");
  return { ...settings, dither, prepare };
}

/** @param {Record<string,unknown>} values */
export function picturePatch(values) {
  const { mixing, ...patch } = values;
  if (mixing !== undefined) patch.dither = mixing;
  if (patch.dither !== undefined && patch.prepare === undefined)
    patch.prepare = RESEARCH.includes(String(patch.dither))
      ? "mixtures"
      : "calibrated";
  return patch.look === undefined
    ? patch
    : { ...preset(String(patch.look)), ...patch };
}
