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
 *  - it is one whole round: every photo of the album once, at most 400
 *    (MAX_PLAYLIST); the frame keeps them all on its card and fetches only
 *    the ids it does not have yet (contract 2.0.2)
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
/** How long after its last report a frame's place is still worked out. */
export const FRAME_POSITION_DAYS = 14;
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
    // In the autumn overlap the wall time comes twice; zonedEpoch gives the
    // earlier instant, so the later one (an hour on) may still be ahead.
    const later = at + 3_600_000;
    const again = localParts(later, tz);
    if (
      later >= now + leadMs &&
      again.day === base.getUTCDate() &&
      again.hour * 60 + again.minute === wanted
    )
      return later;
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
 * Where an inkplate is in its playlist, by the firmware's own rule between
 * syncs (INK, contract 2.0.2): the next change comes `intervalMin` after the
 * last one (no clock raster); a change that would fall into the night window
 * moves to the window's end, and the steps go on from there. The firmware's
 * clock drifts by seconds to minutes a day; the daily sync corrects it. A
 * short press of its WAKE key steps on unseen, so this is an estimate.
 *
 * @param {{shownAt: number, now: number, intervalMin: number, night: {start: string, end: string}|null, tz: string}} input
 * A frame not heard of for longer than FRAME_POSITION_DAYS is not followed
 * (steps 0, nextAt null): its place is unknown, and the walk stays short.
 *
 * @returns {{steps: number, nextAt: number|null}} changes since shownAt, and when the next one comes
 */
