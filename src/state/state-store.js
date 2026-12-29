/**
 * State store: desired and effective state of every device, with sources.
 *
 * The single place that answers "what is showing and why". It combines
 *   runtime config (the device entries as they run, with their output)
 *   +  overlay service (scene layers, suppressions, retained controls)
 *   +  scene registry (can this scene run here?)
 * through state/precedence.js into a DesiredState per device, and takes what
 * the render side reports (EffectiveState, DeviceHealth). Nothing else in the
 * process keeps its own copy of "the current scene" (matrix A-082: one writer).
 *
 * The device list is the effective one: config.json devices in file order,
 * then devices that exist only in the blob overlay (origin "blob").
 *
 * Commands are applied per device, one at a time per device, and never wait
 * for another device (a slow or offline display cannot hold up the others).
 * Each command answers with the applied DeviceView.
 *
 * Events (EventEmitter):
 *  - "desired"        ({name, desired, previous, changed: string[]})  scene, mode or brightness changed: the scheduler applies it to that device only
 *  - "device"         (DeviceView)       any visible change; rev already increased
 *  - "device-added"   (DeviceView)
 *  - "device-removed" ({name, incarnation})   incarnation: the one that left
 *  - "retry"          ({name})   explicit user wake-up, consumed by Scheduler
 *  - "history"        ({name})   another day, or its data changed: the scheduler has the display drawn again, also while it is paused
 *
 * Incarnations. Every device that enters the effective config has an
 * incarnation (RuntimeConfig.incarnationOf): a device that leaves and comes
 * back under the same name is another one, and counts its `rev` from 1
 * again. The store takes the number when the device is added, puts it into
 * every DeviceView, and names it in "device-removed" when that device
 * leaves. With that a page can tell the views of two devices of one name
 * apart, also when it was disconnected while one left and the other came
 * (web/js/ordering.js).
 * Changes of the device entry itself (address, output, minFrameMs, …) reach
 * the scheduler through the runtime config's "changed" event with its diff.
 *
 * The saved choice. What config.json holds as a device's `scene` reaches the
 * store as `runtime.device(name).savedScene` (types.js EffectiveDevice): at
 * start(), so a process that starts with a saved scene shows it, and with
 * every runtime "changed" event whose diff names `savedScene` for a device,
 * so an edit of config.json from outside that changes nothing but a scene
 * is followed. A choice made in this process and saved is the same value
 * arriving that way; it changes nothing, because the store applied it
 * already. The store never reads the config store for a device.
 *
 * Order (core/ordering.js).
 *  - runtime "changed": applied only when `effective.rev` is higher than
 *    the one the store holds.
 *  - overlay "changed" and registry "changed" say "compute again": the store
 *    reads the overlay service and the registry as they are then.
 *  - overlay "suppression": removes exactly the generation it names from
 *    config.json; a suppression of a newer generation in the same layer
 *    stays.
 *  - reports of the render side carry the token of the device runtime that
 *    made them. The scheduler hands out a new token whenever it builds a
 *    runtime; a report with an older token is dropped (reportEffective).
 *  - commands of one device run one at a time, in the order they arrived.
 *
 * Output. The store does not decide whether a device is driven. It shows the
 * decision of the one output policy (`runtime.device(name).output`), with the
 * reason in `desired.outputProblem`, and it acts on it: for a device in
 * shadow no clear and no control is published.
 *
 * Persistence: the store saves through the config store only.
 *  - A choice is saved in the same atomic write as the suppressions it
 *    creates (overlay service, planSupersede). When the overlay service
 *    reports that a suppression ended, the store removes it from config.json.
 *  - A device that exists only in the blob has no entry to save into. Its
 *    scene choice is applied and answered with persisted false, reason
 *    "overlay_only_device"; settings and device fields cannot be saved for
 *    it. Nothing is adopted on the side. adoptDevice() is the one, explicit
 *    way into the file (A-151, and the approved rule "Save never promotes
 *    overlays").
 *  - Mode and brightness override live on the broker as retained controls
 *    (overlay service); here when no commands go over MQTT, or it is not
 *    configured at all (a stop and a pause over a restart: kept-modes.js),
 *    and, in memory only, for a device in shadow.
 *
 *  - The hours a display is on (`screenTimes`) are read from the clock and
 *    never saved as a mode: outside them the desired mode is "stop" with the
 *    source "times", unless the user stopped the display anyway, or turned
 *    it on by hand for the rest of the dark hours (screen-times.js, PIXD-221).
 *  - A past day chosen for a scene that has them is in memory only, and
 *    passes (scene-history.js, PIXD-206).
 *
 * Owner: core/state worker.
 */

import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { HttpError } from "../core/errors.js";
import { commandLane } from "../core/commands.js";
import { apply, decideStamp, drop } from "../core/ordering.js";
import { NotImplementedError } from "../core/todo.js";
import { freeze } from "../core/values.js";
import { resolveScene } from "./precedence.js";
import { SceneHistory } from "./scene-history.js";
import { ScreenTimes } from "./screen-times.js";

/** @typedef {import("../types.js").DeviceState} DeviceState */
/** @typedef {import("../types.js").DeviceView} DeviceView */
/** @typedef {import("../types.js").DeviceHealth} DeviceHealth */
/** @typedef {import("../types.js").EffectiveState} EffectiveState */
/** @typedef {import("../types.js").PlaybackMode} PlaybackMode */
/** @typedef {{device: string, layer: import("../types.js").SceneLayer, generation: number}} SuppressionEvent */
/** A command as it came in. @typedef {{at: number, incarnation: number, output: import("../types.js").OutputMode}} Given */

