/** OpenPaper presets. Selecting one resets only the picture controls.
 * Explicit controls in the same patch win. Black and white are anchors.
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

/** @param {string} look */
export function preset(look) {
  if (!LOOKS.includes(look)) throw new RangeError("Invalid OpenPaper look");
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
    prepare: "calibrated",
    brightness: 1,
    contrast: look === "vivid" ? 1.1 : 1,
    saturation: look === "vivid" ? 1.3 : 1,
    optimize: false,
    serpentine: true,
    dither:
      look === "poster" || look === "ink"
        ? "none"
        : look === "newspaper"
          ? "bayer"
          : look === "grain"
            ? "blue-noise"
            : METHODS[0],
  };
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
