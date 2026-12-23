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
 * its times say "on" anyway, and is dark again after that at `to`. A restart
 * forgets it, and so does another pair of times.
 *
 * The state store owns the one instance, asks it with every view
 * (resolve()), and turns "off" into the mode "stop" (source "times").
 *
 * Owner: core/state worker.
 */

/** @typedef {import("../types.js").ScreenTimes} Times */
/** @typedef {import("../types.js").ScreenTimesView} ScreenTimesView */
/** @typedef {{times: Times, now: ScreenTimesView["now"], wake: AbortController|null}} Entry */

const MINUTE_MS = 60_000;

/** @param {Times} times @param {number} at @returns {boolean} the display is on at that moment */
export function isOn({ from, to }, at) {
  const date = new Date(at);
  const time = [date.getHours(), date.getMinutes()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  return from < to ? from <= time && time < to : from <= time || time < to;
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
      entry = { times: { from: times.from, to: times.to }, now: "off", wake: null };
      this.entries.set(device, entry);
    }
    entry.now = this.read(entry);
    if (!entry.wake) this.arm(device, entry);
    return { ...entry.times, now: entry.now };
  }

  /** @param {Entry} entry @returns {ScreenTimesView["now"]} */
  read(entry) {
    if (isOn(entry.times, this.deps.clock.now())) return "on";
    return entry.now === "by_hand" ? "by_hand" : "off";
  }

  /** Turned on by hand in its dark hours, or dark again. The caller computes the device again. @param {string} device @param {boolean} on */
  byHand(device, on) {
    const entry = this.entries.get(device);
    if (entry && entry.now !== "on") entry.now = on ? "by_hand" : "off";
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