/**
 * @typedef {object} StateStoreDeps
 * @property {import("../config/config-store.js").ConfigStore} config for writes; reads go through `runtime`
 * @property {import("./runtime-config.js").RuntimeConfig} runtime
 * @property {import("../overlay/overlay-service.js").OverlayService} overlays
 * @property {import("../scenes/scene-registry.js").SceneRegistry} scenes
 * @property {import("../types.js").Factories["sizeOf"]} sizeOf pixel size per device type
 * @property {import("../types.js").Epoch} epoch stamped into every view
 * @property {import("../types.js").Clock} clock
 * @property {import("../types.js").Logger} logger
 * @property {import("./kept-modes.js").KeptModes|null} [kept] what holds a stop over a restart where no broker does
 */

export class StateStore extends EventEmitter {
  /** @param {StateStoreDeps} deps */
  constructor(deps) {
    super();
    this.deps = deps;
    this.active = false;
    /** The displays were known once, from a valid config.json. */
    this.known = false;
    this.runtimeRev = 0;
    /** @type {Map<string, DeviceState>} */
    this.states = new Map();
    /** @type {Map<string, number>} Visible count belongs to the device revision. */
    this.settingOverlayCounts = new Map();
    /** @type {Map<string, import("../types.js").SceneChoice>} */
    this.choices = new Map();
    /** @type {Map<string, {mode?: PlaybackMode, brightness?: number|null, at: string}>} */
    this.localControls = new Map();
    /** @type {Map<string, number>} */
    this.tokens = new Map();
    /** @type {Map<string, ReturnType<typeof commandLane>>} */
    this.queues = new Map();
    /** @type {Array<() => void>} */
    this.unwire = [];
    this.ended = false;
    this.history = new SceneHistory({
      clock: deps.clock,
      changed: (name) => this.compute(name),
    });
    this.screenTimes = new ScreenTimes({
      clock: deps.clock,
      changed: (name) => this.compute(name),
    });
    /** @type {SuppressionEvent[]} Authoritative retirements can precede state.start. */
    this.earlySuppressions = [];
    /**
     * Retirements that came while config.json was invalid (PIXD-95 item 5),
     * by "<device>/<layer>/<generation>": done in the device's lane once the
     * file is valid again, so a stale saved suppression does not outlive them.
     *
     * @type {Map<string, SuppressionEvent>}
     */
    this.heldRetires = new Map();
    /**
     * Retirements an explicit write removed from config.json itself, before
     * it was sent (PIXD-95 item 1, writeSceneOverlay), by
     * "<device>/<layer>/<generation>": their queued retire has nothing left
     * to do and writes nothing.
     *
     * @type {Set<string>}
     */
    this.removedRetires = new Set();
    /**
     * Retirements queued in their device's lane and not done yet, by
     * "<device>/<layer>/<generation>" (PIXD-95 item 1): known the moment
     * the overlay service reports them, so an explicit write queued ahead
     * of one in the same lane finishes it first, or refuses.
     *
     * @type {Map<string, SuppressionEvent>}
     */
    this.queuedRetires = new Map();
    /** @param {SuppressionEvent} event */
    const suppression = (event) => this.retireSuppression(event);
    this.deps.overlays.on("suppression", suppression);
    this.unwire.push(() => this.deps.overlays.off("suppression", suppression));
  }

  /**
   * Build the first state from the effective config (devices, their saved
   * choice and their output) and the overlays known so far, then follow
   * runtime "changed", overlay "changed" and "suppression", and registry
   * "changed".
   */
  start() {
    if (this.active || this.ended) return;
    this.active = true;
    /** @param {{effective: import("../types.js").EffectiveConfig}} event */
    const runtimeChanged = ({ effective }) => {
      if (
        !this.active ||
        decideStamp(
          { source: this.deps.epoch, position: this.runtimeRev },
          { source: this.deps.epoch, position: effective.rev },
        ).action !== "apply"
      )
        return;
      this.runtimeRev = effective.rev;
      this.sync();
    };
    /** @param {{devices: string[]}} event */
    const overlayChanged = ({ devices }) => {
      if (!this.active) return;
      for (const name of devices) this.compute(name);
    };
    // Whoever stops a display that was turned on by hand: a later play from
    // elsewhere does not bring it back in the dark hours (PIXD-221).
    // One the broker tells from its store may be older than a play still on
    // its way here, which then stands (PIXD-223).
    /** @param {{device: string, replay: boolean}} event */
    const stoppedOutside = ({ device, replay }) => {
      if (this.active && this.screenTimes.release(device, { sure: replay }))
        this.compute(device);
    };
    const registryChanged = () => {
      if (!this.active) return;
      for (const name of this.states.keys()) this.compute(name);
    };
    /** @param {{valid: boolean}} file */
    const fileChanged = (file) => {
      if (!this.active || !file.valid) return;
      this.replayRetires();
      // Valid for the first time, and as empty as what was assumed until then: nothing else would tell.
      this.firstKnown();
    };
    this.deps.runtime.on("changed", runtimeChanged);
    this.deps.overlays.on("changed", overlayChanged);
    this.deps.overlays.on("stop", stoppedOutside);
    this.deps.scenes.on("changed", registryChanged);
    this.deps.config.on("file", fileChanged);
    this.unwire.push(
      () => this.deps.runtime.off("changed", runtimeChanged),
      () => this.deps.overlays.off("changed", overlayChanged),
      () => this.deps.overlays.off("stop", stoppedOutside),
      () => this.deps.scenes.off("changed", registryChanged),
      () => this.deps.config.off("file", fileChanged),
    );
    runtimeChanged({ effective: this.deps.runtime.get() });
    for (const event of this.earlySuppressions.splice(0))
      this.retireSuppression(event);
  }

