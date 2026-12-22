/**
 * Scene history: the past day a display shows, for scenes that can draw one
 * (PIXD-206).
 *
 * A passing state in memory, one per device: which day was chosen, until
 * when, and what the scene says about its data. Nothing of it reaches
 * config.json or the broker, and a restart begins with today. The state
 * store owns the one instance, asks it for the `history` of a view
 * (resolve()), and sends the user's choice here (choose()).
 *
 * A forgotten past day must never stay on the wall. It goes back to today
 *  - HISTORY_MS after the last choice
 *  - when the display is to show another scene, or none (stopped, disabled)
 *  - when the scene instance or the device runtime is replaced
 *
 * What a scene gets (`context.history`, only when it declares a history):
 * the day, a subscription to its changes, and report() for how the data of
 * that day fares. One instance per display and scene is in service: the one
 * SceneRuntime installed last. It alone reports, and only for the day chosen
 * now; its end alone brings today back. An instance still in its init, a
 * superseded one that finishes late and one that was replaced have no say.
 * What an instance reports during its init counts from its installation.
 *
 * Days are local calendar days of the process time zone, "YYYY-MM-DD". They
 * are stepped with the calendar, never by 24 hours: a day has 23 or 25 of
 * them when the clocks change.
 *
 * Owner: core/state worker.
 */

import { HttpError } from "../core/errors.js";
import { dayText, isDay } from "../core/values.js";

/** @typedef {import("../types.js").HistoryView} HistoryView */
/** @typedef {{day: string, state: "loading"|"ready"|"no_data"|"failed", message?: string|null}} HistoryReport */

/**
 * `context.history` of a scene.
 *
 * @typedef {object} SceneHistoryContext
 * @property {string|null} day the chosen past day, null for today; read it now
 * @property {(cb: (day: string|null) => unknown) => () => void} subscribe called after a change, and again for the same day when the user asks for it once more after it failed; not called at once
 * @property {(report: HistoryReport) => void} report how the data of a day fares; ignored for any day but the chosen one
 */

/**
 * @typedef {object} Entry
 * @property {string} scene
 * @property {string} first
 * @property {string|null} day
 * @property {number|null} until
 * @property {HistoryView["state"]} state
 * @property {string|null} message
 * @property {number} turn rises with every choice the scene has to act on
 * @property {number} wakeAt
 * @property {AbortController|null} wake
 */

/**
 * @typedef {object} Listener
 * @property {import("../types.js").InstanceRef} ref
 * @property {Set<(day: string|null) => unknown>} callbacks
 * @property {{day: string|null, turn: number}} told what the scene knows
 * @property {boolean} serving installed, and not replaced since
 * @property {HistoryReport|null} early the last report before the installation
 */

/** How long a past day stays after the last choice. */
export const HISTORY_MS = 30 * 60_000;

/** @param {number} now @param {number} step days from today @returns {Date} local midnight */
function midnight(now, step) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + step);
}

/** @param {string} message @returns {HttpError} */
const invalidDay = (message) => new HttpError(400, "invalid_day", message);

export class SceneHistory {
  /** @param {{clock: import("../types.js").Clock, changed: (device: string) => void}} deps changed: the device's view has to be computed again */
  constructor(deps) {
    this.deps = deps;
    /** @type {Map<string, Entry>} devices whose scene has a history */
    this.entries = new Map();
    /** @type {Map<string, Set<Listener>>} */
    this.listeners = new Map();
    this.turn = 0;
    this.stopped = false;
  }

  /**
   * The history of a device's view, after what time and the scene ask for.
   * Tells no scene: the store publishes the view first, then calls deliver().
   *
   * @param {string} device
   * @param {{scene: string, first: string}|null} offered the scene the display is to show, when it has a history
   * @returns {HistoryView|null}
   */
  resolve(device, offered) {
    let entry = this.entries.get(device);
    if (entry && (!offered || entry.scene !== offered.scene)) {
      entry.wake?.abort();
      this.entries.delete(device);
      entry = undefined;
    }
    if (!offered || this.stopped) return null;
    const now = this.deps.clock.now();
    if (!entry) {
      entry = {
        ...offered,
        day: null,
        until: null,
        state: "today",
        message: null,
        turn: ++this.turn,
        wakeAt: 0,
        wake: null,
      };
      this.entries.set(device, entry);
    }
    entry.first = offered.first;
    if (entry.day !== null && (now >= (entry.until ?? 0) || entry.day < entry.first))
      this.toToday(entry);
    this.arm(device, entry);
    return {
      day: entry.day,
      until: entry.until === null ? null : new Date(entry.until).toISOString(),
      first: entry.first,
      last: dayText(midnight(now, -1)),
      state: entry.state,
      message: entry.message,
    };
  }

