/**
 * Settings service: the values a scene sees, layer by layer.
 *
 *   schema default  <  saved in config.json  <  MQTT overlay  <  preview session
 *
 * Kept from v1 (lib/scene-settings-service.js; matrix A-083 to A-102, C-088 to C-107):
 *  - saved values live in config.json under devices[].sceneSettings[scene][key]
 *  - a value that is not valid for its field is ignored in its layer
 *  - only settings the user changed are saved ("sparse save", B-084);
 *    "Reset to default" removes the saved value (B-086)
 *  - a scene's subscribers are called only when an effective value really changed (C-103)
 *
 * New in v2 (approved spec, section 8):
 *  - Preview sessions replace v1's retained auto-overlay (B-085, S-2, C-214).
 *    A preview is a layer in this process, for one device and scene, owned by
 *    one browser page. It is never published to MQTT, so it cannot be
 *    retained. It ends on Revert, on Save, when the page leaves, and when the
 *    page's live connection is gone for longer than `previewGraceMs`.
 *  - Drafts (B-176). The page numbers its edits: every preview request
 *    carries `draft`, a counter that rises with each edit on that page for
 *    that device and scene. Save names the draft it commits. The service
 *    remembers, per page, device and scene, the highest draft it has seen,
 *    previewed or committed.
 *      preview with a draft not higher than that           → ignored, the answer shows the state as it is (a late or repeated request)
 *      Save of draft n while the held preview is draft ≤ n → the preview ends
 *      Save of draft n while the held preview is draft > n → the saved keys are stored; the newer preview stays as it is,
 *                                                            because it holds what the user typed while Save was under way
 *    So a Save can never throw away an edit made after the click, and an
 *    older preview can never come back after a Save, whatever order the
 *    requests arrive in.
 *  - Save writes the changed keys to config.json and clears the MQTT overlay
 *    of each saved key (overlay service). It never writes overlay values or
 *    untouched preview values.
 *  - The saved layer a scene sees is the one of the effective config
 *    (runtime.device(name).sceneSettings): a blob entry may replace it
 *    (A-071), and the state then says `savedFrom: "blob"`. Writes always go
 *    to config.json. A device that exists only in the blob has nothing to
 *    save into: 409 overlay_only_device until it is adopted (A-151).
 *  - Subscriptions belong to a scene instance, not to a (scene, device) pair:
 *    runtimeContext() and releaseContext() take the InstanceRef. During a hot
 *    reload the running instance and its replacement both have a context;
 *    releasing one leaves the other's subscribers in place.
 *  - Saved values reach the running scene at once; no restart (A-102).
 *  - A JSON field that does not parse is rejected by the API with the parse
 *    error; it is never stored as {} (S-5, B-090).
 *  - State is kept per device and scene in nested maps; names cannot collide
 *    (A-186, A-BUG-37).
 *
 * Order (core/ordering.js).
 *  - A preview request carries its page's session and draft number: one
 *    with a draft that is not higher than the highest seen from that page
 *    for that device and scene is dropped.
 *  - The grace time after a page's stream closed is a timer. It ends the
 *    preview, which is the conservative side (the saved values show). It is
 *    armed by `sessionConnection(session, false)`, which the live channel
 *    calls only when the page's last stream closed, and cancelled by
 *    `sessionConnection(session, true)`; a timer of an earlier disconnect
 *    that fires after the page came back ends nothing.
 *  - runtime "changed" is applied only when `effective.rev` is higher than
 *    the one held; overlay and registry "changed" say "compute again".
 *  - A setting overlay whose scene or key has no schema yet is held, and
 *    judged when the registry reports the schema.
 *
 * Events (EventEmitter): "settings" (SettingsState) for a device and scene whose state changed.
 *
 * Owner: core/state worker.
 */

import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { HttpError } from "../core/errors.js";
import { commandLane } from "../core/commands.js";
import { decideStamp } from "../core/ordering.js";
import { NotImplementedError } from "../core/todo.js";
import { freeze, object } from "../core/values.js";
import { normalizeSettingValue, resolveSetting } from "../state/precedence.js";

/** @typedef {import("../types.js").SettingsState} SettingsState */