  stop() {
    this.active = false;
    this.ended = true;
    this.history.stop();
    this.screenTimes.stop();
    this.earlySuppressions.length = 0;
    this.heldRetires.clear();
    this.removedRetires.clear();
    this.queuedRetires.clear();
    this.tokens.clear();
    for (const lane of this.queues.values()) lane.close();
    for (const off of this.unwire.splice(0)) off();
  }

  /** @param {SuppressionEvent} event */
  retireSuppression(event) {
    if (this.ended) return;
    if (!this.active) {
      this.earlySuppressions.push({ ...event });
      return;
    }
    const { device, layer, generation } = event;
    if (!this.states.has(device)) return;
    const key = `${device}/${layer}/${generation}`;
    // Known from now on (PIXD-95 item 1): an explicit write of the device
    // that runs before this retirement does finishes it first, or refuses.
    this.queuedRetires.set(key, event);
    void this.command(device, async () => {
      if (this.removedRetires.delete(key)) return;
      if (this.require(device).runtime.origin !== "config") return;
      // Kept, and done once the file is valid again (PIXD-95 item 5): also
      // when the file turns out invalid only at the write's own read.
      const hold = () => this.heldRetires.set(key, event);
      if (!this.deps.config.file().valid) return hold();
      try {
        await this.removeSaved(device, layer, generation);
      } catch (error) {
        hold();
        if (error instanceof HttpError && error.code === "config_invalid")
          return;
        // Kept as well (PIXD-95 item 1): an explicit write of the device
        // finishes it first, or is refused (writeSceneOverlay).
        throw error;
      }
    })
      .catch((error) =>
        this.deps.logger.error(
          "[State] Cannot retire saved suppression",
          error,
        ),
      )
      .finally(() => {
        if (this.queuedRetires.get(key) === event) this.queuedRetires.delete(key);
      });
  }

  /**
   * Remove exactly this generation of a saved suppression from config.json;
   * a newer one in the layer stays. Runs in the device's lane.
   *
   * @param {string} device
   * @param {import("../types.js").SceneLayer} layer
   * @param {number} generation
   * @returns {Promise<void>}
   * @throws {import("../core/errors.js").HttpError} 409 config_invalid
   */
  async removeSaved(device, layer, generation) {
    await this.deps.config.updateDevice(device, (raw) => {
      const saved =
        /** @type {import("../types.js").DeviceConfig["supersedes"]} */ (
          raw.supersedes
        );
      if (saved?.[layer]?.generation !== generation) return;
      delete saved[layer];
      if (Object.keys(saved).length === 0) delete raw.supersedes;
    });
  }

  /**
   * PIXD-95 item 1: write a scene, or a clear, to a device's granular
   * overlay topic through the API (v1 POST /api/overlay, v2 DELETE of
   * device-scene:<name>). It runs in the device's lane, like its choices, so
   * it is ordered against them (overlay/scene-layers.js X2): admitted, the
   * choice's suppression it retires removed from config.json, then sent.
   * Nothing is sent when that removal cannot be made durable (fail closed).
   *
   * @param {string} name
   * @param {string|null} scene null clears
   * @returns {Promise<import("../mqtt/mqtt-gateway.js").PublishResult>}
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device, 409 config_invalid (a saved suppression would be retired while config.json cannot be written), and what OverlayService.admitExplicit and sendExplicit throw
   */
  async writeSceneOverlay(name, scene) {
    return this.command(name, async () => {
      const { incarnation } = this.require(name);
      const saved = this.require(name).runtime.origin === "config";
      // A retirement of this device that is not written yet, held or still
      // queued behind this command, is finished first: a suppression that is
      // gone from memory must not come back from config.json after a
      // restart and clear this write.
      // Until none is left: one may arrive while another is written. The
      // last check and the admission below run without an await between.
      for (;;) {
        if (!saved) break;
        const next = [...this.heldRetires, ...this.queuedRetires].find(
          ([, event]) => event.device === name,
        );
        if (!next) break;
        const [key, event] = next;
        if (!this.deps.config.file().valid)
          throw new HttpError(
            409,
            "config_invalid",
            "Repair config.json first: a scene choice this overlay replaced is still in it",
          );
        await this.removeSaved(name, event.layer, event.generation);
        this.heldRetires.delete(key);
        if (this.queuedRetires.delete(key)) this.removedRetires.add(key);
        this.stillCurrent(name, incarnation);
      }
      const pending = skeletonRead(
        () => this.deps.overlays.suppressions(name).granular,
        null,
      );
      if (
        saved &&
        pending &&
        !pending.confirmed &&
        !this.deps.config.file().valid
      )
        throw new HttpError(
          409,
          "config_invalid",
          "Repair config.json first: the scene choice this overlay replaces cannot be removed from it",
        );
      const ticket = this.deps.overlays.admitExplicit(name, scene ?? "");
      try {
        if (saved && ticket.retired !== null) {
          const key = `${name}/granular/${ticket.retired}`;
          await this.removeSaved(name, "granular", ticket.retired);
          if (this.queuedRetires.delete(key)) this.removedRetires.add(key);
        }
        // The device may have been replaced while the file was written: the
        // write is for the device it was admitted for (incarnation).
        this.stillCurrent(name, incarnation);
      } catch (error) {
        this.deps.overlays.withdrawExplicit(ticket);
        throw error;
      }
      return this.deps.overlays.sendExplicit(ticket);
    });
  }

