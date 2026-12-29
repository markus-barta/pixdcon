/**
 * Screen times: the hours a display is on (PIXD-221).
 *
 * `screenTimes: {from, to}` of a display in config.json, "HH:MM" in the
 * local time of the process. From `from` until `to` (the next day, when `to`
 * is the earlier one) the display plays; outside it is dark, as if stopped.
 * Without `screenTimes` a display is never touched by this.
 *
 * Nothing is kept: whether a display is on is read from the clock each time,
 * so a process that starts in the dark hours starts dark, and a clock that
 * is set right after the start is followed within a minute. The one thing in
 * memory is a display turned on by hand in its dark hours: it stays on until
 * the next `from`, where its times say "on" anyway, and is dark again after
 * that at `to`. It ends there also when the process slept through those
 * hours, and before that with anything that stops the display, another pair
 * of times, a change from preview only to a driven display, and a restart.
 *
 * The state store owns the one instance, asks it with every view
 * (resolve()), and turns "off" into the mode "stop" (source "times").
 *
 * Owner: core/state worker.
 */

/** @typedef {import("../types.js").ScreenTimes} Times */
/** @typedef {import("../types.js").ScreenTimesView} ScreenTimesView */
/**
 * A play or pause given in the dark hours: the display is to be on up to the
 * next start. `sure` once that command went through; until then it has no
 * effect. The entry holds the one that counts: whatever ends it lets go of
 * it, and a command that goes through later finds itself let go. `seen`: the
 * clock when `until` was last looked at; a clock that is earlier than that
 * was set back, and the next start may have come nearer.
 *
 * @typedef {{until: number, sure: boolean, seen: number}} Hand
 */

/**
 * @typedef {object} Entry
 * @property {Times} times
 * @property {ScreenTimesView["now"]} now
 * @property {Hand|null} hand
 * @property {AbortController|null} wake
 */

/** A mode command given in the dark hours; hand null: a stop, which has done all it does, with the display as it left it. @typedef {{hand: Hand|null, view?: import("../types.js").DeviceView}} Press */

const MINUTE_MS = 60_000;

/** @param {Times} times @param {number} at @returns {boolean} the display is on at that moment */
export function isOn({ from, to }, at) {
  const date = new Date(at);
  const time = [date.getHours(), date.getMinutes()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  return from < to ? from <= time && time < to : from <= time || time < to;
}

/**
 * The next minute the times say on. Looked for minute by minute: with the
 * clock changes some are left out and some come twice.
 *
 * @param {Times} times
 * @param {number} now in the dark hours
 * @returns {number}
 */
function nextStart(times, now) {
  let at = now - (now % MINUTE_MS) + MINUTE_MS;
  while (!isOn(times, at)) at += MINUTE_MS;
  return at;
}

export class ScreenTimes {
  /** @param {{clock: import("../types.js").Clock, changed: (device: string) => void}} deps changed: the device's view has to be computed again */
  constructor(deps) {
    this.deps = deps;
    /** @type {Map<string, Entry>} devices with screen times */
    this.entries = new Map();
    this.stopped = false;
  }

  /**
   * @param {string} device
   * @param {Times|null} times what the device's entry says now
   * @returns {ScreenTimesView|null} null: the device has none
   */
  resolve(device, times) {
    let entry = this.entries.get(device);
    if (!times || this.stopped) {
      this.drop(device);
      return null;
    }
    if (entry?.times.from !== times.from || entry.times.to !== times.to) {
      this.drop(device);
      entry = { times: { from: times.from, to: times.to }, now: "off", hand: null, wake: null };
      this.entries.set(device, entry);
    }
    entry.now = this.read(entry);
    if (!entry.wake) this.arm(device, entry);
    return { ...entry.times, now: entry.now };
  }

  /** @param {Entry} entry @returns {ScreenTimesView["now"]} */
  read(entry) {
    const now = this.deps.clock.now();
    const on = isOn(entry.times, now);
    if (on || (entry.hand && now >= entry.hand.until)) entry.hand = null;
    if (entry.hand) {
      if (now < entry.hand.seen) entry.hand.until = nextStart(entry.times, now);
      entry.hand.seen = now;
    }
    return on ? "on" : entry.hand?.sure ? "by_hand" : "off";
  }

  /**
   * A mode command, at the moment it is given and before it waits for
   * anything: so the last one given is the one that counts, however long each
   * of them takes. A stop ends what was turned on by hand, here and now; play
   * and pause turn the display on once the caller sets their hand `sure`.
   *
   * @param {string} device
   * @param {boolean} on
   * @param {number} [at] when it was given, if that was before now: a stop of the night stays one when its turn comes by day
   * @returns {Press|null} null: not in the dark hours, a command like any other
   */
  press(device, on, at = this.deps.clock.now()) {
    const entry = this.entries.get(device);
    if (!entry) return null;
    this.read(entry);
    if (isOn(entry.times, at)) return null;
    if (!on) entry.hand = null;
    else entry.hand ??= { until: nextStart(entry.times, at), sure: false, seen: at };
    return { hand: entry.hand };
  }

  /**
   * What was turned on by hand is over, also by a command still on its way.
   * The caller computes the device again.
   *
   * @param {string} device
   * @param {{sure?: boolean}} [only] sure: only what is on by now, not a command still on its way
   * @returns {boolean} it was on by hand, or about to be
   */
  release(device, only) {
    const entry = this.entries.get(device);
    if (!entry?.hand || (only?.sure && !entry.hand.sure)) return false;
    entry.hand = null;
    return true;
  }

  /** Look again at the next full minute, and tell only of a change. @param {string} device @param {Entry} entry */
  arm(device, entry) {
    const { clock } = this.deps;
    const wake = new AbortController();
    entry.wake = wake;
    void clock.sleep(MINUTE_MS - (clock.now() % MINUTE_MS), wake.signal).then((elapsed) => {
      if (!elapsed || entry.wake !== wake) return;
      entry.wake = null;
      if (this.read(entry) === entry.now) this.arm(device, entry);
      else this.deps.changed(device);
    });
  }

  /** The device left the config, or has no screen times any more. @param {string} device */
  drop(device) {
    this.entries.get(device)?.wake?.abort();
    this.entries.delete(device);
  }

  stop() {
    this.stopped = true;
    for (const device of [...this.entries.keys()]) this.drop(device);
  }
}
