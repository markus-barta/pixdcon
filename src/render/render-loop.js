/**
 * Render loop: one per device. Runs the scene, paces the frames, recovers.
 *
 * Kept from v1 (src/render-loop.js; matrix B-023 to B-048, D-113 to D-132):
 *  - a loop exists for every enabled device, also while the display is unreachable
 *  - frame pacing: after a good frame sleep max(delay the scene returned, minFrameMs − render time); minFrameMs default 500
 *  - a scene or mode change takes effect at the next frame boundary and cuts every sleep short (B-026, B-048)
 *  - errors: wait 1, 2, 4, 8, 16, 30, 30 … s (cap 30 s); during a wait probe the display every 10 s and stop waiting when it answers (B-030 to B-032)
 *  - breaker: after 10 failures in a row, with a power-cycle plug and MQTT connected:
 *    publish offPayload, wait offWaitMs (10 s), publish onPayload (always, also when stopped meanwhile), wait onWaitMs (30 s), force a re-init; at most maxPowerCycles (10) in a row (B-034, D-122 to D-125)
 *    without a plug: one more wait with probing, then start counting again (B-033)
 *  - modes: pause = render one frame, then hold; stop = blank, power or screen off; play = power on, init, reclaim;
 *    play while playing = re-init (B-036 to B-040). Stop and pause keep the scene instance (B-171).
 *  - a display that should be dark (stop, or the built-in black) and says at a probe that its screen is on is turned off again:
 *    a display that restarts comes up lit (PIXD-225, PIXD-229). A Pixoo that is off but on another channel than ours gets
 *    ours and a black picture: it may be lit with that channel although it says "off" (PIXD-238)
 *  - built-in modes: hand the display to its firmware and push nothing (B-041, B-042)
 *  - brightness override replaces what the scene asks for (B-043)
 *  - after every frame: is my scene instance still the current one? If not, reload (B-045)
 *
 * Fixed:
 *  - Only a DeviceError counts towards the breaker and the power cycle. A scene
 *    that fails to import, to init or to render is a SceneError: the display
 *    stays claimed, the last good frame stays up, the error is shown, and no
 *    plug is switched (S-6, B-022, B-030). A scene may reject with null (S-36).
 *  - Every return value of render() gets the frame floor: a number > 0 is the
 *    delay, anything else (undefined, 0, negative, NaN, null) means "again
 *    after minFrameMs". A scene can no longer spin the process (S-7, B-009).
 *  - Mode and brightness are known before the first frame (S-11).
 *  - On clearing the brightness override, the level the scene last asked for
 *    is applied again (S-12, D-B10). A failed brightness call is retried with
 *    the next frame instead of being remembered as done (S-13).
 *  - Built-in activation is checked; failures retry with their own counter
 *    that never triggers a power cycle (D-B04, D-B28). Stop works without a scene (S-34).
 *  - Power cycles used up: phase "exhausted", probing every 60 s, and
 *    a good probe resets errors and retries rendering without replenishing cycles;
 *    ordinary backoff probes only end the wait and preserve frame errors. Only an
 *    accepted frame or manual retry (retryNow/play while playing) starts the cycle budget over (B-035, S-8).
 *    Every sleep wake refreshes the heartbeat before further work or probing.
 *  - An OFF result other than certain error owes ON until QoS-1 confirmation.
 *    The scheduler retains the original plug across runtime replacement and
 *    retirement. Reconnects wake ON retries only; offline retries wait 30 s.
 *    After the OFF wait (which apply/retryNow/reload may cut short, as in v1),
 *    commands wait for ON; stop keeps trying within its deadline (D-124).
 *    The log says what was really sent (D-B16).
 *  - stop() has a deadline; a render that hangs cannot block the process (B-044, A-028).
 *  - Output "shadow" initiates no MQTT publish or power cycle. A scheduler-owned
 *    ON owed by an earlier driven runtime must still be restored. `device.output`
 *    is the resolved policy, the same value that selected the driver.
 *  - A good frame is reported to the health model as a fact, without the
 *    delay the scene asked for: health is by the clock since the last good
 *    frame (stale 30 s, offline 2 min), whatever a scene returns. A scene
 *    that asks for a delay of 30 s or more shows as stale between its frames;
 *    the longest delay of a shipped scene is 1 s.
 *
 * A past day (PIXD-206) must not outlast its choice on the display. Where no
 * new frame will replace it, because the display shows nothing now or its
 * scene cannot be drawn, the loop sends one black picture; when the runtime
 * ends, for whatever reason, the scheduler does (Scheduler.end()). Only over a
 * past day: any other last picture stays as before.
 *
 * The loop reports, it does not judge: it tells the health model about every
 * good frame, contact and error, and the state store about its phase.
 *
 * Order (core/ordering.js). A loop belongs to one device runtime. What it
 * is given as `health`, `previews` and `report` are the scheduler's views
 * of them for that runtime (whileCurrent): once the runtime was replaced,
 * calls through them do nothing. So a render that hung and comes back late
 * cannot report a good frame, a phase or a preview for the runtime that
 * took its place. Every sleep and every wait in here is a timer: it decides
 * when the next frame, probe or plug step happens, never what the display's
 * state is; that is measured (a frame accepted, a probe answered).
 *
 * Owner: drivers worker.
 */