  /** The retirements that waited for a valid config.json (PIXD-95 item 5), each in its device's lane. */
  replayRetires() {
    const events = [...this.heldRetires.values()];
    this.heldRetires.clear();
    for (const event of events) this.retireSuppression(event);
  }

  /** @returns {DeviceState[]} config order, then blob-only devices */
  list() {
    return this.deps.runtime.get().devices.flatMap((device) => {
      const state = this.states.get(device.name);
      return state ? [state] : [];
    });
  }

  /**
   * @param {string} name
   * @returns {DeviceState|undefined}
   */
  get(name) {
    return this.states.get(name);
  }

  /** @returns {DeviceView[]} config order, then blob-only devices */
  views() {
    return this.list().map((state) => this.view(state.name));
  }

  /** @param {string} name @returns {boolean} the store holds the device (it runs, from config.json or the blob) */
  has(name) {
    return this.states.has(name);
  }

  /**
   * @param {string} name
   * @returns {DeviceView}
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device
   */
  view(name) {
    const state = this.require(name);
    const device = state.runtime;
    return freeze({
      name,
      epoch: this.deps.epoch,
      incarnation: state.incarnation,
      rev: state.rev,
      displayName: device.displayName,
      room: device.room ?? "",
      comment: device.comment,
      type: device.type,
      origin: device.origin,
      size: this.deps.sizeOf(device.type),
      desired: state.desired,
      effective: state.effective,
      health: state.health,
      preview: device.preview,
      facts: {
        minFrameMs: device.minFrameMs,
        powerCyclePlugTopic: device.powerCyclePlugin?.topic ?? null,
      },
      blobKeys: device.blobKeys,
      settingOverlayCount: this.settingOverlayCounts.get(name) ?? 0,
      history: state.history,
      screenTimes: state.screenTimes,
      pending: null,
    });
  }

  /**
   * The running config in v1's shape (RuntimeConfig.toV1 with the scenes in
   * effect): what GET /api/config answers and what the status publisher puts
   * on <statusBase>/config/effective. Callers do not rebuild it.
   *
   * @returns {Record<string, unknown>}
   */
  runningConfigV1() {
    return this.deps.runtime.toV1(
      (name) => this.states.get(name)?.desired.scene.scene ?? null,
    );
  }

  // -------------------------------------------------------------------------
  // Commands (UI and API). All answer with the applied view.
  // -------------------------------------------------------------------------

  /**
   * The user chooses a scene: the display switches now, the choice is saved
   * together with the suppressions of both scene layers, and for a driven
   * device the stored scene overlays are cleared on the broker (PIXD-75).
   *
   * Not saved, but still switched (`persisted` false, A-150):
   *  - config.json on disk is invalid (reason "config_invalid"): the
   *    suppressions then live in memory only, like the choice
   *  - the device exists only in the blob overlay (reason "overlay_only_device")
   * The scene must be registered, a built-in mode of the device type, or null
   * (A-BUG-19: v1 accepted any string).
   *
   * @param {string} name
   * @param {string|null} scene
   * @returns {Promise<{view: DeviceView, persisted: boolean, notSavedReason: import("../types.js").SceneChoice["notSavedReason"]}>}
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device, 400 unknown_scene
   */
  async chooseScene(name, scene) {
    return this.command(name, () => this.chooseSceneNow(name, scene));
  }

  /** @param {string} name @param {string|null} scene @returns {Promise<{view: DeviceView, persisted: boolean, notSavedReason: import("../types.js").SceneChoice["notSavedReason"]}>} */
  async chooseSceneNow(name, scene) {
    const state = this.require(name);
    if (
      scene !== null &&
      (typeof scene !== "string" || this.check(scene, state.type) !== null)
    )
      throw new HttpError(400, "unknown_scene", `Scene cannot run: ${scene}`);
    const at = new Date(this.deps.clock.now()).toISOString();
    const plan = skeletonRead(
      () => this.deps.overlays.planSupersede(name, at),
      {
        device: name,
        generation: 1,
        at,
        connection: -1,
        heardGranular: 0,
        heardBlob: 0,
        replaysGranular: 0,
        driveStarts: 0,
        granular: null,
        blob: null,
      },
    );
    const notSavedReason =
      state.runtime.origin === "blob"
        ? "overlay_only_device"
        : !this.deps.config.file().valid
          ? "config_invalid"
          : null;
    const persisted = notSavedReason === null;
    if (persisted)
      await this.deps.config.updateDevice(name, (raw) => {
        // What the plan can still take when the file is written (PIXD-91):
        // a layer that heard something before this write never reaches it.
        const kept = skeletonRead(
          () => this.deps.overlays.takeable(plan),
          plan,
        );
        raw.scene = scene;
        delete raw.scenes;
        raw.supersedes = {
          ...(kept.granular ? { granular: kept.granular } : {}),
          ...(kept.blob ? { blob: kept.blob } : {}),
        };
      });
    this.stillCurrent(name, state.incarnation);
    this.choices.set(name, {
      scene,
      chosenAt: at,
      persisted,
      notSavedReason,
      overridden: false,
    });
    // The plan crosses the saved-write await: a reconnect or an output change
    // in between is settled when it takes effect (scene-layers.js choice,
    // PIXD-91).
    skeletonRead(() => this.deps.overlays.applySupersede(plan), {
      superseded: [],
      clearPending: false,
    });
    this.compute(name);
    return { view: this.view(name), persisted, notSavedReason };
  }

