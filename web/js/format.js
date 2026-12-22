/**
 * Formatting: times, ages, percentages and the version, as the mockups write them.
 *
 *  - times in 24-hour form, local time of the browser: "18:42:06" (build note)
 *  - ages: "1 s ago", "41 s ago", "14 min ago", "9 h 28 min"
 *  - preview label: "frame 18:42:06", "frame 2 s ago", "last frame 18:42:06";
 *    never "updated" or "changed" (build rule 5)
 *  - version: Pretty CalVer "26·10·09 06:53" from "261009065314.0.0"; a click
 *    copies the canonical version. The mockups draw it as plain text in the
 *    meta colour, so it is formatted here; the tinted renderer of the pinned
 *    bundle under /vendor/inspr-versioning is not used (colour carries state
 *    only, approved spec section 4)
 *  - numbers grouped by three with a space, as in the mockups: "3 600 000"
 *
 * Pure: no DOM. Owner: UI worker.
 */

/**
 * @param {string|number|null|undefined} at ISO time or epoch ms
 * @returns {Date|null}
 */
function toDate(at) {
  if (at === null || at === undefined || at === "") return null;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? null : date;
}

const two = (/** @type {number} */ n) => String(n).padStart(2, "0");

/** A missing acknowledgement says nothing about whether a write took effect.
 * Keep the action/scene subject when replacing a refusal claim, including
 * failures already formatted by api.js or stored in an operation slot.
 * @param {string} message @param {string} [prefix] ordinary refusal label
 */
export function failureMessage(message, prefix = "") {
  const timeout = /pixdcon did not answer within (\d+) s\.|pixdcon hat innerhalb von (\d+) s nicht geantwortet\./.exec(message);
  if (timeout) {
    const seconds = timeout[1] ?? timeout[2];
    const label = prefix || message.slice(0, timeout.index)
      .replace(/:\s*(?:(?:Not confirmed|Nicht bestätigt):\s*)?$/, "").trim();
    const actions = /** @type {Record<string, string>} */ ({
      "Not saved": "Save", "Not reverted": "Revert", "Not cleared": "Clear",
      "Not previewed": "Preview", "Settings not previewed": "Settings preview",
      "Not switched": "Switch", "Not restored": "Restore", "Not copied": "Copy",
      "Not retried": "Retry", "Not reloaded": "Reload", "Not added": "Add",
      "Not changed": "", "Not confirmed": "", "Nicht bestätigt": "",
    });
    const german = /** @type {any} */ (globalThis).document?.documentElement?.getAttribute("lang")?.toLowerCase().startsWith("de");
    // A load is not a write (PIXD-110 LOW-3): "could not be loaded" stays,
    // with the timeout as its reason; "not confirmed" is a write's word.
    if (/ could not be loaded$/.test(label)) {
      const why = german
        ? `pixdcon hat innerhalb von ${seconds} s nicht geantwortet.`
        : `pixdcon did not answer within ${seconds} s.`;
      return `${label}: ${why}`;
    }
    const subject = Object.hasOwn(actions, label) ? actions[label]
      : label.replace(/ (?:not ended|not confirmed|nicht bestätigt)$/, "");
    const claim = german ? subject ? "nicht bestätigt" : "Nicht bestätigt" : subject ? "not confirmed" : "Not confirmed";
    const reason = german
      ? `pixdcon hat innerhalb von ${seconds} s nicht geantwortet.`
      : `pixdcon did not answer within ${seconds} s.`;
    return `${subject ? `${subject} ` : ""}${claim}: ${reason}`;
  }
  return prefix ? `${prefix}: ${message}` : message;
}

/** @param {string|number|null|undefined} at ISO time or epoch ms @returns {string} "18:42:06" or "—" */
export function clock(at) {
  const date = toDate(at);
  if (!date) return "—";
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

/** @param {string|number|null|undefined} at @returns {string} "18:42" or "—" */
export function clockShort(at) {
  const date = toDate(at);
  if (!date) return "—";
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * A length of time as the mockups write it: "4 s", "14 min", "9 h 28 min", "3 d 2 h".
 *
 * @param {number} ms
 * @returns {string}
 */
export function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** @param {string|number|null|undefined} at @param {number} now epoch ms @returns {string} "2 s ago", or "—" */
export function ago(at, now) {
  const date = toDate(at);
  if (!date) return "—";
  return `${duration(now - date.getTime())} ago`;
}

/**
 * Another calendar day, counted in days and not in hours: a day of 23 or
 * 25 hours (the clock change) is one day like any other. What is no day
 * stays as it is.
 *
 * @param {string} day "YYYY-MM-DD" @param {number} by @returns {string}
 */
export function dayAfter(day, by) {
  const [year, month, date] = day.split("-").map(Number);
  const other = new Date(Date.UTC(year, month - 1, date + by));
  return Number.isNaN(other.getTime()) ? day : other.toISOString().slice(0, 10);
}

/** @param {string} day "YYYY-MM-DD" @returns {string} "Thu 3 Dec" */
export function dayText(day) {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()];
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getUTCMonth()];
  return `${weekday} ${date.getUTCDate()} ${month}`;
}

/** @param {number|null|undefined} value @returns {string} "30 %" or "—" */
export function percent(value) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return "—";
  return `${Math.round(value)} %`;
}

/** @param {number} value @returns {string} "3 600 000" */
export function grouped(value) {
  if (!Number.isFinite(value)) return String(value);
  const sign = value < 0 ? "-" : "";
  const [whole, fraction] = String(Math.abs(value)).split(".");
  const digits = whole.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${sign}${digits}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Pretty CalVer of the release coordinate "YYMMDDhhmmss.0.0".
 *
 * @param {string|null|undefined} version
 * @returns {{pretty: string, canonical: string, utc: string}|null} null when it is not a CalVer coordinate
 */
export function prettyVersion(version) {
  const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.0\.0$/.exec(
    version ?? "",
  );
  if (!match) return null;
  const [, yy, mm, dd, hh, mi, ss] = match;
  return {
    pretty: `${yy}·${mm}·${dd} ${hh}:${mi}`,
    canonical: /** @type {string} */ (version),
    utc: `20${yy}-${mm}-${dd} ${hh}:${mi}:${ss} UTC`,
  };
}

/**
 * The preview caption's time part (build rule 5: when a frame was last
 * received, never "updated").
 *
 * @param {string|null|undefined} receivedAt
 * @param {number} now
 * @param {{stale?: boolean}} [options] stale: also say the age ("frame 18:41:26, 41 s ago")
 * @returns {string}
 */
export function frameLabel(receivedAt, now, options = {}) {
  if (!toDate(receivedAt)) return "no frame yet";
  return options.stale
    ? `frame ${clock(receivedAt)}, ${ago(receivedAt, now)}`
    : `frame ${clock(receivedAt)}`;
}

/** @param {string} text @returns {string} the text with &, <, >, " and ' escaped for HTML */
export function esc(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * A topic with break opportunities after each "/", escaped (the Source row
 * of the device page lets long topics break there, approved spec 5).
 *
 * @param {string} topic
 * @returns {string} HTML
 */
export function topicHtml(topic) {
  return String(topic ?? "")
    .split("/")
    .map(esc)
    .join("/<wbr>");
}