import { DeviceError, SceneError } from "../core/errors.js";
import { isBuiltin } from "../drivers/builtin-modes.js";
import { PlugRecovery } from "./plug-recovery.js";

/** @typedef {import("../types.js").PlaybackMode} PlaybackMode */
/** @typedef {import("../types.js").EffectiveState} EffectiveState */

/** v1 timing constants. Changing one changes how recovery feels on the real displays. */
export const LOOP_DEFAULTS = Object.freeze({
  minFrameMs: 500,
  initialBackoffMs: 1000,
  maxBackoffMs: 30000,
  probeIntervalMs: 10000,
  breakerErrors: 10,
  maxPowerCycles: 10,
  powerOffWaitMs: 10000,
  powerOnWaitMs: 30000,
  exhaustedProbeMs: 60000,
  stopDeadlineMs: 6000,
});

/**
 * @typedef {object} LoopTarget What the loop should do; set by the scheduler from DesiredState.
 * @property {string|null} scene registered scene key, "builtin:<mode>" or null
 * @property {PlaybackMode} mode
 * @property {number|null} brightnessOverride native units, null = the scene decides
 */

/**
 * @typedef {object} RenderLoopDeps
 * @property {{name: string, type: import("../types.js").DeviceType, address: string, output: import("../types.js").OutputMode, minFrameMs: number, maxPowerCycles: number, powerCyclePlugin: import("../types.js").PowerCyclePlugin|null, screenTimes?: import('../types.js').ScreenTimes|null}} device taken from the EffectiveDevice (types.js); output is its `output.mode`
 * @property {import("../drivers/driver.js").DeviceDriver} driver
 * @property {import("../types.js").Factories["createSurface"]} createSurface the object a scene draws on; the loop passes itself as the SurfaceSink (scenes/v1-device-facade.js) and creates one surface per driver
 * @property {import("../scenes/scene-runtime.js").SceneRuntime} scenes
 * @property {import("./preview-store.js").PreviewStore} previews
 * @property {import("../health/health-model.js").HealthModel} health
 * @property {import("../mqtt/mqtt-gateway.js").MqttGateway|null} mqtt used for the power-cycle plug only
 * @property {(patch: Partial<EffectiveState>) => void} report to the state store
 * @property {import("../types.js").Clock} clock
 * @property {import("../types.js").Logger} logger
 * @property {() => number} [probeIntervalMs] effective health config; default 10000
 * @property {() => string|null} [pastDay] the past day chosen for the display now, null for today
 * @property {PlugRecovery} [plugRecovery] scheduler-owned debt survives runtime replacement
 * @property {() => boolean} [shared] another device entry has the same display and may be showing something on it
 */