  /**
   * Adopt a device that exists only in the blob overlay: write an entry with
   * its name, type and address as they run, plus the scene choice made for it
   * in this process if there is one, in one atomic write. Nothing else of the
   * blob entry is copied; its other keys stay overlay values. Afterwards the
   * device has origin "config" and saves like any other.
   *
   * @param {string} name
   * @returns {Promise<DeviceView>}
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device, 409 not_overlay_only (the device is in config.json already), 409 device_held (its address rests on a blob not delivered again since the reconnect), 409 config_invalid
   */
  async adoptDevice(name) {
    return this.command(name, async () => {
      const state = this.require(name);
      if (state.runtime.origin !== "blob")
        throw new HttpError(409, "not_overlay_only", "Device is already saved");
      // Its address must be confirmed (PIXD-108 LOW-1): not one that rests
      // on an overlay this connection has not delivered again. Asked of the
      // overlays as they are (the runtime config follows them with a short
      // delay), here and again inside the write, right before the entry is
      // added: the hold can begin while the file is read.
      const address = state.runtime.address;
      const admit = () => {
        // The runtime's own merge on the overlays as they are now: the same
        // entry, address and hold the effective config gets after its delay.
        const live = this.deps.runtime.peek(name);
        if (
          this.deps.runtime.device(name)?.held ||
          !live ||
          live.origin !== "blob" ||
          live.held ||
          live.address !== address
        )
          throw new HttpError(
            409,
            "device_held",
            "This display's address rests on the MQTT config overlay, which has not been delivered again since the reconnect, or is changing; add it once it is confirmed",
          );
      };
      admit();
      const choice = this.choices.get(name);
      const supersedes = skeletonRead(
        () => this.deps.overlays.suppressions(name),
        { granular: null, blob: null },
      );
      /** @type {import("../types.js").DeviceConfig["supersedes"]} */
      const savedSuppressions = {};
      for (const layer of /** @type {const} */ (["granular", "blob"])) {
        const active = supersedes[layer];
        if (!active || active.confirmed) continue;
        const { generation, at, value, alsoStale, output } = active;
        savedSuppressions[layer] = { generation, at, value, alsoStale, output };
      }
      await this.deps.config.adoptDevice(
        { name, type: state.type, ip: address },
        choice
          ? {
              scene: choice.scene,
              supersedes: savedSuppressions,
            }
          : undefined,
        admit,
      );
      this.stillCurrent(name, state.incarnation);
      if (choice)
        this.choices.set(name, {
          ...choice,
          persisted: true,
          notSavedReason: null,
        });
      this.compute(name);
      return this.view(name);
    });
  }

  /**
   * "Return to <your choice>", "Restore": clear the scene overlay of a device.
   *
   * @param {string} name
   * @returns {Promise<DeviceView>}
   * @throws {import("../core/errors.js").HttpError} 503 mqtt_offline: clearing an overlay needs MQTT; 409 shadow_output
   */
  async clearSceneOverlay(name) {
    return this.command(name, async () => {
      const state = this.require(name);
      if (state.runtime.output.mode !== "drive")
        throw new HttpError(
          409,
          "shadow_output",
          "This device is in shadow output",
        );
      if (this.deps.overlays.deps.mqtt?.status().state !== "connected")
        throw new HttpError(503, "mqtt_offline", "MQTT is offline");
      // Returning one device to its choice uses the same durable plan as a
      // choice. Clearing the blob topic would erase every device's fields.
      return (await this.chooseSceneNow(name, state.desired.choice.scene)).view;
    });
  }

  /**
   * When, and to which life of the display, a command is given: it may wait
   * for its turn, and the display may be another one by then. One that is not
   * there gets nothing, also when it is set up in the meantime.
   *
   * @param {string} name
   * @returns {Given}
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device
   */
  given(name) {
    const { incarnation, runtime } = this.require(name);
    return { at: this.deps.clock.now(), incarnation, output: runtime.output.mode };
  }

  /**
   * As given(), for a command that says only in its body which display it is
   * for: called when it comes in, asked for the display once that is known.
   *
   * @returns {(name: string) => Given}
   */
  givenToOne() {
    const all = new Map([...this.states.keys()].map((name) => [name, this.given(name)]));
    return (name) => all.get(name) ?? unknownDevice(name);
  }

  /**
   * @param {string} name @param {Given} given
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device, 409 device_replaced
   */
  stillGiven(name, { incarnation }) {
    this.stillCurrent(name, incarnation);
  }

  /**
   * A mode is for the display or for its preview, as it was when it was given.
   *
   * @param {string} name @param {Given} given
   * @throws {import("../core/errors.js").HttpError} as stillGiven(), 409 output_changed
   */
  sameOutput(name, given) {
    this.stillGiven(name, given);
    if (this.require(name).runtime.output.mode !== given.output)
      throw new HttpError(
        409,
        "output_changed",
        "The display was changed between preview only and driven meanwhile",
      );
  }

  /**
   * A mode command in the order it was given: what it means for a display
   * outside its screen times (PIXD-221) is settled here, before it waits for
   * its turn. The answer goes to setMode().
   *
   * @param {string} name
   * @param {PlaybackMode} mode
   * @param {Given} [given] given() when the command came in, when that was earlier than this call: its minute counts, in the hours that are set by now
   * @returns {import("./screen-times.js").Press|null}
   */
  pressMode(name, mode, given = this.given(name)) {
    this.sameOutput(name, given);
    const press = this.screenTimes.press(name, mode !== "stop", given.at);
    if (!press || press.hand) return press;
    this.compute(name);
    return { ...press, view: this.view(name) };
  }

