/**
 * Playlist and timing for frames that fetch pictures (inkplate): which photos
 * a sync hands out, how many, and when the next sync is due (PIXD-136).
 *
 * Pure functions; the time zone is an IANA name, local times are computed
 * with Intl, never with the host's zone.
 *
 *  - order "date": oldest first (taken, then guid); "random": a shuffle that
 *    is fixed by a seed, so every photo comes once per round
 *  - the list starts after the photo the frame last reported
 *  - its length covers the time until the sync after next, counting one
 *    picture per interval outside the night window, plus 25 % spare, at
 *    least 1, at most 400 and at most the number of photos (no repeats)
 *
 * Owner: frames worker.
 */

/** Zones whose POSIX TZ string the ESP32 needs; others fall back to UTC0 with a warning in the status. */
const POSIX_TZ = Object.freeze({
  "Europe/Vienna": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Berlin": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Zurich": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/London": "GMT0BST,M3.5.0/1,M10.5.0",
  UTC: "UTC0",
  "Etc/UTC": "UTC0",
});

export const MAX_PLAYLIST = 400;
const DAY_MS = 24 * 60 * 60 * 1000;

/** @param {string} tz IANA name @returns {string} POSIX TZ for the ESP32 */
export function posixTz(tz) {
  return /** @type {Record<string, string>} */ (POSIX_TZ)[tz] ?? "UTC0";
}

/** @returns {string} the IANA zone pixdcon runs in (TZ, default Europe/Vienna) */
export function serverZone() {
  const zone = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "Europe/Vienna";
  }
}

/** @type {Map<string, Intl.DateTimeFormat>} */
const formats = new Map();

/**
 * @param {number} ms epoch ms
 * @param {string} tz
 * @returns {{year: number, month: number, day: number, hour: number, minute: number}}
 */
export function localParts(ms, tz) {
  let format = formats.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formats.set(tz, format);
  }
  /** @type {Record<string, number>} */
  const parts = {};
  for (const part of format.formatToParts(new Date(ms)))
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
  };
}

/**
 * Epoch ms of a local wall-clock time in `tz`. In a gap (spring forward) the
 * result is the first valid instant after it; in an overlap the earlier one.
 *
 * @param {number} year @param {number} month 1-12 @param {number} day
 * @param {number} hour @param {number} minute
 * @param {string} tz
 */