export class RenderLoop {
  /**
   * @param {RenderLoopDeps} deps
   * @param {LoopTarget} target the first target; known before the first frame
   */
  constructor(deps, target) {
    this.deps = deps;
    this.target = { ...target };
    this.driver = deps.driver;
    this.running = false;
    this.alive = false;
    this.version = 0;
    this.reinit = true;
    this.reload = false;
    this.retry = false;
    this.deviceErrors = 0;
    this.errors = 0;
    this.cycles = 0;
    this.stopUntil = /** @type {number|null} */ (null);
    this.plugRecovery = deps.plugRecovery ?? new PlugRecovery({ name: deps.device.name, mqtt: deps.mqtt, clock: deps.clock, logger: deps.logger, until: () => this.running ? Infinity : this.stopUntil ?? 0, report: (nextRetryAt) => this.report({ phase: "retrying", nextRetryAt }) });
    this.pausedFrame = false;
    this.redraws = 0;
    /** A past day was chosen when the frame being drawn was begun. */
    this.framePast = false;
    /** The picture on the display may be of a past day. */
    this.showsPast = false;
    this.lastSceneBrightness = /** @type {number|null} */ (null);
    this.appliedNative = /** @type {number|null} */ (null);
    this.instance = /** @type {import('../scenes/scene-runtime.js').SceneInstance|null} */ (null);
    this.surface = /** @type {import('../scenes/v1-device-facade.js').SceneSurface|null} */ (null);
    this.sleeper = /** @type {AbortController|null} */ (null);
    this.task = /** @type {Promise<void>|null} */ (null);
    this.quietKey = "";
    // The screen was turned off by a stop and nothing turned it on since. With screen times (PIXD-221)
    // that may have been the loop before this one, and the morning passed while pixdcon was down.
    this.dark = !!deps.device.screenTimes;
    /** The last probe found the screen on although it should be dark. */
    this.lit = false;
    /** The black picture on our channel, for a display that is off, was not accepted yet. */
    this.blackOwed = false;
    /** When a display that should be dark is probed next, whatever cuts the waits short until then. @type {number|null} */
    this.probeAt = null;
    /** The time at the last look(). */
    this.looked = -Infinity;
    this.lastTickAt = /** @type {string|null} */ (null);
    this.nextWakeAt = /** @type {string|null} */ (null);
    /** @type {EffectiveState} */
    this.effective = { scene: null, phase: "idle", showingSince: null, frameCount: 0, lastBrightness: null, appliedBrightness: null, nextRetryAt: null };
  }

  /** Start the loop task. Returns at once and never throws; the task ends only through stop(). */
  start() {
    if (this.running) return;
    this.running = this.alive = true;
    this.stopUntil = null;
    this.task = this.run().catch((error) => {
      this.deps.logger.error(`[RenderLoop] ${this.deps.device.name}: loop ended`, error);
    }).finally(() => { this.alive = false; });
  }

  /**
   * Stop after the frame in flight, release the scene instance.
   *
   * Release order (PIXD-90, W2): release is called for the held instance
   * before stop() resolves, also when the deadline cut a hung render loose
   * (then with no budget left; its teardown may finish later). After stop() resolved the loop task releases nothing it
   * held before; only an instance that its own acquire, still on its way at
   * the stop, hands out later is released at once. That release ends this
   * loop's hold alone: SceneRuntime counts holds, so a loop built again that
   * holds the same instance keeps it.
   *
   * @param {{deadlineMs?: number}} [options] default LOOP_DEFAULTS.stopDeadlineMs
   * @returns {Promise<{clean: boolean}>} clean false when the deadline cut a hanging render loose
   */
  async stop(options) {
    const deadlineMs = options?.deadlineMs ?? LOOP_DEFAULTS.stopDeadlineMs;
    this.stopUntil = this.deps.clock.now() + deadlineMs;
    this.running = false;
    this.sleeper?.abort();
    this.plugRecovery.wake();
    if (!this.task) return { clean: true };
    const deadline = new AbortController();
    const clean = await Promise.race([
      this.task.then(() => true),
      this.deps.clock.sleep(deadlineMs, deadline.signal).then(() => false),
    ]);
    deadline.abort();
    if (!this.deps.plugRecovery) this.plugRecovery.close();
    if (this.plugOnOwed) this.deps.logger.warn(`[RenderLoop] ${this.deps.device.name}: stop deadline reached with plug ON unconfirmed`);
    if (!clean) {
      this.alive = false;
      void this.driver.close();
      // A stuck render must not keep its subscriptions alive during shutdown.
      if (this.instance) {
        const instance = this.instance; this.instance = null;
        // The stop budget is spent (PIXD-90): nothing more to drain.
        void this.deps.scenes.release(instance, { deadlineMs: 0 }).catch((error) => this.deps.logger.error("[RenderLoop] release", error));
      }
    }
    return { clean: clean && !this.plugOnOwed };
  }