  /**
   * Play, pause, stop. Applied in-process at once and, for a driven device,
   * published as the retained control (A-152). Sending play while playing
   * asks for a re-init, as in v1 (B-040). Outside the display's screen times
   * play and pause turn it on until they say "on" anyway; stop then only
   * makes it dark again, and nothing is published (PIXD-221).
   *
   * @param {string} name
   * @param {PlaybackMode} mode
   * @param {import("./screen-times.js").Press|null} [press] pressMode() when the command was given, when that was earlier than this call
   * @param {Given} [given] as for pressMode()
   * @returns {Promise<DeviceView>}
   * @throws {import("../core/errors.js").HttpError} 400 invalid_mode, 404 unknown_device, 503 mqtt_offline while a configured broker is not connected
   */
  async setMode(name, mode, press = this.pressMode(name, mode), given = this.given(name)) {
    // Outside its screen times (PIXD-221) a stop only makes the display dark
    // again: kept as a stop, it would hold it dark in the morning as well.
    // pressMode() did that already, so nothing refuses it now, not even that
    // the display is gone, or another one has its name.
    if (press?.view) {
      // Not kept itself; but it may end a play whose write failed.
      if (given.output === "drive") await this.deps.kept?.flush();
      return this.states.get(name)?.incarnation === given.incarnation ? this.view(name) : press.view;
    }
    return this.command(name, async () => {
      this.sameOutput(name, given);
      if (!["play", "pause", "stop"].includes(mode))
        throw new HttpError(
          400,
          "invalid_mode",
          "Expected play, pause or stop",
        );
      const state = this.require(name);
      const at = new Date(this.deps.clock.now()).toISOString();
      const repeatedPlay =
        mode === "play" && state.desired.mode.value === "play";
      await this.deps.overlays.publishControl(name, { mode });
      this.stillCurrent(name, state.incarnation);
      if (
        state.runtime.output.mode === "shadow" ||
        !this.deps.overlays.deps.mqtt
      )
        this.localControls.set(name, {
          ...this.localControls.get(name),
          mode,
          at,
        });
      if (press?.hand) press.hand.sure = true;
      this.compute(name);
      if (repeatedPlay)
        this.emit("desired", {
          name,
          desired: this.require(name).desired,
          previous: state.desired,
          changed: ["mode"],
        });
      if (state.runtime.output.mode === "drive") {
        const { type, address } = this.require(name).runtime;
        await this.deps.kept?.set(
          name,
          mode === "play" ? null : { mode, since: at, type, address },
        );
      }
      this.stillCurrent(name, state.incarnation);
      return this.view(name);
    });
  }

  /**
   * get(), for something that is built on it: with screen times as the clock
   * is now, as it may have jumped since the last look (PIXD-223).
   *
   * @param {string} name
   * @returns {DeviceState|undefined}
   */
  getNow(name) {
    if (this.states.get(name)?.runtime.screenTimes) this.compute(name);
    return this.get(name);
  }

  /** What was kept for it, when pixdcon begins to drive the display. @param {import("../types.js").EffectiveDevice} device */
  restoreMode(device) {
    const kept = this.deps.kept?.of(device);
    if (kept) this.localControls.set(device.name, { mode: kept.mode, at: kept.since });
  }

  /**
   * Brightness override in percent, or null for "the scene decides".
   * On clear, the level the scene last asked for is applied again (S-12).
   *
   * @param {string} name
   * @param {number|null} percent 1 to 100
   * @returns {Promise<DeviceView>}
   * @throws {import("../core/errors.js").HttpError} 400 invalid_brightness, 404 unknown_device, 503 mqtt_offline
   */
  async setBrightness(name, percent) {
    return this.command(name, async () => {
      if (
        percent !== null &&
        (typeof percent !== "number" ||
          !Number.isFinite(percent) ||
          percent < 1 ||
          percent > 100)
      )
        throw new HttpError(
          400,
          "invalid_brightness",
          "Expected brightness from 1 to 100, or null",
        );
      const state = this.require(name);
      await this.deps.overlays.publishControl(name, { brightness: percent });
      this.stillCurrent(name, state.incarnation);
      if (
        state.runtime.output.mode === "shadow" ||
        !this.deps.overlays.deps.mqtt
      )
        this.localControls.set(name, {
          ...this.localControls.get(name),
          brightness: percent,
          at: new Date(this.deps.clock.now()).toISOString(),
        });
      this.compute(name);
      return this.view(name);
    });
  }

  /**
   * Show a past day on the display, or today again. In memory only; it goes
   * back to today by itself (scene-history.js, PIXD-206).
   *
   * @param {string} name
   * @param {unknown} day "YYYY-MM-DD", or null for today
   * @returns {Promise<DeviceView>}
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device, 400 invalid_day, 409 no_history
   */
  async setHistory(name, day) {
    return this.command(name, async () => {
      // As it is now: the choice may have run out this very moment.
      this.compute(name);
      this.history.choose(name, day);
      this.compute(name);
      return this.view(name);
    });
  }

  /**
   * "Retry now" in the recovery dialog: wake the loop and re-initialise the display.
   *
   * @param {string} name
   * @returns {Promise<DeviceView>}
   */
  async retry(name) {
    return this.command(name, async () => {
      this.emit("retry", { name });
      return this.view(name);
    });
  }

  // -------------------------------------------------------------------------
  // Reports from the render side
  // -------------------------------------------------------------------------

  /**
   * @param {string} name
   * @param {Partial<EffectiveState>} patch
   * @param {number} token token of the device runtime that reports (Scheduler); a report of a runtime that was replaced is dropped
   * @returns {import("../core/ordering.js").Decision}
   */
  reportEffective(name, patch, token) {
    const decision = decideStamp(
      { source: this.active ? (this.tokens.get(name) ?? null) : null },
      { source: token },
    );
    if (decision.action !== "apply") return decision;
    const state = this.states.get(name);
    if (!state) return drop("unknown_device");
    this.put({ ...state, effective: { ...state.effective, ...patch } });
    return apply();
  }