  /**
   * The user's choice. The caller computes the device again afterwards.
   *
   * @param {string} device
   * @param {unknown} day "YYYY-MM-DD", or null for today
   * @throws {HttpError} 400 invalid_day, 409 no_history
   */
  choose(device, day) {
    if (day !== null && !isDay(day))
      throw invalidDay("Choose a day that exists, written YYYY-MM-DD, or null for today");
    const entry = this.entries.get(device);
    if (!entry)
      throw new HttpError(
        409,
        "no_history",
        "This display shows no scene with past days",
      );
    if (day === null) return this.toToday(entry);
    const now = this.deps.clock.now();
    if (day >= dayText(new Date(now)))
      throw invalidDay("Choose a day before today");
    if (day < entry.first)
      throw invalidDay(`There is no data before ${entry.first}`);
    entry.until = now + HISTORY_MS;
    // The same day again only extends its time, unless its data did not come.
    if (entry.day === day && ["loading", "ready"].includes(entry.state)) return;
    Object.assign(entry, {
      day,
      state: "loading",
      message: null,
      turn: ++this.turn,
    });
  }

  /** Back to today: the scene instance or the device runtime was replaced. The view follows. @param {string} device */
  back(device) {
    const entry = this.entries.get(device);
    if (!entry || entry.day === null) return;
    this.toToday(entry);
    this.deps.changed(device);
  }

  /** @param {Entry} entry */
  toToday(entry) {
    if (entry.day === null) return;
    Object.assign(entry, {
      day: null,
      until: null,
      state: "today",
      message: null,
      turn: ++this.turn,
    });
  }

  /** Wake at the end of the choice, or at midnight, when `last` moves on. @param {string} device @param {Entry} entry */
  arm(device, entry) {
    const { clock } = this.deps;
    const now = clock.now();
    const at = Math.min(entry.until ?? Infinity, midnight(now, 1).getTime());
    if (entry.wake && entry.wakeAt === at) return;
    entry.wake?.abort();
    const wake = new AbortController();
    entry.wake = wake;
    entry.wakeAt = at;
    void clock.sleep(at - now, wake.signal).then((elapsed) => {
      if (!elapsed || entry.wake !== wake) return;
      entry.wake = null;
      this.deps.changed(device);
    });
  }

  /** Tell the scenes of a device what they do not know yet. @param {string} device */
  deliver(device) {
    for (const listener of [...(this.listeners.get(device) ?? [])]) {
      const now = this.chosen(listener.ref);
      const { day, turn } = listener.told;
      listener.told = now;
      if (now.day === day && (day === null || now.turn === turn)) continue;
      for (const callback of [...listener.callbacks]) callback(now.day);
    }
  }

  /** @param {import("../types.js").InstanceRef} ref @returns {{day: string|null, turn: number}} */
  chosen(ref) {
    const entry = this.entries.get(ref.device);
    return entry?.scene === ref.scene
      ? { day: entry.day, turn: entry.turn }
      : { day: null, turn: 0 };
  }

  /** @param {Listener} listener @param {HistoryReport} report */
  accept({ ref }, { day, state, message = null }) {
    const entry = this.entries.get(ref.device);
    if (!entry || day === null || day !== this.chosen(ref).day) return;
    if (entry.state === state && entry.message === message) return;
    entry.state = state;
    entry.message = message;
    this.deps.changed(ref.device);
  }

  /**
   * One scene instance's access. The runtime calls installed() when the
   * instance takes over: a day shown by the one it replaces goes with that
   * one. close() ends the access, and the day when the instance was in service.
   *
   * @param {import("../types.js").InstanceRef} ref
   * @returns {SceneHistoryContext & {installed: () => void, close: () => void}}
   */
  context(ref) {
    /** @type {Listener} */
    const listener = {
      ref,
      callbacks: new Set(),
      told: this.chosen(ref),
      serving: false,
      early: null,
    };
    const all = this.listeners.get(ref.device) ?? new Set();
    this.listeners.set(ref.device, all.add(listener));
    const open = () => all.has(listener);
    const chosen = () => this.chosen(ref);
    const today = () => {
      if (chosen().day !== null) this.back(ref.device);
    };
    return {
      get day() {
        return open() ? chosen().day : null;
      },
      subscribe: (callback) => {
        listener.callbacks.add(callback);
        return () => {
          listener.callbacks.delete(callback);
        };
      },
      report: (report) => {
        if (!open()) return;
        if (!["loading", "ready", "no_data", "failed"].includes(report.state))
          throw new Error(`Unknown history state: ${String(report.state)}`);
        if (listener.serving) this.accept(listener, report);
        else listener.early = report;
      },
      installed: () => {
        if (!open() || listener.serving) return;
        const before = [...all].find(
          (other) => other.serving && other.ref.scene === ref.scene,
        );
        listener.serving = true;
        if (before) {
          before.serving = false;
          today();
        }
        if (listener.early) this.accept(listener, listener.early);
        listener.early = null;
      },
      close: () => {
        if (!all.delete(listener)) return;
        if (all.size === 0 && this.listeners.get(ref.device) === all)
          this.listeners.delete(ref.device);
        if (listener.serving) today();
      },
    };
  }

  /** The device left the config. @param {string} device */
  drop(device) {
    this.entries.get(device)?.wake?.abort();
    this.entries.delete(device);
  }

  stop() {
    this.stopped = true;
    for (const device of [...this.entries.keys()]) this.drop(device);
  }
}
