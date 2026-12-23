/** Shared value helpers. No I/O, no retained mutable state. */

/** @template T @param {T} value @returns {T} */
export function freeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** @param {unknown} value @returns {value is Record<string, any>} */
export function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {Date} date @returns {string} its local calendar day, "YYYY-MM-DD" */
export function dayText(date) {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

/** @param {unknown} value @returns {value is string} a day that exists, written YYYY-MM-DD */
export function isDay(value) {
  const parts =
    typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!parts) return false;
  const [year, month, day] = parts.slice(1).map(Number);
  return dayText(new Date(year, month - 1, day)) === value;
}

/** @param {unknown} value @returns {value is string} a time of day, written HH:MM */
export function isTime(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** @param {import("../types.js").ConfigDiff} diff @returns {boolean} */
export function hasDiff(diff) {
  return Object.values(diff).some((value) =>
    Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0,
  );
}