  /**
   * A device runtime was built: from now on only reports with this token
   * count for the device.
   *
   * @param {string} name
   * @param {number} token higher than every token before it
   */
  runtimeStarted(name, token) {
    if (
      !this.active ||
      !this.states.has(name) ||
      decideStamp(
        { source: name, position: this.tokens.get(name) ?? -1 },
        { source: name, position: token },
      ).action !== "apply"
    )
      return;
    this.tokens.set(name, token);
    // Another display instance begins with today.
    this.history.back(name);
  }

  /**
   * @param {string} name
   * @param {DeviceHealth} health
   */
  reportHealth(name, health) {
    if (!this.active || !this.states.has(name)) return;
    this.put({ ...this.require(name), health: structuredClone(health) });
  }

  /** @param {string} name @returns {DeviceState} */
  require(name) {
    return this.states.get(name) ?? unknownDevice(name);
  }

  /** @param {string} name @param {number} incarnation */
  stillCurrent(name, incarnation) {
    if (
      !this.active ||
      decideStamp(
        { source: this.require(name).incarnation },
        { source: incarnation },
      ).action !== "apply"
    )
      throw new HttpError(
        409,
        "device_replaced",
        `Device was replaced: ${name}`,
      );
  }

  /** @template T @param {string} name @param {() => Promise<T>} work @returns {Promise<T>} */
  command(name, work) {
    const incarnation = this.require(name).incarnation;
    const lane = this.queues.get(name) ?? commandLane();
    this.queues.set(name, lane);
    return lane.run(() => {
      this.stillCurrent(name, incarnation);
      return work();
    });
  }

  sync() {
    const devices = this.deps.runtime.get().devices;
    const names = new Set(devices.map((device) => device.name));
    for (const [name, old] of this.states) {
      if (
        names.has(name) &&
        this.deps.runtime.incarnationOf(name) === old.incarnation
      )
        continue;
      this.states.delete(name);
      this.settingOverlayCounts.delete(name);
      this.choices.delete(name);
      this.localControls.delete(name);
      // Set up anew, or gone: what was stopped is not this display.
      void this.deps.kept?.set(name, null);
      this.tokens.delete(name);
      this.history.drop(name);
      this.screenTimes.drop(name);
      this.emit("device-removed", { name, incarnation: old.incarnation });
    }
    for (const device of devices) {
      const old = this.states.get(device.name);
      const choice = this.choices.get(device.name);
      if (
        old &&
        device.savedScene !== old.runtime.savedScene &&
        choice?.scene !== device.savedScene
      )
        this.choices.delete(device.name);
      if (
        old?.runtime.output.mode === "shadow" &&
        device.output.mode === "drive"
      ) {
        this.localControls.delete(device.name);
        this.screenTimes.release(device.name);
      }
      // Given another address or type while pixdcon runs, it stays stopped: also after a restart.
      const kept = old && this.deps.kept?.of(old.runtime);
      if (kept && !this.deps.kept?.of(device))
        void this.deps.kept?.set(device.name, { ...kept, type: device.type, address: device.address });
      if (old?.runtime.output.mode !== "drive" && device.output.mode === "drive")
        this.restoreMode(device);
      this.compute(device.name);
    }
    this.firstKnown();
  }

  /** What was kept for displays that are not there, or are other ones, when they are known for the first time is not for one that is set up later. */
  firstKnown() {
    if (this.known || !this.deps.config.file().valid) return;
    this.known = true;
    void this.deps.kept?.only(this.deps.runtime.get().devices);
  }

  /** @param {string} scene @param {import("../types.js").DeviceType} type @returns {string|null} */
  check(scene, type) {
    return skeletonRead(
      () => this.deps.scenes.check(scene, type),
      Object.hasOwn(this.deps.runtime.scenes(), scene) ? null : "unknown scene",
    );
  }

  /**
   * The history the display can show: that of its scene, while it shows one.
   *
   * @param {import("../types.js").DesiredState} desired
   * @returns {{scene: string, first: string}|null}
   */
  historyOffered({ scene: { scene, problem }, mode, enabled }) {
    if (scene === null || problem !== null || !enabled || mode.value === "stop")
      return null;
    const history = skeletonRead(() => this.deps.scenes.historyOf(scene), null);
    return history && { scene, first: history.first };
  }