  /**
   * Change scene, mode or brightness override. Idempotent; wakes ordinary sleeps.
   * Setting mode "play" while playing is a manual retry and re-init (v1, contract 4.7).
   * apply()/retryNow()/reloadScene() may cut the OFF wait short, as in v1;
   * after the OFF wait, commands wait for confirmed ON while it is owed.
   *
   * @param {Partial<LoopTarget>} patch
   */
  apply(patch) {
    const changed = Object.entries(patch).some(([key, value]) => this.target[/** @type {keyof LoopTarget} */ (key)] !== value);
    const playAgain = patch.mode === "play" && this.target.mode === "play";
    if (!changed && !playAgain) return;
    const sceneChanged = patch.scene !== undefined && patch.scene !== this.target.scene;
    if (sceneChanged) this.effective.showingSince = null;
    if (patch.mode === "play" || sceneChanged) this.reinit = true;
    if (playAgain) this.retry = true;
    if (sceneChanged || patch.mode !== undefined) this.pausedFrame = false;
    this.target = { ...this.target, ...patch };
    this.version += 1;
    this.sleeper?.abort();
  }

  /** "Retry now": cut the OFF wait short, then await owed ON before re-init/count reset. */
  retryNow() {
    this.retry = true;
    this.sleeper?.abort();
  }

  /** The scene file changed or its settings schema did: reload at the next frame boundary. */
  reloadScene() {
    this.reload = true;
    this.pausedFrame = false;
    this.sleeper?.abort();
  }

  /** What the scene draws changed (PIXD-206): one new frame soon, also while paused, where nothing else would bring one. The waits of a recovery are left alone. */
  redraw() {
    this.redraws += 1;
    this.pausedFrame = false;
    if (this.errors === 0) this.sleeper?.abort();
  }

  /**
   * @returns {EffectiveState & {alive: boolean, lastTickAt: string|null, nextWakeAt: string|null, consecutiveErrors: number, powerCycleCount: number}}
   * alive false: the task is not running although it should; the scheduler restarts it (A-027)
   */
  status() {
    const recovery = this.plugOnOwed ? this.plugRecovery : null;
    return { ...this.effective, alive: this.alive, lastTickAt: recovery?.lastTickAt ?? this.lastTickAt, nextWakeAt: recovery?.nextWakeAt ?? this.nextWakeAt, consecutiveErrors: this.errors, powerCycleCount: this.cycles };
  }

  get plugOnOwed() { return this.plugRecovery.owed; }

  /** @param {Partial<EffectiveState>} patch */
  report(patch) {
    if (!this.running) return;
    Object.assign(this.effective, patch);
    this.deps.report(patch);
  }

  /** @param {import('../drivers/driver.js').DeviceOutput} output */
  async show(output) {
    if (!this.running) return;
    const accepted = output.kind === "frame" ? { ...output, frame: { ...output.frame, rgb: output.frame.rgb.slice() } } : output;
    const past = this.framePast || this.pastDay() !== null;
    // Before the answer: a display may show what it never confirmed.
    if (past) this.showsPast = true;
    await this.driver.show(accepted);
    this.showsPast = past;
    if (!this.running) return;
    const name = this.deps.device.name;
    this.deps.health.frameOk(name);
    if (accepted.kind === "frame") this.deps.previews.put(name, accepted.frame, this.driver.info.drives ? "runtime" : "simulated");
    else if (!this.driver.info.drives) {
      const frame = this.driver.previewFrame?.();
      if (frame) this.deps.previews.put(name, frame, "simulated");
    }
    this.deviceErrors = 0;
    this.cycles = 0;
    this.deps.health.powerCycles(name, { count: 0, exhausted: false });
    this.report({ frameCount: this.effective.frameCount + 1, showingSince: this.effective.showingSince ?? this.iso(), scene: this.instance?.scene ?? this.target.scene });
  }

  pastDay() { return this.deps.pastDay?.() ?? null; }

  /** Black over a past day that is no longer chosen, when no frame is about to replace it. A display that does not answer gets it on the next call. */
  async clearPast() {
    if (!this.showsPast || this.pastDay() !== null) return;
    const { name } = this.deps.device;
    try { await this.driver.blank(); }
    catch (error) { this.deps.logger.warn(`[RenderLoop] ${name}: past day not cleared: ${String(error)}`); return; }
    this.showsPast = false;
    this.putBlack();
  }

