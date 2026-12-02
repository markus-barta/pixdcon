/**
 * The date line of a photo (PIXD-136), as the frames write it: off | year
 * "2026" | month "Mai 2026" | day "17. Mai 2026", Austrian German month
 * names ("Jänner"), as the iPad frame writes them. The server draws it into
 * pictures for frames that do not draw captions themselves (eink.js), and
 * hands it as `caption` to those that do (contract 2.1.0). Pure; no
 * renderer, so the service can use it without loading sharp.
 *
 * Owner: frames worker.
 */

const MONTHS_DE = Object.freeze([
  "Jänner",
  "Februar",
  "März",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Dezember",
]);

/** @typedef {"off" | "year" | "month" | "day"} DateMode */

/**
 * The caption text for a date mode and a `taken` date, or "" for none. A
 * `taken` that is missing or malformed gives "", one with less than the mode
 * asks for gives what it has ("2026-05" in day mode: "Mai 2026").
 * @param {DateMode} mode @param {string} taken YYYY-MM-DD (YYYY-MM and YYYY work too)
 */
export function captionText(mode, taken) {
  if (mode === "off" || !taken) return "";
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(taken.trim());
  if (!match) return "";
  const year = match[1];
  const month = match[2] ? Number(match[2]) : 0;
  const day = match[3] ? Number(match[3]) : 0;
  const monthName = month >= 1 && month <= 12 ? MONTHS_DE[month - 1] : "";
  if (mode === "year" || !monthName) return year;
  if (mode === "month" || !(day >= 1 && day <= 31)) {
    return `${monthName} ${year}`;
  }
  return `${day}. ${monthName} ${year}`;
}