/**
 * @typedef {object} SettingsServiceDeps
 * @property {import("../config/config-store.js").ConfigStore} config for writes
 * @property {import("../state/runtime-config.js").RuntimeConfig} runtime the saved layer as it runs, and which devices exist
 * @property {import("../overlay/overlay-service.js").OverlayService} overlays
 * @property {import("./scene-registry.js").SceneRegistry} registry
 * @property {import("../types.js").Epoch} epoch stamped into every SettingsState
 * @property {import("../types.js").Clock} clock
 * @property {import("../types.js").Logger} logger
 * @property {number} [previewGraceMs] default 5000
 */

export class SettingsService extends EventEmitter {
  /** @param {SettingsServiceDeps} deps */
  constructor(deps) {
    super();
    this.deps = deps;
    this.active = false;
    this.runtimeRev = 0;
    /** @type {Map<string, Map<string, SettingsState>>} */
    this.states = new Map();
    /** @type {Map<string, {session: string, draft: number, values: Record<string, unknown>}>} */
    this.previews = new Map();
    /** @type {Map<string, number>} */
    this.drafts = new Map();
    /** @type {Map<string, number>} */
    this.committed = new Map();
    /** @type {Map<string, ReturnType<typeof commandLane>>} */
    this.saveLanes = new Map();
    /** @type {Map<string, {ref: import("../types.js").InstanceRef, incarnation: number, callbacks: Set<(values: Record<string, unknown>) => unknown>, lane: ReturnType<typeof commandLane>}>} */
    this.contexts = new Map();
    /** @type {Map<string, AbortController>} */
    this.grace = new Map();
    /**
     * Pages that ended (PIXD-95): session → the page's draft when it left. A
     * preview of that session with that draft or older changes nothing.
     * The newest ENDED_KEPT are kept.
     *
     * @type {Map<string, number>}
     */
    this.ended = new Map();
    /** Sessions whose live connection is open (PIXD-95). @type {Set<string>} */
    this.live = new Set();
    /**
     * The highest settings revision given to any scene of a device in its
     * incarnation. A state that has no cached predecessor (a scene shown for
     * the first time, or one that went away and came back) counts on from
     * it, so a page that held an older state of that scene always takes the
     * new one (PIXD-165).
     *
     * @type {Map<string, {incarnation: number, rev: number}>}
     */
    this.revFloor = new Map();
    /**
     * Scene keys whose states were dropped because the scene left the
     * registry. When the registry names one as changed again, its state is
     * sent for every device: a page that held the old one takes it
     * (PIXD-167). Bounded by the scene keys the config names.
     *
     * @type {Set<string>}
     */
    this.removedScenes = new Set();
    /**
     * The registry "changed" handler, kept for tests.
     * @type {((event?: {keys?: string[]}) => void) | null}
     */
    this.onRegistry = null;
    /** @type {Array<() => void>} */
    this.unwire = [];
  }

  /** Follow runtime "changed", overlay "changed" and registry "changed". */
  start() {
    if (this.active) return;
    this.active = true;
    this.runtimeRev = this.deps.runtime.get().rev;
    /** @param {{effective: import("../types.js").EffectiveConfig}} event */
    const runtime = ({ effective }) => {
      if (
        !this.active ||
        decideStamp(
          { source: this.deps.epoch, position: this.runtimeRev },
          { source: this.deps.epoch, position: effective.rev },
        ).action !== "apply"
      )
        return;
      this.runtimeRev = effective.rev;
      refresh();
    };
    const overlays = () => {
      if (this.active) refresh();
    };
    // An event handler must not take the controller down (PIXD-165).
    const refresh = () => {
      try {
        this.refreshStates();
      } catch (error) {
        this.deps.logger.error("[Settings] Refreshing settings failed", error);
      }
    };
    /** @param {{keys?: string[]}} [event] */
    const registry = (event) => {
      if (!this.active) return;
      refresh();
      try {
        this.sendReturned(event?.keys ?? []);
      } catch (error) {
        this.deps.logger.error(
          "[Settings] Sending returned scenes failed",
          error,
        );
      }
    };
    this.onRegistry = registry;
    this.deps.runtime.on("changed", runtime);
    this.deps.overlays.on("changed", overlays);
    this.deps.registry.on("changed", registry);
    this.unwire.push(
      () => this.deps.runtime.off("changed", runtime),
      () => this.deps.overlays.off("changed", overlays),
      () => this.deps.registry.off("changed", registry),
    );
  }

  stop() {
    this.active = false;
    for (const off of this.unwire.splice(0)) off();
    for (const timer of this.grace.values()) timer.abort();
    this.ended.clear();
    this.live.clear();
    for (const entry of this.contexts.values()) entry.lane.close();
    for (const lane of this.saveLanes.values()) lane.close();
    this.grace.clear();
    this.previews.clear();
    this.contexts.clear();
  }