  putBlack() {
    const { width, height, drives } = this.driver.info;
    this.deps.previews.put(this.deps.device.name, { width, height, rgb: new Uint8Array(width * height * 3) }, drives ? "runtime" : "simulated");
  }

  /** @param {number} native @returns {Promise<boolean>} */
  async requestBrightness(native) {
    if (!Number.isFinite(native) || !this.running) return false;
    this.lastSceneBrightness = native;
    this.report({ lastBrightness: this.percent(native) });
    try { await this.applyBrightness(); return true; }
    catch (error) {
      if (this.running) this.deps.health.renderFailed(this.deps.device.name, error);
      return false;
    }
  }

  /** @param {number} native */
  percent(native) { return this.deps.device.type === "pixoo" ? Math.max(1, Math.min(100, Math.round(native))) : Math.round(Math.max(0, Math.min(255, native)) / 255 * 100); }
  iso() { return new Date(this.deps.clock.now()).toISOString(); }
  probeInterval() {
    const ms = this.deps.probeIntervalMs?.() ?? LOOP_DEFAULTS.probeIntervalMs;
    return Number.isFinite(ms) && ms > 0 ? ms : LOOP_DEFAULTS.probeIntervalMs;
  }

  async applyBrightness() {
    const native = this.target.brightnessOverride ?? this.lastSceneBrightness;
    if (native === null || native === this.appliedNative) return;
    await this.driver.setBrightness(native);
    if (!this.running) return;
    this.appliedNative = native;
    this.deps.health.contactOk(this.deps.device.name);
    this.report({ appliedBrightness: this.percent(native) });
  }

  /** Refresh liveness on every wake, including an interrupted wait. @param {number} ms */
  async sleep(ms) {
    if (!this.running) return false;
    const controller = new AbortController();
    this.sleeper = controller;
    this.nextWakeAt = new Date(this.deps.clock.now() + ms).toISOString();
    const elapsed = await this.deps.clock.sleep(ms, controller.signal);
    if (this.sleeper === controller) this.sleeper = null;
    this.nextWakeAt = null;
    this.lastTickAt = this.iso();
    return elapsed;
  }

  /** Nothing should be seen on the display, and no other device entry can be showing something on it. */
  get wantsDark() { return (this.target.mode === "stop" || this.target.scene === "builtin:black") && !this.deps.shared?.(); }

  /** Now. A clock that was set back since the last look would put off the probe that waits: it is due (PIXD-223). */
  look() {
    const now = this.deps.clock.now();
    if (now < this.looked && this.probeAt !== null) this.probeAt = now;
    return this.looked = now;
  }

  async probe() {
    const dark = this.wantsDark;
    const stillDark = () => this.running && this.wantsDark;
    this.probeAt = dark ? this.look() + this.probeInterval() : null;
    try {
      const answer = await this.driver.probe(stillDark);
      if (!this.running) return false;
      this.deps.health.contactOk(this.deps.device.name);
      const lit = dark && this.wantsDark && answer.screenOn === true;
      // One line, also for a display that never goes dark.
      if (lit && !this.lit) this.deps.logger.warn(`[RenderLoop] ${this.deps.device.name}: lit although it should be dark; turning it off`);
      this.lit = lit;
      if (lit) {
        // Whatever comes instead of a stop has to turn the screen on again.
        if (this.target.mode === "stop") this.reinit = this.dark = true;
        // Off and nothing else, at once: no command to this loop comes between the answer and this.
        // A refused off is an error of the display and tried again at the next probe; the display did answer.
        try { await this.driver.setPower(false); }
        catch (error) { if (this.running) this.deps.health.renderFailed(this.deps.device.name, error); }
      } else if (dark && this.wantsDark && this.driver.holdBlack && (answer.ownChannel === false || this.blackOwed)) {
        // The next probe tells whether the channel was taken; whether the black was, only its answer does.
        const first = !this.blackOwed;
        if (first) this.deps.logger.info(`[RenderLoop] ${this.deps.device.name}: off, but on another channel; black on ours`);
        this.blackOwed = true;
        try {
          if (await this.driver.holdBlack(stillDark)) {
            this.blackOwed = false;
            if (stillDark()) this.putBlack();
          }
        }
        // Tried again at every probe. No error of the display on the page: it is off, and it did answer.
        catch (error) { if (first && this.running) this.deps.logger.warn(`[RenderLoop] ${this.deps.device.name}: black on our channel failed: ${String(error)}`); }
      }
      return true;
    } catch (error) {
      if (this.running) this.deps.health.renderFailed(this.deps.device.name, error);
      return false;
    }
  }