export function framePosition(input) {
  const step = Math.max(1, input.intervalMin) * 60_000;
  if (input.now < input.shownAt) return { steps: 0, nextAt: input.shownAt + step };
  if (input.now - input.shownAt > FRAME_POSITION_DAYS * DAY_MS) return { steps: 0, nextAt: null };
  if (!input.night) {
    const steps = Math.floor((input.now - input.shownAt) / step);
    return { steps, nextAt: input.shownAt + (steps + 1) * step };
  }
  let at = input.shownAt;
  let steps = 0;
  // One step per pass, at most one per minute of the time gone by (and a
  // night end per day): bounded by the time, never stopping short of now.
  const bound = Math.ceil((input.now - input.shownAt) / 60_000) + 400;
  for (let i = 0; i < bound; i++) {
    let next = at + step;
    const local = localParts(next, input.tz);
    if (inNight(local.hour * 60 + local.minute, input.night)) next = nextLocalTime(next, input.night.end, input.tz, 0);
    if (next > input.now) return { steps, nextAt: next };
    steps += 1;
    at = next;
  }
  return { steps, nextAt: at + step };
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
 * @property {"date"|"random"} [order] the order the rounds were made for; another order starts afresh
 * @property {string[][]} rounds     1 or 2 rounds of photo guids; rounds[0] is the one the frame was in at the last sync
 * @property {string[]} [seeds]      the seed of each round in `rounds`
 * @property {Array<{guid: string, round: number}>} handed the last playlist, with each photo's index in `rounds`
 * @property {string|null} [at]      the photo the frame showed at the last sync (in rounds[0]; also when it was not
 *                                   among the photos any more, PIXD-139)
 * @property {string|null} [anchor]  that photo not among the photos: where the list went on from (the nearest
 *                                   photo before it that was), so a retried sync goes on from the same place
 * @property {number} [handedAt]     when the last list was handed out (epoch ms; set by the caller)
 * @property {{intervalMin: number, night: {start: string, end: string}|null}} [schedule]
 * @property {PlaylistState|null} [beforeChoice] the playlist as it was before a chosen list went out
 * @property {PlaylistState|null} [resume] a choice taken back before the frame moved on: the next sync goes on from
 *   this (the playlist before it), while the page still estimates with the list the frame holds
 * @property {string|null} [next]    a photo chosen in the page to come next: the next list starts with it
 * @property {boolean} [nextHanded]  a list that starts with it was handed out
 * @property {string|null} [nextFrom] the photo the frame showed when that list went out
 * @property {number|null} [nextHandedAt] when it first went out (epoch ms). The choice holds (every
 *   sync hands the same list) until the frame reports another photo, or one drawn after that
 *                                   the schedule the frame got with that list (set by the caller):
 *                                   it steps by this one until its next sync, whatever the page set since
 */

/**
 * @typedef {object} PlaylistInput
 * @property {Array<{guid: string, taken: string}>} photos
 * @property {"date"|"random"} order
 * @property {PlaylistState} state   what the frame got last time (rounds may be empty)
 * @property {string|null} lastShown guid of the photo the frame reported last
 * @property {string|null} [shownTaken] the date that photo was taken, when it is not among the photos (left out of
 *   this frame or gone from the album, PIXD-139): by date, the list goes on after the photos taken before it
 * @property {number} count          how many pictures to hand out
 * @property {number} [elapsed]      picture changes the frame made since the last list was handed out (interval, night)
 * @property {string|null} [startAt] a photo chosen to come next: the list starts with it and leaves the
 *   photo shown now out (the firmware then starts at the list's first; INK 2026-12-03)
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
    return { items: [], state: { seed: input.state.seed, order: input.order, rounds: [], handed: [], at: null } };
  const byGuid = new Map(sorted.map((photo) => [photo.guid, photo]));
  /** @param {string} seed @returns {string[]} */
  const fresh = (seed) =>
    (input.order === "random" ? seededShuffle(sorted, seed) : sorted).map((photo) => photo.guid);
  // The round the frame is in: the one its last photo came from. A photo
  // that is not in the last playlist (the same photo as at the last sync, a
  // retried sync, an older list) is in the round it was in then: rounds[0].
  const known = input.state.order === input.order ? input.state.rounds : [];
  const from = input.lastShown
    ? input.state.handed.find((item) => item.guid === input.lastShown)
    : undefined;
  // The same photo as at the last sync: either the frame has not moved (a
  // retried sync; it is still in rounds[0]) or it played the whole list and
  // stands on the photo that closed it. The time since the list was handed
  // out tells them apart: enough picture changes for the whole list mean it
  // was played.
  const closing = input.state.handed.at(-1);
  const played =
    closing?.guid === input.lastShown &&
    (input.elapsed ?? 0) >= input.state.handed.length - 1;
  const unmoved = input.lastShown !== null && input.lastShown === input.state.at && !played;
  const which =
    known.length === 0 ? -1 : !unmoved && from && from.round < known.length ? from.round : 0;
  const knownSeeds = input.state.order === input.order ? (input.state.seeds ?? []) : [];
  /** @param {number} index of a stored round @param {string} fallback */
  const seedOf = (index, fallback) => knownSeeds[index] ?? fallback;
  /**
   * A stored round as it stands now: removed photos drop out, new ones join its end.
   * @param {string[]} stored @param {string} seed
   */
  const current = (stored, seed) => {
    const kept = stored.filter((guid) => byGuid.has(guid));
    const inRound = new Set(kept);
    return [...kept, ...fresh(seed).filter((guid) => !inRound.has(guid))];
  };
  let seed = which >= 0 ? seedOf(which, input.state.seed) : input.state.seed;
  /** @type {string[]} */
  let round =
    input.order === "date" || which < 0 ? fresh(seed) : current(known[which], seed);
  const count = Math.max(0, Math.min(input.count, sorted.length));
  const rounds = [round];
  const seeds = [seed];
  /** @type {Array<{guid: string, taken: string}>} */
  const items = [];
  /** @type {Array<{guid: string, round: number}>} */
  const handed = [];
  // A photo chosen to come next: the list is the round the frame is in,
  // from that photo on and once round, without the photo shown now. The
  // firmware does not find its photo in the list and starts at its first
  // (INK), so the chosen photo comes at the next change (after a long press
  // at once). Shuffled, that list is the round the frame is in from now on,
  // the photo shown now at its end, so nothing comes twice before the round
  // is through. By date a choice is a jump: the frame goes on by date from
  // the chosen photo, and the photo shown now comes again at its date (date
  // order makes each round anew from where the frame stands, as always).
  const start =
    input.startAt && input.startAt !== input.lastShown && round.includes(input.startAt) ? input.startAt : null;
  if (start) {
    const from = round.indexOf(start);
    const rotated = [...round.slice(from), ...round.slice(0, from)];
    const listed = rotated.filter((guid) => guid !== input.lastShown).slice(0, count);
    const inList = new Set(listed);
    return {
      items: listed.map((guid) => {
        const photo = /** @type {{guid: string, taken: string}} */ (byGuid.get(guid));
        return { guid: photo.guid, taken: photo.taken };
      }),
      state: {
        seed,
        order: input.order,
        rounds: [[...listed, ...rotated.filter((guid) => !inList.has(guid))]],
        seeds: [seed],
        handed: listed.map((guid) => ({ guid, round: 0 })),
        at: input.lastShown && byGuid.has(input.lastShown) ? input.lastShown : null,
      },
    };
  }
  // The photo shown now counts as already in the list: at a wrap it goes to
  // the new round's end too, so it does not come back right away and a frame
  // that reports it again is not mistaken for one in the next round.
  const seen = new Set(input.lastShown && byGuid.has(input.lastShown) ? [input.lastShown] : []);
  // The photo shown is not among the photos any more (left out of this frame, or gone from the album; PIXD-139):
  // the list goes on from its place, after the nearest photo before it in the round it was in that still is. A
  // retried sync (the frame unmoved) goes on from the same place; by date with no stored round, the photos taken
  // before it come before it.
  const placed = Boolean(input.lastShown && !byGuid.has(input.lastShown));
  /** @type {string|null} */
  let anchor = input.lastShown;
  if (placed) {
    anchor = null;
    const shown = /** @type {string} */ (input.lastShown);
    if (input.order === "date") {
      // By date the place is the date: after the photos taken before it (whatever list went out last).
      const shownTaken = input.shownTaken;
      if (shownTaken)
        for (const guid of round) {
          const photo = /** @type {{guid: string, taken: string}} */ (byGuid.get(guid));
          if (photo.taken < shownTaken || (photo.taken === shownTaken && guid < shown)) anchor = guid;
          else break;
        }
    } else {
      // Shuffled: in the stored round the builder goes on in, the nearest photo before it that is still there. Once
      // a list went out without it (a retry, the frame unmoved), from the place that list went on from: that photo,
      // or before it when it is left out too.
      const stored = which >= 0 ? known[which] : undefined;
      const at = stored ? stored.indexOf(shown) : -1;
      let from = at - 1;
      if (stored && at < 0 && unmoved && typeof input.state.anchor === "string") from = stored.indexOf(input.state.anchor);
      for (let i = from; stored && i >= 0; i -= 1)
        if (byGuid.has(stored[i])) {
          anchor = stored[i];
          break;
        }
    }
    if (anchor && !round.includes(anchor)) anchor = null;
  }
  let index = anchor ? round.indexOf(anchor) + 1 : 0;
  while (items.length < count) {
    if (index >= round.length) {
      // The next round: the stored one when there is one (a retried sync
      // gets the same list), else a new shuffle. The photos this list holds
      // already go to its end, so the list has no repeats and the round
      // still holds every photo once.
      const stored = which >= 0 && input.order === "random" ? known[which + rounds.length] : undefined;
      let next;
      if (stored) {
        seed = seedOf(which + rounds.length, `${seed}+`);
        next = current(stored, seed);
      } else {
        if (input.order === "random") seed = `${seed}+`;
        next = fresh(seed);
      }
      // Photos not in the list first; then the photo shown now (it may close
      // a list that covers the whole album); then the rest of the list.
      const shownNow = input.lastShown && seen.has(input.lastShown) ? [input.lastShown] : [];
      round = [
        ...next.filter((guid) => !seen.has(guid)),
        ...shownNow.filter((guid) => next.includes(guid)),
        ...next.filter((guid) => seen.has(guid) && guid !== input.lastShown),
      ];
      rounds.push(round);
      seeds.push(seed);
      index = 0;
    }
    const guid = round[index++];
    if (seen.has(guid)) {
      // Only when the list covers the whole album: the photo shown now
      // closes it, so a small album still comes round completely.
      if (guid === input.lastShown && !handed.some((item) => item.guid === guid)) {
        const photo = /** @type {{guid: string, taken: string}} */ (byGuid.get(guid));
        items.push({ guid: photo.guid, taken: photo.taken });
        handed.push({ guid, round: rounds.length - 1 });
      }
      break;
    }
    seen.add(guid);
    const photo = /** @type {{guid: string, taken: string}} */ (byGuid.get(guid));
    items.push({ guid: photo.guid, taken: photo.taken });
    handed.push({ guid, round: rounds.length - 1 });
  }
  const at = input.lastShown && (byGuid.has(input.lastShown) || placed) ? input.lastShown : null;
  return { items, state: { seed, order: input.order, rounds, seeds, handed, at, ...(placed ? { anchor } : {}) } };
}