export function zonedEpoch(year, month, day, hour, minute, tz) {
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  /** @param {number} ms the zone's wall clock, read as UTC */
  const shown = (ms) => {
    const p = localParts(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
  /** @param {number} ms offset of the zone at an instant */
  const offset = (ms) => shown(ms) - ms;
  // The offsets half a day before and after cover any transition on this day.
  const before = wanted - offset(wanted - 12 * 3600_000);
  const after = wanted - offset(wanted + 12 * 3600_000);
  const valid = [before, after].filter((ms) => shown(ms) === wanted);
  if (valid.length) return Math.min(...valid); // overlap: the earlier instant
  // Gap: the first instant whose wall clock is at or after the wanted time,
  // that is the moment the clocks jump (to the minute).
  let low = Math.min(before, after);
  let high = Math.max(before, after);
  while (high - low > 60_000) {
    const middle = low + Math.floor((high - low) / 120_000) * 60_000;
    if (shown(middle) >= wanted) high = middle;
    else low = middle;
  }
  return high;
}

/** @param {string} hhmm @returns {number} minutes after midnight */
export function minutesOf(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Is a local time inside a night window? The window may cross midnight.
 *
 * @param {number} minute minutes after local midnight
 * @param {{start: string, end: string}|null} night
 */
export function inNight(minute, night) {
  if (!night) return false;
  const start = minutesOf(night.start);
  const end = minutesOf(night.end);
  return start < end
    ? minute >= start && minute < end
    : minute >= start || minute < end;
}

/**
 * The next local "HH:MM" in `tz` that is at least `leadMs` after `now`.
 *
 * @param {number} now epoch ms
 * @param {string} hhmm
 * @param {string} tz
 * @param {number} [leadMs]
 * @returns {number} epoch ms
 */
export function nextLocalTime(now, hhmm, tz, leadMs = 60_000) {
  const wanted = minutesOf(hhmm);
  const today = localParts(now, tz);
  for (let offset = 0; offset < 3; offset++) {
    const base = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const at = zonedEpoch(
      base.getUTCFullYear(),
      base.getUTCMonth() + 1,
      base.getUTCDate(),
      Math.floor(wanted / 60),
      wanted % 60,
      tz,
    );
    if (at >= now + leadMs) return at;
  }
  return now + DAY_MS;
}

/**
 * How many pictures a frame shows between `from` and `until`: one per
 * interval, none while the night window is on.
 *
 * @param {number} from @param {number} until epoch ms
 * @param {number} intervalMin
 * @param {{start: string, end: string}|null} night
 * @param {string} tz
 */
export function changesBetween(from, until, intervalMin, night, tz) {
  const step = Math.max(1, intervalMin) * 60_000;
  let count = 0;
  for (let t = from + step; t <= until && count < MAX_PLAYLIST * 4; t += step) {
    const local = localParts(t, tz);
    if (!inNight(local.hour * 60 + local.minute, night)) count++;
  }
  return count;
}

/**
 * A deterministic shuffle (mulberry32 seeded from a string).
 *
 * @template T
 * @param {T[]} items
 * @param {string} seed
 * @returns {T[]}
 */
export function seededShuffle(items, seed) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let state = h >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Where a frame stands in its rounds: the order of the round it is in and,
 * after a wrap, of the next one, and which round each handed-out photo
 * belongs to. Stored per frame, because a random round cannot be derived
 * again once it was adjusted at a wrap.
 *
 * @typedef {object} PlaylistState
 * @property {string} seed           the seed of the last round in `rounds`
 * @property {string[][]} rounds     1 or 2 rounds of photo guids
 * @property {Array<{guid: string, round: number}>} handed the last playlist, with each photo's index in `rounds`
 */

/**
 * @typedef {object} PlaylistInput
 * @property {Array<{guid: string, taken: string}>} photos
 * @property {"date"|"random"} order
 * @property {PlaylistState} state   what the frame got last time (rounds may be empty)
 * @property {string|null} lastShown guid of the photo the frame reported last
 * @property {number} count          how many pictures to hand out
 */

/**
 * The next playlist: the photos after `lastShown` in the round the frame is
 * in, wrapping into a new round when that one ends. Every photo comes once
 * per round:
 *  - date order: a round is the album oldest first
 *  - random: a round is a seeded shuffle, kept as stored; photos removed
 *    from the album drop out, new ones join at its end
 *  - at a wrap, the photos this playlist already holds move to the end of
 *    the new round, so the list has no repeats and the new round still
 *    shows each photo once
 *
 * @param {PlaylistInput} input
 * @returns {{items: Array<{guid: string, taken: string}>, state: PlaylistState}}
 */
export function buildPlaylist(input) {
  const sorted = input.photos
    .slice()
    .sort((a, b) => (a.taken === b.taken ? (a.guid < b.guid ? -1 : 1) : a.taken < b.taken ? -1 : 1));
  if (sorted.length === 0)
    return { items: [], state: { seed: input.state.seed, rounds: [], handed: [] } };
  const byGuid = new Map(sorted.map((photo) => [photo.guid, photo]));
  /** @param {string} seed @returns {string[]} */
  const fresh = (seed) =>
    (input.order === "random" ? seededShuffle(sorted, seed) : sorted).map((photo) => photo.guid);
  // The round the frame is in: the one its last photo came from.
  const known = input.state.rounds;
  const from = input.lastShown
    ? input.state.handed.find((item) => item.guid === input.lastShown)
    : undefined;
  const which = from && from.round < known.length ? from.round : known.length - 1;
  let seed = input.state.seed;
  /** @type {string[]} */
  let round;
  if (input.order === "date" || which < 0) round = fresh(seed);
  else {
    const kept = known[which].filter((guid) => byGuid.has(guid));
    const inRound = new Set(kept);
    round = [...kept, ...fresh(seed).filter((guid) => !inRound.has(guid))];
  }
  const count = Math.max(0, Math.min(input.count, sorted.length));
  const rounds = [round];
  /** @type {Array<{guid: string, taken: string}>} */
  const items = [];
  /** @type {Array<{guid: string, round: number}>} */
  const handed = [];
  const seen = new Set();
  let index = input.lastShown ? round.indexOf(input.lastShown) + 1 : 0;
  while (items.length < count) {
    if (index >= round.length) {
      if (input.order === "random") seed = `${seed}+`;
      const next = fresh(seed);
      round = [...next.filter((guid) => !seen.has(guid)), ...next.filter((guid) => seen.has(guid))];
      rounds.push(round);
      index = 0;
    }
    const guid = round[index++];
    if (seen.has(guid)) break; // only when the album is smaller than the list (count is capped)
    seen.add(guid);
    const photo = /** @type {{guid: string, taken: string}} */ (byGuid.get(guid));
    items.push({ guid: photo.guid, taken: photo.taken });
    handed.push({ guid, round: rounds.length - 1 });
  }
  return { items, state: { seed, rounds, handed } };
}

/**
 * How long the playlist of an inkplate sync must be.
 *
 * @param {{now: number, nextSyncAt: number, intervalMin: number, night: {start: string, end: string}|null, tz: string}} input
 */
export function playlistLength(input) {
  const changes = changesBetween(
    input.now,
    input.nextSyncAt + DAY_MS,
    input.intervalMin,
    input.night,
    input.tz,
  );
  return Math.max(1, Math.min(MAX_PLAYLIST, Math.ceil(changes * 1.25) + 1));
}