  /** @param {number} ms @param {boolean} [recover] */
  async waitWithProbes(ms, recover = true) {
    const end = this.deps.clock.now() + ms;
    while (this.running && this.deps.clock.now() < end) {
      // A display that should be dark is probed when it is due, also in the middle of a wait.
      const now = this.look();
      const probeMs = this.probeAt === null ? this.probeInterval() : Math.max(1, this.probeAt - now);
      const interval = Math.min(probeMs, end - now);
      if (!await this.sleep(interval)) return;
      if (interval === probeMs && await this.probe() && recover) return;
    }
  }

  /** Retry the owed ON serially; neither an uncertain answer nor retirement forgives it. */
  async restorePlugOn() {
    if (this.plugOnOwed) this.report({ phase: "retrying", nextRetryAt: this.plugRecovery.nextWakeAt });
    return this.plugRecovery.restore();
  }

  async powerCycle() {
    const { device, mqtt, health } = this.deps;
    const plug = device.powerCyclePlugin;
    if (device.output !== "drive" || !plug || mqtt?.status().state !== "connected") return false;
    if (!await this.plugRecovery.powerOff(plug)) return false;
    this.cycles += 1;
    health.powerCycles(device.name, { count: this.cycles, exhausted: false });
    // Once OFF may have been sent, ON is owed even if stop interrupts the wait.
    await this.sleep(plug.offWaitMs ?? LOOP_DEFAULTS.powerOffWaitMs);
    if (await this.restorePlugOn() && this.running) {
      const wait = plug.onWaitMs ?? LOOP_DEFAULTS.powerOnWaitMs;
      // Confirmed ON replaces its publish deadline with the remaining recovery wait.
      this.report({ phase: "retrying", nextRetryAt: new Date(this.deps.clock.now() + wait).toISOString() });
      await this.sleep(wait);
    }
    this.reinit = true;
    this.appliedNative = null;
    this.errors = this.deviceErrors = 0;
    return true;
  }