  /**
   * @param {string} device
   * @param {string} scene
   * @returns {SettingsState}
   * @throws {import("../core/errors.js").HttpError} 404 unknown_device or unknown_scene
   */
  state(device, scene) {
    const runtime = this.deps.runtime.device(device);
    if (!runtime)
      throw new HttpError(404, "unknown_device", `Unknown device: ${device}`);
    let meta;
    try {
      meta = this.deps.registry.get(scene);
    } catch (error) {
      if (!(error instanceof NotImplementedError)) throw error;
      meta = Object.hasOwn(this.deps.runtime.scenes(), scene)
        ? { settingsSchema: {} }
        : undefined;
    }
    if (!meta)
      throw new HttpError(404, "unknown_scene", `Unknown scene: ${scene}`);
    const incarnation = this.deps.runtime.incarnationOf(device) ?? 0;
    const cached = this.states.get(device)?.get(scene);
    const previous = cached?.incarnation === incarnation ? cached : undefined;
    if (cached && !previous) this.previews.delete(pair(device, scene));
    const preview = this.previews.get(pair(device, scene));
    const overlay = this.deps.overlays.settingValues(device, scene);
    const saved = Object.hasOwn(runtime.sceneSettings, scene)
      ? runtime.sceneSettings[scene]
      : {};
    const values = Object.fromEntries(
      Object.entries(meta.settingsSchema).map(([key, field]) => [
        key,
        resolveSetting(field, {
          ...(Object.hasOwn(saved, key) ? { saved: saved[key] } : {}),
          ...(Object.hasOwn(overlay, key) ? { overlay: overlay[key] } : {}),
          ...(preview && Object.hasOwn(preview.values, key)
            ? { preview: preview.values[key] }
            : {}),
        }),
      ]),
    );
    /** @type {SettingsState} */
    const next = {
      device,
      scene,
      epoch: this.deps.epoch,
      incarnation,
      rev: previous?.rev ?? this.floorOf(device, incarnation),
      schema: meta.settingsSchema,
      values,
      savedFrom: runtime.blobKeys.includes("sceneSettings") ? "blob" : "config",
      preview: preview
        ? { session: preview.session, draft: preview.draft }
        : null,
    };
    if (previous && isDeepStrictEqual(previous, next)) return previous;
    next.rev += 1;
    const frozen = freeze(next);
    if (frozen.rev > this.floorOf(device, incarnation))
      this.revFloor.set(device, { incarnation, rev: frozen.rev });
    if (!this.states.has(device)) this.states.set(device, new Map());
    this.states.get(device)?.set(scene, frozen);
    if (this.active) {
      this.emit("settings", frozen);
      if (
        !previous ||
        !isDeepStrictEqual(effectiveValues(previous), effectiveValues(frozen))
      )
        this.notify(frozen);
    }
    return frozen;
  }

  /**
   * v1 GET /api/scene-settings: {<device>: {<its current scene>: {saved, overlay, effective}}} (A-093, A-128).
   *
   * @returns {Record<string, Record<string, {saved: Record<string, unknown>, overlay: Record<string, unknown>, effective: Record<string, unknown>}>>}
   */
  toV1() {
    return Object.fromEntries(
      this.deps.runtime.get().devices.flatMap((device) => {
        const overlays = this.deps.overlays.sceneInputs(device.name);
        const scene = overlays.granular?.inEffect
          ? overlays.granular.scene
          : overlays.blob?.inEffect
            ? overlays.blob.scene
            : device.savedScene;
        if (!scene) return [];
        try {
          const state = this.state(device.name, scene);
          const saved = Object.fromEntries(
            Object.entries(state.values)
              .filter(([, field]) => Object.hasOwn(field, "saved"))
              .map(([key, field]) => [key, field.saved]),
          );
          const overlay = Object.fromEntries(
            Object.entries(state.values)
              .filter(([, field]) => Object.hasOwn(field, "overlay"))
              .map(([key, field]) => [key, field.overlay]),
          );
          return [
            [
              device.name,
              {
                [scene]: { saved, overlay, effective: effectiveValues(state) },
              },
            ],
          ];
        } catch (error) {
          if (error instanceof HttpError && error.statusCode === 404) return [];
          throw error;
        }
      }),
    );
  }

