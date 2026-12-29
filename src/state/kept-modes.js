/**
 * A Stop or a Pause given by hand, over a restart, where no broker holds it:
 * none is configured, or no commands go over it (PIXDCON2_MQTT_CONTROL)
 * (PIXD-223): <data dir>/.pixdcon2/modes.json,
 *
 *   {"<display>": {"mode": "stop", "since": "2026-12-26T11:00:00.000Z", "type": "pixoo", "address": "192.168.1.20"}}
 *
 * Type and address say which display it was given to: another one that has the
 * name at the next start plays.
 *
 * A file of pixdcon's own and not a key of config.json: that one is also
 * edited by hand and as a whole, may be invalid for a while, and would have to
 * be written again for every Stop.
 *
 * What is set counts at once; the file follows, whole, one write at a time.
 * A write that fails is logged, and the next one brings everything. A file
 * that cannot be read is as good as none: every display plays.
 *
 * Owner: core/state worker.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createLane } from "../core/ordering.js";

/** @typedef {Pick<import("../types.js").EffectiveDevice, "name"|"type"|"address">} Display */

export class KeptModes {
  /** @param {{path: string, logger: import("../types.js").Logger}} deps */
  constructor({ path, logger }) {
    this.path = path;
    this.logger = logger;
    /** @type {Map<string, import("../types.js").KeptMode>} */
    this.modes = new Map();
    /** Changes so far, and how many of them the file has. */
    this.changes = this.written = 0;
    this.lane = createLane({
      onError: (_name, error) =>
        this.logger.warn(
          `[State] ${this.path} cannot be written, a stop will not outlast a restart: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
  }

  /** Once, before anything is set. */
  async load() {
    let text;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return;
      this.logger.warn(`[State] ${this.path} cannot be read: ${String(error)}`);
      return;
    }
    try {
      for (const [name, kept] of Object.entries(JSON.parse(text)))
        if (
          (kept?.mode === "stop" || kept?.mode === "pause") &&
          Number.isFinite(Date.parse(kept.since))
        )
          this.modes.set(name, { mode: kept.mode, since: kept.since, type: kept.type, address: kept.address });
    } catch (error) {
      this.logger.warn(`[State] ${this.path} is not read: ${String(error)}`);
    }
  }

  /** @param {string} name @returns {import("../types.js").KeptMode|null} */
  get(name) {
    return this.modes.get(name) ?? null;
  }

  /** What is kept for this very display. @param {Display|undefined} display @returns {import("../types.js").KeptMode|null} */
  of(display) {
    const kept = display && this.get(display.name);
    return kept && kept.type === display.type && kept.address === display.address ? kept : null;
  }

  /**
   * @param {string} name
   * @param {import("../types.js").KeptMode|null} kept null: the display plays
   * @returns {Promise<void>} once the file has it, or could not take it
   */
  async set(name, kept) {
    if (kept) this.modes.set(name, kept);
    else if (!this.modes.delete(name)) return this.flush();
    this.changes += 1;
    await this.write();
  }

  /** What could not be written before, if anything. */
  async flush() {
    if (this.written !== this.changes) await this.write();
  }

  /**
   * The displays there are when pixdcon knows them for the first time: what
   * was kept for another one is not for a display that is set up later.
   *
   * @param {Display[]} displays
   */
  async only(displays) {
    const gone = [...this.modes.keys()].filter((name) => !this.of(displays.find((display) => display.name === name)));
    if (!gone.length) return;
    for (const name of gone) this.modes.delete(name);
    this.changes += 1;
    await this.write();
  }

  async write() {
    await this.lane.run("write", async () => {
      const { changes } = this;
      await mkdir(dirname(this.path), { recursive: true });
      const text = `${JSON.stringify(Object.fromEntries(this.modes), null, 2)}\n`;
      await writeFile(`${this.path}.tmp`, text, { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
      this.written = changes;
    });
  }
}