  async run() {
    try {
      while (this.running) {
        this.lastTickAt = this.iso();
        if (this.plugOnOwed && !await this.restorePlugOn()) break;
        if (!this.running) break;
        if (this.retry) {
          this.retry = false; this.errors = this.deviceErrors = this.cycles = 0; this.reinit = true;
          this.deps.health.powerCycles(this.deps.device.name, { count: 0, exhausted: false });
        }
        if (this.wantsDark) {
          const now = this.look();
          this.probeAt = Math.min(this.probeAt ?? Infinity, now + this.probeInterval());
          if (this.probeAt <= now) await this.probe();
          if (!this.running) break;
        }
        // Asked again: the target may have changed while the probe was on its way.
        if (!this.wantsDark) { this.probeAt = null; this.lit = this.blackOwed = false; }
        const version = this.version;
        const target = { ...this.target };
        const builtin = isBuiltin(target.scene);
        const custom = !!target.scene && !builtin;
        // A paused scene has frame boundaries too: a new instance gets one fresh frame.
        if (target.mode === "pause" && this.instance && !this.deps.scenes.isCurrent(this.instance)) this.pausedFrame = false;
        this.deps.health.expect(this.deps.device.name, { framesDue: target.mode === "play" && custom, hasScene: !!target.scene });
        try {
          if (target.mode !== "stop") await this.applyBrightness();
          if (!this.running || version !== this.version) continue;
          if (this.instance && this.instance.scene !== target.scene) {
            const old = this.instance; this.instance = null; await this.deps.scenes.release(old);
          }
          if (!this.running || version !== this.version) continue;
          const key = `${target.mode}:${target.scene ?? ""}`;
          if (target.mode === "stop") {
            if (this.quietKey !== key) {
              // Before the answers: whatever comes instead of this stop has to turn the screen on again.
              this.reinit = this.dark = true;
              try { await this.driver.blank(); this.showsPast = false; }
              catch (error) { this.deps.logger.warn(`[RenderLoop] ${this.deps.device.name}: stop blank failed: ${String(error)}`); }
              if (!this.running || version !== this.version) continue;
              await this.driver.setPower(false);
              if (!this.running || version !== this.version) continue;
              this.deps.health.contactOk(this.deps.device.name);
              this.quietKey = key;
              this.putBlack();
            }
            this.report({ phase: "stopped", nextRetryAt: null });
          } else if (builtin) {
            if (this.quietKey !== key || this.reinit) {
              this.quietKey = "";
              await this.driver.activateBuiltin(/** @type {string} */ (target.scene));
              if (!this.running || version !== this.version) continue;
              if (this.dark) {
                // As after reclaim(): a display may have lost its level while it was off.
                this.appliedNative = null;
                await this.applyBrightness();
                if (!this.running || version !== this.version) continue;
                this.dark = false;
              }
              this.deps.health.contactOk(this.deps.device.name);
              // The firmware's picture replaced the past day; the stored preview would still have it.
              if (this.showsPast) this.putBlack();
              this.quietKey = key; this.reinit = this.showsPast = false;
              this.errors = 0;
            }
            this.report({ phase: "builtin", scene: target.scene, nextRetryAt: null });
          } else if (!custom || target.mode === "pause" && this.pausedFrame) {
            if (!custom && this.dark) {
              // Nothing to show, but a stop turned the screen off: it is on again, and nothing else is touched.
              this.quietKey = "";
              await this.driver.setPower(true);
              if (!this.running || version !== this.version) continue;
              this.appliedNative = null;
              await this.applyBrightness();
              if (!this.running || version !== this.version) continue;
              this.dark = false;
              this.deps.health.contactOk(this.deps.device.name);
            }
            this.report({ phase: custom ? "paused" : "idle", scene: target.scene, nextRetryAt: null });
            if (!custom) await this.clearPast();
            if (!this.running || version !== this.version) continue;
          } else {
            this.report({ phase: this.instance ? "running" : "starting", nextRetryAt: null });
            // Also after a request it missed that nobody saw here: a frame that was waiting behind that one makes the driver
            // ready again, and would be drawn on a display that is off or shows its own (PIXD-223).
            if (this.reinit || !this.driver.ready || this.driver.unanswered) {
              // The screen goes on here: a stop that comes before the first frame is out has to turn it off again.
              this.quietKey = "";
              // Until it is done: what is asked for meanwhile, a pause for one, begins with it again.
              this.reinit = true;
              await this.driver.reclaim();
              if (!this.running || version !== this.version) continue;
              this.reinit = this.dark = false; this.appliedNative = null;
              this.deps.health.contactOk(this.deps.device.name);
              await this.applyBrightness();
            }
            if (!this.surface) this.surface = await this.deps.createSurface(this.deps.device, this);
            if (!this.running || version !== this.version) continue;
            if (!this.instance || this.reload || !this.deps.scenes.isCurrent(this.instance)) {
              // This loop's own output (PIXD-90, W3 item 3): a loop never takes
              // an instance of the other mode.
              const next = await this.deps.scenes.acquire(/** @type {string} */ (target.scene), this.deps.device.name, { output: this.deps.device.output });
              // Every acquire holds once and is released once (PIXD-90): also
              // one that handed back the instance this loop holds already.
              if (!this.running || version !== this.version) { await this.deps.scenes.release(next, this.releaseBudget()); continue; }
              const old = this.instance; this.instance = next; this.reload = false;
              if (old) await this.deps.scenes.release(old);
            }
            if (!this.running || version !== this.version) continue;
            const startedAt = this.deps.clock.now();
            const redraws = this.redraws;
            this.framePast = this.pastDay() !== null;
            const delay = await this.instance.renderFrame(this.surface);
            if (!this.running || version !== this.version) continue;
            this.errors = 0; this.quietKey = ""; this.pausedFrame = redraws === this.redraws;
            this.report({ phase: target.mode === "pause" ? "paused" : "running", scene: target.scene, nextRetryAt: null });
            const floor = Math.max(1, this.deps.device.minFrameMs ?? LOOP_DEFAULTS.minFrameMs);
            const wait = Math.max(typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? delay : 0, floor - (this.deps.clock.now() - startedAt));
            // Asked to draw again meanwhile: there was no sleep to cut short, so none is begun.
            if (target.mode === "pause" || this.reload || redraws !== this.redraws || !this.deps.scenes.isCurrent(this.instance)) continue;
            await this.sleep(Math.max(1, wait));
            continue;
          }
          // A display that should be dark is probed at the start of the round in which it is due.
          // Slept through, it is due, whatever the clock says by then.
          if (this.probeAt !== null) {
            const now = this.look();
            if (await this.sleep(Math.max(1, this.probeAt - now))) this.probeAt = 0;
          } else if (await this.sleep(this.probeInterval())) await this.probe();
        } catch (error) {
          if (!this.running) break;
          // First, before the target's version (PIXD-90, gate r2): the
          // device's output is no longer this loop's (W3 item 2;
          // SupersededLoadError): the scheduler stops this runtime and builds
          // it again for the new mode. Its stop boundary, not a render
          // failure: no error counts, nothing is reported, the loop ends (an
          // owed plug ON is still restored below). Should no rebuild come, the
          // watchdog restarts the dead loop in the device's mode.
          if (error && typeof error === "object" && /** @type {{superseded?: unknown}} */ (error).superseded === true) {
            this.deps.logger.info(`[RenderLoop] ${this.deps.device.name}: output changed; this loop ends for the rebuild`);
            break;
          }
          if (version !== this.version || this.retry) continue;
          const classified = error instanceof DeviceError || error instanceof SceneError ? error : new SceneError(error instanceof Error ? error.message : String(error), { cause: error, phase: "render" });
          this.deps.health.renderFailed(this.deps.device.name, classified);
          this.errors += 1;
          if (classified instanceof DeviceError && target.mode === "play" && custom) this.deviceErrors += 1;
          else this.deviceErrors = 0;
          if (this.deviceErrors >= LOOP_DEFAULTS.breakerErrors) {
            if (this.cycles >= this.deps.device.maxPowerCycles && this.deps.device.powerCyclePlugin && this.deps.device.output === "drive") {
              if (this.plugOnOwed && !await this.restorePlugOn()) continue;
              if (!this.running || version !== this.version) continue;
              this.deps.health.powerCycles(this.deps.device.name, { count: this.cycles, exhausted: true });
              this.report({ phase: "exhausted", nextRetryAt: new Date(this.deps.clock.now() + LOOP_DEFAULTS.exhaustedProbeMs).toISOString() });
              while (this.running && !this.retry && version === this.version) {
                if (!await this.sleep(LOOP_DEFAULTS.exhaustedProbeMs)) break;
                if (await this.probe()) {
                  this.errors = this.deviceErrors = 0;
                  this.reinit = true;
                  this.deps.health.powerCycles(this.deps.device.name, { count: this.cycles, exhausted: false });
                  break;
                }
              }
              continue;
            }
            if (await this.powerCycle()) continue;
            this.deviceErrors = 0;
          }
          if (classified instanceof SceneError) await this.clearPast();
          if (!this.running || version !== this.version || this.retry) continue;
          const backoff = Math.min(LOOP_DEFAULTS.maxBackoffMs, LOOP_DEFAULTS.initialBackoffMs * 2 ** Math.min(30, this.errors - 1));
          this.report({ phase: "retrying", nextRetryAt: new Date(this.deps.clock.now() + backoff).toISOString() });
          await this.waitWithProbes(backoff);
        }
      }
    } finally {
      if (this.plugOnOwed) await this.restorePlugOn();
      if (this.instance) { const instance = this.instance; this.instance = null; await this.deps.scenes.release(instance, this.releaseBudget()); }
    }
  }

  /**
   * What is left of the stop budget for a release (PIXD-90): its frame drain
   * ends with the stop deadline. Not stopping: the release's own default.
   *
   * @returns {import("../scenes/scene-runtime.js").SceneReleaseOptions|undefined}
   */
  releaseBudget() {
    if (this.stopUntil === null) return undefined;
    return { deadlineMs: Math.max(0, this.stopUntil - this.deps.clock.now()) };
  }
}