  /**
   * Save settings for one device and scene: `set` are stored, `reset` are
   * removed from the saved set. Other saved keys stay (v1's save replaced the
   * whole set, A-137, A-190). Clears the MQTT overlay of every key in `set`.
   * With `session` and `draft` it commits that draft of the page's preview
   * (see "Drafts" above): the preview ends unless it already holds a newer
   * draft.
   *
   * @param {string} device
   * @param {string} scene
   * @param {{set?: Record<string, unknown>, reset?: string[], session?: string, draft?: number}} change
   * @returns {Promise<{state: SettingsState, rejected: Record<string, string>, overlaysNotCleared: string[]}>} rejected: key → reason; nothing is saved when any key is rejected
   * @throws {import("../core/errors.js").HttpError} 404, 409 config_invalid, 409 overlay_only_device
   */
  async save(device, scene, change) {
    if (!this.active)
      throw new HttpError(503, "stopping", "Settings service is stopped");
    const incarnation = this.deps.runtime.incarnationOf(device);
    if (incarnation === undefined)
      throw new HttpError(404, "unknown_device", `Unknown device: ${device}`);
    if (change.session !== undefined || change.draft !== undefined) {
      checkDraft(change.session, change.draft);
      const key = JSON.stringify([change.session, device, scene, incarnation]);
      this.drafts.set(
        key,
        Math.max(change.draft ?? 0, this.drafts.get(key) ?? -1),
      );
    }
    const lane = this.saveLanes.get(device) ?? commandLane();
    this.saveLanes.set(device, lane);
    return lane.run(() => this.saveNow(device, scene, change, incarnation));
  }

