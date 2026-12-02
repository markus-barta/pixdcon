/**
 * Dates as the frames page writes them (PIXD-136). Pure: no DOM, so tests
 * import it directly.
 *
 * Owner: frames worker.
 */

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** @param {unknown} text "YYYY-MM-DD", or less of it @returns {string} "14 Jun 2024", "Jun 2024", "2024" or "" */
export function taken(text) {
  const match = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(String(text ?? ""));
  if (!match) return "";
  const month = match[2] ? MONTHS[Number(match[2]) - 1] : undefined;
  if (!month) return match[1];
  return match[3] ? `${Number(match[3])} ${month} ${match[1]}` : `${month} ${match[1]}`;
}

/**
 * A tile's date: "26 Nov" in the current year, "26 Nov 2025" before (a small
 * tile has no room for the year it is in anyway).
 * @param {unknown} text YYYY-MM-DD @param {number} [year] the current year
 */
export function tileDate(text, year = new Date().getFullYear()) {
  const full = taken(text);
  const match = /^(\d{4})/.exec(String(text ?? ""));
  return match && Number(match[1]) === year ? full.replace(/ \d{4}$/, "") : full;
}

/** @param {unknown} at epoch ms @returns {string} "12 Nov 2026" or "" */
export function day(at) {
  const date = new Date(Number(at));
  if (!at || Number.isNaN(date.getTime())) return "";
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