  /** @param {string} name */
  compute(name) {
    const device = this.deps.runtime.device(name);
    if (!this.active || !device) return;
    const old = this.states.get(name);
    const now = new Date(this.deps.clock.now()).toISOString();
    const since = this.deps.runtime.get().savedAt;
    const choice = this.choices.get(name);
    const layers = skeletonRead(() => this.deps.overlays.sceneInputs(name), {
      granular: null,
      blob: null,
    });
    const scene = resolveScene({
      configScene: device.savedScene,
      configSince: since,
      uiChoice: choice
        ? {
            scene: choice.scene,
            at: choice.chosenAt ?? since,
            persisted: choice.persisted,
          }
        : null,
      ...layers,
      check: (key) => this.check(key, device.type),
    });
    // Receipt time is visible on overlay records; an unchanged scene does
    // not cause a desired event or a frame restart merely by being replayed.
    if (
      old &&
      scene.scene === old.desired.scene.scene &&
      scene.source === old.desired.scene.source &&
      scene.problem === old.desired.scene.problem
    )
      scene.since = old.desired.scene.since;
    const controls = skeletonRead(() => this.deps.overlays.controls(name), {
      mode: null,
      brightness: null,
    });
    const local = this.localControls.get(name);
    const screenTimes = this.screenTimes.resolve(
      name,
      device.screenTimes ?? null,
    );
    /** @type {import("../types.js").DesiredState} */
    const desired = {
      scene,
      choice: {
        ...(choice ?? {
          scene: device.savedScene,
          persisted: true,
          notSavedReason: null,
          chosenAt: null,
        }),
        overridden: scene.source === "overlay" || scene.source === "blob",
      },
      mode: local?.mode
        ? { value: local.mode, source: "ui", since: local.at }
        : controls.mode
          ? {
              value: controls.mode.value,
              source: "mqtt",
              since: controls.mode.record.receivedAt,
            }
          : {
              value: "play",
              source: "default",
              since:
                old?.desired.mode.source === "default"
                  ? old.desired.mode.since
                  : since,
            },
      brightness:
        local && Object.hasOwn(local, "brightness")
          ? {
              override: local.brightness ?? null,
              source: "ui",
              since: local.at,
            }
          : controls.brightness
            ? {
                override: controls.brightness.percent,
                source: "mqtt",
                since: controls.brightness.record.receivedAt,
              }
            : {
                override: null,
                source: "none",
                since:
                  old?.desired.brightness.source === "none"
                    ? old.desired.brightness.since
                    : since,
              },
      address: { value: device.address, source: device.addressSource },
      enabled: device.enabled,
      held: device.held,
      enabledSource: device.enabledSource,
      output: device.output.mode,
      outputProblem:
        device.output.reason === "v1_owner"
          ? "still driven by pixdcon v1"
          : device.output.reason === "ownership_unknown"
            ? "waiting for pixdcon v1's device list"
            : device.output.reason === "force_shadow"
              ? "this instance never drives a display"
              : null,
    };
    if (screenTimes?.now === "by_hand" && desired.mode.value === "stop")
      screenTimes.now = "off";
    if (screenTimes?.now === "off" && desired.mode.value !== "stop")
      desired.mode = {
        value: "stop",
        source: "times",
        since:
          old?.desired.mode.source === "times" ? old.desired.mode.since : now,
      };
    const health = old?.health ?? {
      state:
        device.output.mode === "shadow"
          ? /** @type {const} */ ("shadow")
          : /** @type {const} */ ("starting"),
      since: now,
      lastFrameAt: null,
      lastContactAt: null,
      consecutiveErrors: 0,
      lastError: null,
      reason: /** @type {const} */ ("not_started"),
      powerCycles: {
        count: 0,
        max: device.maxPowerCycles,
        plugTopic: device.powerCyclePlugin?.topic ?? null,
      },
      apSsid: null,
    };
    this.put({
      name,
      type: device.type,
      incarnation: this.deps.runtime.incarnationOf(name) ?? 0,
      rev: old?.rev ?? 0,
      runtime: device,
      desired,
      health,
      effective: old?.effective ?? {
        scene: null,
        phase: "idle",
        showingSince: null,
        frameCount: 0,
        lastBrightness: null,
        appliedBrightness: null,
        nextRetryAt: null,
      },
      history: this.history.resolve(name, this.historyOffered(desired)),
      screenTimes,
    });
    // After the view is out: a scene may answer at once, which computes again.
    this.history.deliver(name);
  }

  /** @param {DeviceState} state */
  put(state) {
    const previous = this.states.get(state.name);
    const scene = state.desired.scene.scene;
    const count =
      scene === null
        ? 0
        : Object.keys(
            skeletonRead(
              () => this.deps.overlays.settingValues(state.name, scene),
              {},
            ),
          ).length;
    if (
      previous &&
      isDeepStrictEqual(previous, state) &&
      this.settingOverlayCounts.get(state.name) === count
    )
      return;
    this.settingOverlayCounts.set(state.name, count);
    const next = freeze({ ...state, rev: (previous?.rev ?? 0) + 1 });
    this.states.set(state.name, next);
    if (!previous) this.emit("device-added", this.view(state.name));
    this.emit("device", this.view(state.name));
    const past = previous?.history?.day ?? null;
    if (
      past !== (next.history?.day ?? null) ||
      (past !== null && previous?.history?.state !== next.history?.state)
    )
      this.emit("history", { name: state.name });
    const targets = (
      /** @type {import("../types.js").DesiredState|undefined} */ desired,
    ) => ({
      scene: [desired?.scene.scene, desired?.scene.problem],
      mode: desired?.mode.value,
      brightness: desired?.brightness.override,
      address: desired?.address.value,
      enabled: desired?.enabled,
      output: desired?.output,
    });
    const before = targets(previous?.desired),
      after = targets(next.desired);
    const changed = Object.keys(after).filter(
      (key) =>
        !isDeepStrictEqual(
          /** @type {any} */ (before)[key],
          /** @type {any} */ (after)[key],
        ),
    );
    if (changed.length)
      this.emit("desired", {
        name: state.name,
        desired: next.desired,
        previous: previous?.desired ?? null,
        changed,
      });
  }
}

/** @template T @param {() => T} read @param {T} fallback @returns {T} */
function skeletonRead(read, fallback) {
  try {
    return read();
  } catch (error) {
    if (error instanceof NotImplementedError) return fallback;
    throw error;
  }
}

/** @param {string} name @returns {never} */
function unknownDevice(name) {
  throw new HttpError(404, "unknown_device", `Unknown device: ${name}`);
}
