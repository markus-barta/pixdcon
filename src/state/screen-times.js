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
 * @typedef {object} Entry
 * @property {Times} times
 * @property {ScreenTimesView["now"]} now
 * @property {number|null} until turned on by hand up to then
 * @property {number} ended rises whenever what was asked for by hand is over: a stop, a new start, another output
 * @property {boolean|null} halted the display is stopped anyway, whatever its times say; null: not known yet
 * @property {AbortController|null} wake
 */

/** The dark hours a command was given in. @typedef {{entry: Entry, ended: number}} Dark */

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
      entry = { times: { from: times.from, to: times.to }, now: "off", until: null, ended: 0, halted: null, wake: null };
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
    if (on ? entry.now !== "on" : entry.until !== null && now >= entry.until)
      this.end(entry);
    return on ? "on" : entry.until === null ? "off" : "by_hand";
  }

  /** @param {Entry} entry */
  end(entry) {
    entry.until = null;
    entry.ended += 1;
  }

  /**
   * The device's dark hours, when it is in them now. A command takes them the
   * moment it is given, before it waits for anything, and hands them to
   * turnOn(): what was asked for in them is over once they are, or once
   * something stopped the display since.
   *
   * @param {string} device
   * @returns {Dark|null}
   */
  dark(device) {
    const entry = this.entries.get(device);
    return entry && this.read(entry) !== "on"
      ? { entry, ended: entry.ended }
      : null;
  }

  /** Do these dark hours still stand in the config? @param {string} device @param {Dark} dark @returns {boolean} */
  stands(device, { entry }) {
    return this.entries.get(device) === entry;
  }

  /** Turned on by hand in these dark hours. The caller computes the device again. @param {string} device @param {Dark} dark */
  turnOn(device, dark) {
    const { entry } = dark;
    if (
      this.stands(device, dark) &&
      this.read(entry) !== "on" &&
      entry.ended === dark.ended
    )
      entry.until = nextStart(entry.times, this.deps.clock.now());
  }

  /** No longer on by hand, nor by a command still on its way. The caller computes the device again. @param {string} device */
  release(device) {
    const entry = this.entries.get(device);
    if (entry) this.end(entry);
  }

  /** The display is stopped anyway, or not: becoming so ends what was asked for by hand. @param {string} device @param {boolean} halted */
  halt(device, halted) {
    const entry = this.entries.get(device);
    if (!entry || entry.halted === halted) return;
    if (halted && entry.halted === false) this.end(entry);
    entry.halted = halted;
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