  /** @param {string} device @param {string} scene @param {Parameters<SettingsService["save"]>[2]} change @param {number} incarnation @returns {ReturnType<SettingsService["save"]>} */
  async saveNow(device, scene, change, incarnation) {
    if (
      !this.active ||
      decideStamp(
        { source: this.deps.runtime.incarnationOf(device) ?? null },
        { source: incarnation },
      ).action !== "apply"
    )
      throw new HttpError(
        409,
        "device_replaced",
        "Device was replaced while saving",
      );
    const before = this.state(device, scene);
    const runtime = this.deps.runtime.device(device);
    if (runtime?.origin === "blob")
      throw new HttpError(
        409,
        "overlay_only_device",
        "Adopt this device before saving settings",
      );
    const checked = this.validate(before.schema, change.set ?? {});
    for (const key of change.reset ?? [])
      if (!Object.hasOwn(before.schema, key))
        checked.rejected[key] = "unknown setting";
    if (Object.keys(checked.rejected).length)
      return {
        state: before,
        rejected: checked.rejected,
        overlaysNotCleared: [],
      };
    const scoped = change.session !== undefined || change.draft !== undefined;
    let draftKey = "";
    if (scoped) {
      checkDraft(change.session, change.draft);
      draftKey = JSON.stringify([
        change.session,
        device,
        scene,
        before.incarnation,
      ]);
      if (
        decideStamp(
          {
            source: change.session ?? "",
            position: this.committed.get(draftKey) ?? -1,
          },
          { source: change.session ?? "", position: change.draft ?? 0 },
        ).action !== "apply"
      )
        return { state: before, rejected: {}, overlaysNotCleared: [] };
      this.drafts.set(
        draftKey,
        Math.max(change.draft ?? 0, this.drafts.get(draftKey) ?? -1),
      );
    }
    await this.deps.config.updateDevice(device, (raw) => {
      if (
        !this.active ||
        this.deps.runtime.incarnationOf(device) !== before.incarnation
      )
        throw new HttpError(
          409,
          "device_replaced",
          "Device was replaced while saving",
        );
      const settings = object(raw.sceneSettings) ? raw.sceneSettings : {};
      const saved = object(settings[scene]) ? { ...settings[scene] } : {};
      for (const [key, value] of Object.entries(checked.values))
        Object.defineProperty(saved, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      for (const key of change.reset ?? []) delete saved[key];
      Object.defineProperty(settings, scene, {
        value: saved,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      raw.sceneSettings = settings;
    });
    if (
      !this.active ||
      this.deps.runtime.incarnationOf(device) !== before.incarnation
    )
      throw new HttpError(
        409,
        "device_replaced",
        "Device was replaced while saving",
      );
    if (scoped)
      this.committed.set(
        draftKey,
        Math.max(change.draft ?? 0, this.committed.get(draftKey) ?? -1),
      );
    const held = this.previews.get(pair(device, scene));
    if (
      held &&
      (!scoped ||
        (held.session === change.session && held.draft <= (change.draft ?? 0)))
    )
      this.previews.delete(pair(device, scene));
    const cleared = await this.deps.overlays.clearSettings(
      device,
      scene,
      Object.keys(checked.values),
    );
    if (
      !this.active ||
      this.deps.runtime.incarnationOf(device) !== before.incarnation
    )
      throw new HttpError(
        409,
        "device_replaced",
        "Device was replaced while saving",
      );
    return {
      state: this.state(device, scene),
      rejected: {},
      overlaysNotCleared: cleared.failed,
    };
  }

  /**
   * Try values on the display without saving. Replaces the session's earlier
   * preview values for this device and scene, when `draft` is higher than
   * every draft seen from that page; otherwise nothing changes and `applied`
   * is false.
   *
   * @param {string} device
   * @param {string} scene
   * @param {{session: string, draft: number, values: Record<string, unknown>}} preview session: id chosen by the page, tied to its live connection; draft: the page's edit counter; values: only the fields the user changed
   * @returns {{state: SettingsState, rejected: Record<string, string>, applied: boolean}}
   */
  preview(device, scene, preview) {
    if (!this.active)
      throw new HttpError(503, "stopping", "Settings service is stopped");
    checkDraft(preview.session, preview.draft);
    const key = JSON.stringify([
      preview.session,
      device,
      scene,
      this.deps.runtime.incarnationOf(device),
    ]);
    const ended = this.ended.get(preview.session);
    if (
      (ended !== undefined && preview.draft <= ended) ||
      decideStamp(
        { source: preview.session, position: this.drafts.get(key) ?? -1 },
        { source: preview.session, position: preview.draft },
      ).action !== "apply"
    )
      return { state: this.state(device, scene), rejected: {}, applied: false };
    const state = this.state(device, scene);
    this.drafts.set(key, preview.draft);
    const checked = this.validate(state.schema, preview.values);
    if (Object.keys(checked.rejected).length)
      return { state, rejected: checked.rejected, applied: false };
    this.previews.set(pair(device, scene), {
      session: preview.session,
      draft: preview.draft,
      values: checked.values,
    });
    // A page without a live connection: its previews end after the grace
    // time unless one opens, also for a request that came late (PIXD-95).
    if (!this.live.has(preview.session) && !this.grace.has(preview.session))
      this.sessionConnection(preview.session, false);
    return { state: this.state(device, scene), rejected: {}, applied: true };
  }

  /**
   * End a preview: Revert, page left, or connection lost.
   *
   * With `draft` (a Revert of one device and scene, PIXD-95): the page's
   * draft when it ended the preview. A held preview of a newer draft stays,
   * so a Revert that arrives late cannot end a preview the page made after
   * it; and the draft counts as seen, so a late preview request of that
   * draft or older cannot start it again.
   *
   * @param {string} session
   * @param {{device?: string, scene?: string, draft?: number}} [scope] default: everything the session previews. `draft` without device and scene: the page left with that draft; its later preview requests of that draft or older change nothing
   * @returns {SettingsState[]} states that changed
   */
  endPreview(session, scope) {
    if (scope?.draft !== undefined && !scope.device && !scope.scene) {
      checkDraft(session, scope.draft);
      // An older end that arrives late never lowers the fence.
      const before = this.ended.get(session) ?? -1;
      this.ended.delete(session); // the newest end goes last
      this.ended.set(session, Math.max(scope.draft, before));
      for (const old of this.ended.keys()) {
        if (this.ended.size <= ENDED_KEPT) break;
        this.ended.delete(old);
      }
    }
    if (scope?.draft !== undefined && scope.device && scope.scene) {
      checkDraft(session, scope.draft);
      const seen = JSON.stringify([
        session,
        scope.device,
        scope.scene,
        this.deps.runtime.incarnationOf(scope.device),
      ]);
      this.drafts.set(seen, Math.max(scope.draft, this.drafts.get(seen) ?? -1));
    }
    /** @type {Array<[string, string]>} */
    const ended = [];
    for (const [key, preview] of this.previews) {
      const [device, scene] = /** @type {[string, string]} */ (JSON.parse(key));
      if (
        preview.session !== session ||
        (scope?.device && scope.device !== device) ||
        (scope?.scene && scope.scene !== scene) ||
        (scope?.draft !== undefined && preview.draft > scope.draft)
      )
        continue;
      ended.push([device, scene]);
    }
    // Every preview ends before any state is reported: a report that fails
    // strands no other preview of the session (PIXD-165).
    for (const [device, scene] of ended)
      this.previews.delete(pair(device, scene));
    const changed = [];
    /** @type {{error: unknown} | null} */
    let failure = null;
    for (const [device, scene] of ended) {
      try {
        // A device or scene that is gone has no state to report.
        const state = this.stateIfKnown(device, scene);
        if (state) changed.push(state);
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
    return changed;
  }

  /**
   * The live connection of a page opened or closed. A closed connection ends
   * the page's previews after the grace time unless it came back.
   *
   * @param {string} session
   * @param {boolean} connected
   */
  sessionConnection(session, connected) {
    // An id no page makes is not tracked (PIXD-164; previews refuse it too).
    if (typeof session !== "string" || !session || session.length > SESSION_MAX)
      return;
    this.grace.get(session)?.abort();
    this.grace.delete(session);
    if (connected) this.live.add(session);
    else this.live.delete(session);
    if (connected || !this.active) return;
    const mine = new AbortController();
    this.grace.set(session, mine);
    void this.deps.clock
      .sleep(this.deps.previewGraceMs ?? 5000, mine.signal)
      .then((elapsed) => {
        if (
          !this.active ||
          !elapsed ||
          mine.signal.aborted ||
          this.grace.get(session) !== mine
        )
          return;
        this.grace.delete(session);
        this.endPreview(session);
      })
      .catch((error) => {
        // A failed cleanup must not take the controller down (PIXD-165).
        this.deps.logger.error(
          "[Settings] Ending a lost page's previews failed",
          error,
        );
      });
  }

  /**
   * v1 `ctx.settings` for one scene instance. Subscribers registered through
   * it belong to that instance.
   *
   * @param {import("../types.js").InstanceRef} ref
   * @returns {import("./v1-scene-adapter.js").V1SettingsContext}
   */
  runtimeContext(ref) {
    const owner = JSON.stringify(ref);
    const state = this.state(ref.device, ref.scene);
    const entry = this.contexts.get(owner) ?? {
      ref: { ...ref },
      incarnation: state.incarnation,
      callbacks: new Set(),
      lane: commandLane(),
    };
    this.contexts.set(owner, entry);
    const current = () =>
      this.active &&
      this.contexts.get(owner) === entry &&
      this.deps.runtime.incarnationOf(ref.device) === entry.incarnation;
    const all = () =>
      current()
        ? structuredClone(effectiveValues(this.state(ref.device, ref.scene)))
        : {};
    return {
      get schema() {
        return structuredClone(state.schema);
      },
      get values() {
        return all();
      },
      get: (key) => all()[key],
      all,
      subscribe: (callback) => {
        if (!current()) return () => {};
        entry.callbacks.add(callback);
        this.call(entry, callback, all());
        return () => entry.callbacks.delete(callback);
      },
    };
  }

  /**
   * Drop the subscribers of this instance, and of no other instance of the
   * same scene and device.
   *
   * @param {import("../types.js").InstanceRef} ref
   */
  releaseContext(ref) {
    this.contexts.get(JSON.stringify(ref))?.lane.close();
    this.contexts.delete(JSON.stringify(ref));
  }

  refreshStates() {
    /** @type {{error: unknown} | null} */
    let failure = null;
    for (const [device, states] of this.states) {
      if (!this.deps.runtime.device(device)) {
        for (const scene of states.keys())
          this.previews.delete(pair(device, scene));
        this.states.delete(device);
        this.revFloor.delete(device);
        continue;
      }
      for (const scene of [...states.keys()]) {
        // One scene that fails stops neither the others nor the other
        // devices; the first failure is rethrown at the end (PIXD-165).
        try {
          if (this.stateIfKnown(device, scene)) continue;
        } catch (error) {
          failure ??= { error };
          continue;
        }
        // The scene is gone: so are its previews (PIXD-165). Its key is
        // remembered so its return is sent (PIXD-167).
        states.delete(scene);
        this.previews.delete(pair(device, scene));
        this.removedScenes.add(scene);
      }
    }
    if (failure) throw failure.error;
  }

  /**
   * Scenes the registry names as changed that had left: their state is
   * computed (and so sent, state() emits it) for every device it applies
   * to, without a page asking (PIXD-167). A key that is still unknown stays
   * remembered. The first failure is rethrown after all keys are handled.
   *
   * @param {string[]} keys
   */
  sendReturned(keys) {
    /** @type {{error: unknown} | null} */
    let failure = null;
    for (const scene of keys) {
      if (!this.removedScenes.has(scene)) continue;
      let back = false;
      for (const device of this.deps.runtime.get().devices) {
        try {
          if (this.stateIfKnown(device.name, scene)) back = true;
        } catch (error) {
          failure ??= { error };
        }
      }
      if (back) this.removedScenes.delete(scene);
    }
    if (failure) throw failure.error;
  }

  /**
   * The revision a state without a cached predecessor counts on from: the
   * highest one of the device in this incarnation, else 0 (PIXD-165).
   *
   * @param {string} device
   * @param {number} incarnation
   * @returns {number}
   */
  floorOf(device, incarnation) {
    const floor = this.revFloor.get(device);
    return floor?.incarnation === incarnation ? floor.rev : 0;
  }

  /**
   * @param {string} device
   * @param {string} scene
   * @returns {SettingsState | null} null when the device or the scene is unknown
   */
  stateIfKnown(device, scene) {
    try {
      return this.state(device, scene);
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404) return null;
      throw error;
    }
  }

  /** @param {Record<string, import("../types.js").SettingField>} schema @param {Record<string, unknown>} raw */
  validate(schema, raw) {
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Record<string, string>} */
    const rejected = {};
    for (const [key, input] of Object.entries(raw)) {
      const field = Object.hasOwn(schema, key) ? schema[key] : null;
      if (!field) {
        rejected[key] = "unknown setting";
        continue;
      }
      if (field.type === "json" && typeof input === "string") {
        try {
          JSON.parse(input);
        } catch (error) {
          rejected[key] =
            error instanceof Error ? error.message : "invalid JSON";
          continue;
        }
      }
      const value = normalizeSettingValue(input, field);
      if (value === undefined) rejected[key] = `invalid ${field.type} value`;
      else
        Object.defineProperty(values, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }
    return { values, rejected };
  }

  /** @param {SettingsState} state */
  notify(state) {
    for (const entry of this.contexts.values()) {
      if (
        entry.ref.device !== state.device ||
        entry.ref.scene !== state.scene ||
        entry.incarnation !== state.incarnation
      )
        continue;
      for (const callback of entry.callbacks)
        this.call(entry, callback, effectiveValues(state));
    }
  }

  /** @param {{ref: import("../types.js").InstanceRef, incarnation: number, lane: ReturnType<typeof commandLane>, callbacks: Set<(values: Record<string, unknown>) => unknown>}} entry @param {(values: Record<string, unknown>) => unknown} callback @param {Record<string, unknown>} values */
  call(entry, callback, values) {
    const copy = structuredClone(values);
    void entry.lane
      .run(async () => {
        if (
          !this.active ||
          this.contexts.get(JSON.stringify(entry.ref)) !== entry ||
          !entry.callbacks.has(callback) ||
          this.deps.runtime.incarnationOf(entry.ref.device) !==
            entry.incarnation
        )
          return;
        await callback(copy);
      })
      .catch((error) => {
        if (this.active && this.contexts.has(JSON.stringify(entry.ref)))
          this.deps.logger.error("[Settings] Subscriber failed", error);
      });
  }
}

/** @param {string} device @param {string} scene @returns {string} */
function pair(device, scene) {
  return JSON.stringify([device, scene]);
}
/** @param {SettingsState} state @returns {Record<string, unknown>} */
function effectiveValues(state) {
  return Object.fromEntries(
    Object.entries(state.values).map(([key, field]) => [key, field.effective]),
  );
}
/** How many ended pages are remembered (PIXD-95). */
const ENDED_KEPT = 256;
/** The longest page session id taken (the page makes 16 hex digits; PIXD-164). */
const SESSION_MAX = 128;

/** @param {unknown} session @param {unknown} draft */
function checkDraft(session, draft) {
  if (
    typeof session !== "string" ||
    !session ||
    session.length > SESSION_MAX ||
    !Number.isSafeInteger(draft) ||
    Number(draft) < 0
  )
    throw new HttpError(
      400,
      "invalid_draft",
      "Expected a page session and a non-negative draft number",
    );
}
