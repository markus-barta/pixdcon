/**
 * clock_with_homestats — Kids bedroom display (Ulanzi 32x8)
 *
 * Shows current time + live home sensor status:
 *   - Nuki smartlock (VR entrance)
 *   - Terrace sliding door (WZ)
 *   - Two ceiling skylights (VK: W13, VR: W14)
 *   - Sonnenbatterie SOC + charge state
 *
 * Color semantics (unified):
 *   OPEN/UNLOCKED = Green
 *   CLOSED/LOCKED = Red
 *   TRANSITIONING = Yellow (Nuki only)
 *   ERROR/UNKNOWN = Yellow (caution); Blue only for Nuki jammed/error
 *
 * Day mode  (configurable, default 07:00–19:00): HH:MM:SS at x0, bright colors
 * Night mode (configurable, default 19:00–07:00): HH:MM at x5, all colors dim,
 *   child-safe brightness. No bright anything — boy must sleep well.
 *
 * Brightness heartbeat: re-asserted every 5 min (guards missed transitions).
 *
 * ── Settings topics (device+scene scoped, retained) ─────────────────────────
 * pixdcon/<device>/<scene>/settings/day_start_hour   default: 7
 * pixdcon/<device>/<scene>/settings/night_start_hour default: 19
 * pixdcon/<device>/<scene>/settings/bri_day          default: 8  (percent, converted to 0-255)
 * pixdcon/<device>/<scene>/settings/bri_night        default: 3  (percent, converted to 0-255)
 * pixdcon/<device>/<scene>/settings/show_seconds_day   default: true
 * pixdcon/<device>/<scene>/settings/show_seconds_night default: false
 *
 * ── Debug override topics (global, retained, cleared with empty payload) ────
 * pixdcon/debug/mode_override    "day" | "night" | ""
 * pixdcon/debug/bri_override     1–255 | ""
 * pixdcon/debug/battery_pct      0–100 | ""
 * pixdcon/debug/battery_state    "charging" | "discharging" | "standby" | ""
 *
 * ── Sensor source topics ────────────────────────────────────────────────────
 * nuki/463F8F47/state                                                           → numeric 1=locked 2=unlocking 3=unlocked 4=locking (Nuki VR)
 * z2m/wz/contact/te-door                                                        → {contact: bool}
 * z2m/vk/contact/w13                                                            → {contact: bool}
 * z2m/vr/contact/w14                                                            → {contact: bool}
 * Sonnenbatterie: polled directly via API every 3s (not MQTT — HA publishes too slowly)
 *   http://$SONNEN_BATTERY_HOST/api/v2/status  Auth-Token: $SONNEN_BATTERY_API_TOKEN
 *   Fields used: BatteryCharging (bool), BatteryDischarging (bool), USOC (0–100)
 *
 * ── Draw layout ─────────────────────────────────────────────────────────────
 * Day:   x0  time HH:MM:SS
 * Night: x5  time HH:MM (+5px right, shorter text)
 *        (the x position follows show_seconds_*, not day/night: with seconds x0, without x5)
 * x0–6   terrace door segments (row 7)
 * x11–12 skylight W13 2×2 (rows 6–7)
 * x14–15 skylight W14 2×2 (rows 6–7)
 * x24–26 Nuki bar (row 7)
 * x28    separator (empty)
 * x29–31 battery icon (rows 1–6, nub at row 0 or 7); while a call is shown (PIXD-153) the call's
 *        mark instead: a red "!" (x30–31) or a green check (x28–31; x27 stays dark, the gap to the day clock)
 *
 * ── Call (PIXD-153, setting call_topic; empty = off) ─────────────────────────
 * A retained JSON {"state":"idle"|"gerufen"|"unterwegs","since":ISO,"by":…} (Node-RED, OPS-855):
 *   gerufen   → red "!" instead of the battery, blinking 1×/s; at night dimmed and steady (a child sleeps)
 *   unterwegs → green check instead of the battery, until `since` is 90 s old (Node-RED sets idle at 60 s)
 *   a `since` more than 5 s ahead (Node-RED shares hsb1's clock) or before 2000: no call, the battery
 *   idle, missing, malformed → the battery as always
 */

// ---------------------------------------------------------------------------
// Default color palettes
// ---------------------------------------------------------------------------

const DAY = {
  NUKI_UNLOCKED: [0, 255, 0],
  NUKI_LOCKED: [255, 0, 0],
  NUKI_TRANSITIONING: [255, 255, 0],
  NUKI_ERROR: [0, 0, 255],
  OPEN: [0, 255, 0],
  CLOSED: [255, 0, 0],
  UNKNOWN: [255, 255, 0],
  TIME: [255, 255, 213],
};

// Night: dim but visible — max ~40 per channel, TIME in warm red
const NIGHT = {
  NUKI_UNLOCKED: [0, 40, 0],
  NUKI_LOCKED: [40, 0, 0],
  NUKI_TRANSITIONING: [35, 35, 0],
  NUKI_ERROR: [0, 0, 40],
  OPEN: [0, 40, 0],
  CLOSED: [40, 0, 0],
  UNKNOWN: [35, 35, 0],
  TIME: [80, 30, 20], // dim warm red — readable in dark room
};

// Brightness heartbeat — re-assert every 5 min (missed transition guard)
const BRI_HEARTBEAT_MS = 5 * 60 * 1000;
// A Sonnen outage warns once, then at most this often while it lasts (PIXD-172).
const SONNEN_WARN_REPEAT_MS = 10 * 60 * 1000;
const DEFAULT_SETTINGS = {
  dayStartHour: 7,
  nightStartHour: 19,
  briDay: 8,
  briNight: 3,
  showSecondsDay: true,
  showSecondsNight: false,
  sonnenPollMs: 3000,
  timezone: "Europe/Vienna",
  locale: "de-AT",
};

// ---------------------------------------------------------------------------

// --- The call (PIXD-153) ----------------------------------------------------------------
const CALL_UNTERWEGS_MS = 90_000;
const CALL_SKEW_MS = 5_000;
const CALL_STATES = new Set(["idle", "gerufen", "unterwegs"]);

// ISO-8601 with an explicit offset, as Node-RED sends it ("2026-12-04T22:40:00+01:00"); seconds and up to three
// fraction digits optional. Date.parse alone also takes numbers, offsetless (local) times, 24:00 and 30 February
// (gate on PIXD-153): those are no time here.
const CALL_SINCE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** @param {unknown} value @returns {number|null} the instant, or null unless it is an exact ISO-8601 time with an offset */
function parseSince(value) {
  if (typeof value !== "string") return null;
  const m = CALL_SINCE.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second, offH, offM] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0", m[7] ?? "0", m[8] ?? "0"].map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  // Before 2000 is no time of a call (the contract, P-OPS round 3).
  if (year < 2000 || month < 1 || month > 12 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59 || offH > 23 || offM > 59) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/**
 * A call topic's payload: {state, since} or null when it is empty, not a JSON object, of an unknown state or without
 * an exact time. Other fields (by, id) are allowed and not read.
 * @param {unknown} msg
 * @returns {{state: string, since: number}|null}
 */
function parseCall(msg) {
  try {
    const data = JSON.parse(String(msg ?? ""));
    if (!data || typeof data !== "object" || Array.isArray(data) || !CALL_STATES.has(data.state)) return null;
    const since = parseSince(data.since);
    return since === null ? null : { state: data.state, since };
  } catch {
    return null;
  }
}

export default {
  name: "clock_with_homestats",
  pretty_name: "Clock + Home Stats",
  deviceType: "ulanzi",
  description: "Time + Nuki / terrace / skylights / sonnenbatterie. Day/night.",

  settingsSchema: {
    day_start_hour: {
      type: "int",
      label: "Day Start Hour",
      group: "Schedule",
      default: 7,
      min: 0,
      max: 23,
      step: 1,
    },
    night_start_hour: {
      type: "int",
      label: "Night Start Hour",
      group: "Schedule",
      default: 19,
      min: 0,
      max: 23,
      step: 1,
    },
    bri_day: {
      type: "int",
      label: "Day Brightness (%)",
      group: "Brightness",
      default: 8,
      min: 1,
      max: 100,
      step: 1,
    },
    bri_night: {
      type: "int",
      label: "Night Brightness (%)",
      group: "Brightness",
      default: 3,
      min: 1,
      max: 100,
      step: 1,
    },
    show_seconds_day: {
      type: "boolean",
      label: "Show Seconds (Day)",
      group: "Display",
      default: true,
    },
    show_seconds_night: {
      type: "boolean",
      label: "Show Seconds (Night)",
      group: "Display",
      default: false,
    },
    sonnen_poll_ms: {
      type: "int",
      label: "Sonnen Poll (ms)",
      group: "Polling",
      default: 3000,
      min: 1000,
      max: 60000,
      step: 500,
    },
    timezone: {
      type: "string",
      label: "Timezone",
      group: "Locale",
      default: "Europe/Vienna",
    },
    locale: {
      type: "string",
      label: "Locale",
      group: "Locale",
      default: "de-AT",
    },
    call_topic: {
      type: "string",
      label: "Call topic (MQTT)",
      group: "Call",
      description:
        "A retained topic with {state: idle | gerufen | unterwegs, since}: a call shows instead of the battery. Empty: off.",
      default: "",
    },
  },

  // ---------------------------------------------------------------------------
  // init
  // ---------------------------------------------------------------------------
  async init(context) {
    this._state = {
      nukiState: null,
      terraceOpen: null,
      w13Open: null,
      w14Open: null,
      batteryPct: null,
      batteryState: null,
    };

    this._settings = this._mapSettings(context.settings.all(), context.logger);
    // The call (PIXD-153): what the call topic last said. A topic is subscribed once, the first time it is set; its
    // subscription stays (the scene context has no per-topic unsubscribe) and keeps its last message, so a topic set
    // again shows its retained call at once (gate on PIXD-153).
    this._call = null;
    this._callTopics = new Set();
    this._callLast = new Map();
    this._listenCall(context);
    this._unsubscribeSettings = context.settings.subscribe((values) => {
      const prevPoll = this._settings?.sonnenPollMs;
      const prevCall = this._settings?.callTopic;
      this._settings = this._mapSettings(values, context.logger);
      this._lastBriSet = 0;
      if (prevPoll && prevPoll !== this._settings.sonnenPollMs) {
        this._stopSonnenPoll();
        this._startSonnenPoll(context.logger);
      }
      if (prevCall !== this._settings.callTopic) {
        this._call = null;
        this._listenCall(context);
      }
    });

    // Debug overrides — null = not active
    this._debug = {
      modeOverride: null, // "day" | "night" | null
      briOverride: null, // number | null
      batteryPct: null,
      batteryState: null,
    };

    this._lastMode = null;
    this._lastBriSet = 0;

    // --- Sensor topics ------------------------------------------------------

    // Nuki MQTT bridge publishes numeric state: 1=locked 2=unlocking 3=unlocked 4=locking
    const NUKI = { 1: "locked", 2: "unlocking", 3: "unlocked", 4: "locking" };
    context.mqtt.subscribe("nuki/463F8F47/state", (msg) => {
      this._state.nukiState = NUKI[parseInt(msg.trim())] ?? null;
    });

    const parseOpen = (msg) => {
      try {
        const contact = JSON.parse(msg)?.contact;
        return typeof contact === "boolean" ? contact === false : null;
      } catch {
        return null;
      }
    };

    context.mqtt.subscribe("z2m/wz/contact/te-door", (msg) => {
      this._state.terraceOpen = parseOpen(msg);
    });
    context.mqtt.subscribe("z2m/vk/contact/w13", (msg) => {
      this._state.w13Open = parseOpen(msg);
    });
    context.mqtt.subscribe("z2m/vr/contact/w14", (msg) => {
      this._state.w14Open = parseOpen(msg);
    });

    // --- Sonnenbatterie API poll (every 3s, direct — faster than HA MQTT) ------
    // Env vars injected via agenix: SONNEN_BATTERY_HOST, SONNEN_BATTERY_API_TOKEN
    this._startSonnenPoll(context.logger);

    // --- Debug overrides ----------------------------------------------------

    const clearable = (msg, parser) => {
      const v = msg.trim();
      return v === "" || v === "null" ? null : parser(v);
    };

    context.mqtt.subscribe("pixdcon/debug/mode_override", (msg) => {
      const v = msg.trim().toLowerCase();
      this._debug.modeOverride = v === "day" || v === "night" ? v : null;
      this._lastBriSet = 0; // force brightness re-assert on mode change
      context.logger.info(
        `[${this.name}] debug mode_override = ${this._debug.modeOverride}`,
      );
    });

    context.mqtt.subscribe("pixdcon/debug/bri_override", (msg) => {
      this._debug.briOverride = clearable(msg, (v) => {
        const b = parseInt(v, 10);
        return !isNaN(b) && b >= 1 && b <= 255 ? b : null;
      });
      this._lastBriSet = 0;
      context.logger.info(
        `[${this.name}] debug bri_override = ${this._debug.briOverride}`,
      );
    });

    context.mqtt.subscribe("pixdcon/debug/battery_pct", (msg) => {
      this._debug.batteryPct = clearable(msg, (v) => {
        const pct = parseFloat(v);
        return isNaN(pct) ? null : Math.max(0, Math.min(100, pct));
      });
      context.logger.info(
        `[${this.name}] debug battery_pct = ${this._debug.batteryPct}`,
      );
    });

    context.mqtt.subscribe("pixdcon/debug/battery_state", (msg) => {
      this._debug.batteryState = clearable(msg, (v) => v || null);
      context.logger.info(
        `[${this.name}] debug battery_state = ${this._debug.batteryState}`,
      );
    });
  },

  // ---------------------------------------------------------------------------
  // destroy
  // ---------------------------------------------------------------------------
  async destroy(context) {
    this._unsubscribeSettings?.();
    context.mqtt.unsubscribeAll();
    this._call = null;
    this._callTopics?.clear();
    this._callLast?.clear();
    this._stopSonnenPoll();
  },

  // ---------------------------------------------------------------------------
  // render — called every 1000 ms
  // ---------------------------------------------------------------------------
  async render(device) {
    if (!this._state) return 500;

    const now = new Date();
    const hour = Number(new Intl.DateTimeFormat("en-GB", {
      timeZone: this._settings.timezone,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now));
    const { dayStartHour, nightStartHour, briDay, briNight } = this._settings;

    // Mode: debug override > time-based
    const isDay =
      this._debug.modeOverride === "day"
        ? true
        : this._debug.modeOverride === "night"
          ? false
          : dayStartHour <= nightStartHour
            ? hour >= dayStartHour && hour < nightStartHour
            : hour >= dayStartHour || hour < nightStartHour;

    const mode = isDay ? "day" : "night";
    const C = isDay ? DAY : NIGHT;

    // Brightness: debug override > settings (% → native 0-255)
    const targetBri = this._debug.briOverride ??
      Math.round(((isDay ? briDay : briNight) / 100) * 255);

    const modeChanged = mode !== this._lastMode;
    const briHeartbeat = Date.now() - this._lastBriSet >= BRI_HEARTBEAT_MS;
    if (modeChanged || briHeartbeat) {
      await device.setBrightness(targetBri);
      this._lastBriSet = Date.now();
      this._lastMode = mode;
    }

    // Time
    const withSeconds = isDay
      ? this._settings.showSecondsDay
      : this._settings.showSecondsNight;
    const timeStr = now.toLocaleTimeString(this._settings.locale, {
      timeZone: this._settings.timezone,
      hour: "2-digit",
      minute: "2-digit",
      ...(withSeconds ? { second: "2-digit" } : {}),
      hour12: false,
    });
    // Shorter text (HH:MM) shifted right to roughly center on display
    const timeX = withSeconds ? 0 : 5;

    // Sensor colors
    const nukiColor = this._nukiColor(C);
    const terraceColor = this._openClosedColor(this._state.terraceOpen, C);
    const w13Color = this._openClosedColor(this._state.w13Open, C);
    const w14Color = this._openClosedColor(this._state.w14Open, C);
    const tx = this._state.terraceOpen ? 0 : 1; // closed=gap

    await device.drawCustom({
      draw: [
        { dt: [timeX, 0, timeStr, C.TIME] }, // day: x0, night: x6
        { dl: [24, 7, 26, 7, nukiColor] }, // nuki: -1px (was 25-27)
        { dr: [11, 6, 2, 2, w13Color] }, // skylight W13: -2px (was 13)
        { dr: [14, 6, 2, 2, w14Color] }, // skylight W14: -2px (was 16)
        { dl: [tx, 7, tx + 2, 7, terraceColor] },
        { dl: [4, 7, 6, 7, terraceColor] },
        ...this._rightDraw(isDay, now.getTime()),
      ],
    });

    // A blinking "!" needs its two halves of each second (the frame floor is 500 ms).
    return this._callShown(now.getTime()) === "gerufen" && isDay ? 500 : 1000;
  },

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  _nukiColor(C) {
    switch (this._state.nukiState) {
      case "locked":
        return C.NUKI_LOCKED;
      case "unlocked":
        return C.NUKI_UNLOCKED;
      case "locking":
      case "unlocking":
        return C.NUKI_TRANSITIONING;
      default:
        return C.NUKI_ERROR;
    }
  },

  _openClosedColor(isOpen, C) {
    if (isOpen === null) return C.UNKNOWN;
    return isOpen ? C.OPEN : C.CLOSED;
  },

  /**
   * Start polling sonnenbatterie API every 3s.
   * Uses SONNEN_BATTERY_HOST + SONNEN_BATTERY_API_TOKEN from env (injected via agenix).
   * Falls back gracefully if env vars not set (no crash, just null state).
   */
  _startSonnenPoll(logger) {
    const host = process.env.SONNEN_BATTERY_HOST;
    const token = process.env.SONNEN_BATTERY_API_TOKEN;

    if (!host || !token) {
      logger.warn(
        "[clock_with_homestats] SONNEN_BATTERY_HOST / SONNEN_BATTERY_API_TOKEN not set — battery polling disabled",
      );
      return;
    }

    const url = `http://${host}/api/v2/status`;
    const controller = new AbortController();
    this._sonnenPollController = controller;

    // One warning per outage, a reminder every 10 min, one line when it answers again
    // (PIXD-172): polling every 3 s, a warning per failed poll flooded the log ring.
    let failures = 0;
    let lastWarnAt = 0;
    const failed = (reason) => {
      failures += 1;
      const now = Date.now();
      if (failures > 1 && now - lastWarnAt < SONNEN_WARN_REPEAT_MS) return;
      lastWarnAt = now;
      const count = failures > 1 ? ` (${failures} polls failed so far)` : "";
      logger.warn(`[clock_with_homestats] Sonnen API ${reason}${count}`);
    };

    const poll = async () => {
      try {
        const res = await fetch(url, {
          headers: { "Auth-Token": token },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]),
        });

        if (!res.ok) {
          failed(`HTTP ${res.status}`);
          return;
        }

        const data = await res.json();
        if (controller.signal.aborted) return;
        if (failures > 0) {
          logger.info(`[clock_with_homestats] Sonnen API answers again after ${failures} failed polls`);
          failures = 0;
        }

        // USOC = user state of charge (0–100)
        const pct = parseFloat(data.USOC);
        this._state.batteryPct = !Number.isFinite(pct)
          ? null
          : Math.max(0, Math.min(100, pct));

        // Derive state from boolean flags (more reliable than string status)
        if (data.BatteryCharging === true)
          this._state.batteryState = "charging";
        else if (data.BatteryDischarging === true)
          this._state.batteryState = "discharging";
        else this._state.batteryState = "standby";
      } catch (err) {
        if (controller.signal.aborted) return;
        // Network error / timeout — keep last known values, don't crash
        failed(`poll failed: ${err.message}`);
      }
    };

    // Poll immediately on start, then every 3s
    poll();
    this._sonnenPollInterval = setInterval(poll, this._settings.sonnenPollMs);
    logger.info(
      `[clock_with_homestats] Sonnenbatterie polling started (${url}, every ${this._settings.sonnenPollMs}ms)`,
    );
  },

  _stopSonnenPoll() {
    this._sonnenPollController?.abort();
    this._sonnenPollController = null;
    if (this._sonnenPollInterval) {
      clearInterval(this._sonnenPollInterval);
      this._sonnenPollInterval = null;
    }
  },

  /**
   * Battery icon x29–31, rows 0–7.
   *
   * Total fillable pixels: 19 (3×6 body + 1 nub).
   *
   * Charging (nub top, y0):
   *   Fill order: row6 → row5 → ... → row1 → nub(y0)
   *   Nub is last to fill — only lights up near 100%.
   *
   * Discharging (nub bottom, y7):
   *   Fill order: nub(y7) → row6 → row5 → ... → row1
   *   Nub is first filled, last to empty — stays lit until nearly dead.
   */
  _batteryDraw(isDay) {
    const TOTAL_ROWS = 6;
    const TOTAL_PX = 19; // 18 body + 1 nub
    const X_START = 29;
    const X_END = 31;
    const X_NUB = 30;

    const pct = this._debug.batteryPct ?? this._state.batteryPct;
    const state = this._debug.batteryState ?? this._state.batteryState;

    const isCharging = state === "charging";
    const isDischarging = state === "discharging";

    // All colors follow charging state: green when charging, red when discharging/standby
    let fillColor, dimColor, nubDimColor;
    if (isDay) {
      fillColor = isCharging ? [0, 255, 0] : [255, 0, 0];
      dimColor = isCharging ? [0, 30, 0] : [30, 0, 0];
      nubDimColor = dimColor; // day: nub dim same as body dim
    } else {
      fillColor = isCharging ? [0, 60, 0] : [60, 0, 0];
      dimColor = isCharging ? [0, 20, 0] : [20, 0, 0]; // body dim, night
      nubDimColor = isCharging ? [0, 40, 0] : [40, 0, 0]; // nub slightly brighter so outline visible
    }

    const filledPx =
      pct === null
        ? 0
        : pct === 0
          ? 0
          : Math.max(1, Math.round((pct / 100) * TOTAL_PX));

    const cmds = [];

    if (isDischarging) {
      // Nub at bottom — counts as pixel 1, last to empty
      // filledPx includes nub: if filledPx >= 1 → nub lit
      const nubLit = filledPx >= 1;
      cmds.push({ dp: [X_NUB, 7, nubLit ? fillColor : nubDimColor] });

      // Body: rows 6→1, remaining filled pixels after nub
      const bodyFilled = Math.max(0, filledPx - 1);
      let filled = 0;
      for (let row = TOTAL_ROWS; row >= 1; row--) {
        const rowFilled = Math.min(3, Math.max(0, bodyFilled - filled));
        cmds.push(
          ...this._rowCmds(row, rowFilled, X_START, X_END, fillColor, dimColor),
        );
        filled += 3;
      }
    } else {
      // Charging or standby — nub at top, fills last
      // Body: rows 6→1 first
      let filled = 0;
      for (let row = TOTAL_ROWS; row >= 1; row--) {
        const rowFilled = Math.min(3, Math.max(0, filledPx - filled));
        cmds.push(
          ...this._rowCmds(row, rowFilled, X_START, X_END, fillColor, dimColor),
        );
        filled += 3;
      }
      // Nub: only lights up when all 18 body pixels are filled
      const nubLit = filledPx >= 19;
      if (isCharging) {
        cmds.push({ dp: [X_NUB, 0, nubLit ? fillColor : nubDimColor] });
      }
      // standby: no nub drawn
    }

    return cmds;
  },

  /** Build line draw commands for one battery row. */
  _rowCmds(row, rowFilled, xStart, xEnd, fillColor, dimColor) {
    if (rowFilled === 3) {
      return [{ dl: [xStart, row, xEnd, row, fillColor] }];
    } else if (rowFilled === 0) {
      return [{ dl: [xStart, row, xEnd, row, dimColor] }];
    } else {
      return [
        { dl: [xStart, row, xStart + rowFilled - 1, row, fillColor] },
        { dl: [xStart + rowFilled, row, xEnd, row, dimColor] },
      ];
    }
  },

  /**
   * Follow the call topic of the settings: subscribe once per topic, or, for a topic heard before, take its last
   * message at once. A topic no longer set only keeps its last message; what shows is the set topic's.
   */
  _listenCall(context) {
    const topic = this._settings.callTopic;
    if (!topic) return;
    if (this._callTopics.has(topic)) {
      this._call = this._callLast.get(topic) ?? null;
      return;
    }
    this._callTopics.add(topic);
    context.mqtt.subscribe(topic, (msg) => {
      const call = parseCall(msg);
      this._callLast.set(topic, call);
      if (topic === this._settings.callTopic) this._call = call;
    });
  },

  /**
   * What the right edge shows now: "gerufen", "unterwegs" (until its `since` is 90 s old: Node-RED sets idle
   * after 60 s, this is the guard if it does not) or null (the battery).
   * @param {number} now
   */
  _callShown(now) {
    const call = this._call;
    if (!call) return null;
    // Node-RED and pixdcon share hsb1's clock: a `since` more than 5 s ahead is no valid call, for either state (the
    // contract, P-OPS round 3). An old "gerufen" stays until Node-RED changes it.
    if (call.since - now > CALL_SKEW_MS) return null;
    if (call.state === "gerufen") return "gerufen";
    if (call.state === "unterwegs" && now - call.since < CALL_UNTERWEGS_MS) return "unterwegs";
    return null;
  },

  /** The right edge: the call's mark while a call is shown, otherwise the battery. */
  _rightDraw(isDay, now) {
    const shown = this._callShown(now);
    if (shown === "gerufen") {
      // Red "!", 2 px wide at x30–31: bar rows 0–4, dot rows 6–7. By day it blinks (500 ms on, 500 ms off); at
      // night it stays, dimmed, so it does not flicker in a room where a child sleeps.
      if (isDay && Math.floor(now / 500) % 2 === 1) return [];
      const red = isDay ? [255, 0, 0] : [60, 0, 0];
      return [{ df: [30, 0, 2, 5, red] }, { df: [30, 6, 2, 2, red] }];
    }
    if (shown === "unterwegs") {
      // Green check over x28–31, a clean 45° line (Markus's pick B of 2026-12-04): down from (28,4) to (29,5), up to
      // (31,3). x27 stays dark: by day the clock with seconds ends at x26, so the check keeps a pixel's gap to it.
      const green = isDay ? [0, 255, 0] : [0, 60, 0];
      return [[28, 4], [29, 5], [30, 4], [31, 3]].map(([x, y]) => ({ dp: [x, y, green] }));
    }
    return this._batteryDraw(isDay);
  },

  _mapSettings(values, logger = console) {
    const localeSetting = (key) => {
      const fallback = this.settingsSchema[key].default;
      const value = values[key] ?? fallback;
      try {
        if (typeof value !== "string" || !value.trim()) {
          throw new RangeError("Expected a non-empty string");
        }
        if (key === "timezone") {
          new Intl.DateTimeFormat("en-GB", { timeZone: value });
        } else if (!Intl.DateTimeFormat.supportedLocalesOf(value).length) {
          throw new RangeError("Unsupported locale");
        }
        return value;
      } catch {
        this._invalidLocaleValues ??= { timezone: new Set(), locale: new Set() };
        if (!this._invalidLocaleValues[key].has(value)) {
          this._invalidLocaleValues[key].add(value);
          logger.warn(`[${this.name}] Invalid ${key} ${JSON.stringify(value)}; using ${fallback}`);
        }
        return fallback;
      }
    };
    return {
      dayStartHour: values.day_start_hour ?? DEFAULT_SETTINGS.dayStartHour,
      nightStartHour:
        values.night_start_hour ?? DEFAULT_SETTINGS.nightStartHour,
      briDay: values.bri_day ?? DEFAULT_SETTINGS.briDay,
      briNight: values.bri_night ?? DEFAULT_SETTINGS.briNight,
      showSecondsDay: values.show_seconds_day ?? DEFAULT_SETTINGS.showSecondsDay,
      showSecondsNight: values.show_seconds_night ?? DEFAULT_SETTINGS.showSecondsNight,
      sonnenPollMs: values.sonnen_poll_ms ?? DEFAULT_SETTINGS.sonnenPollMs,
      timezone: localeSetting("timezone"),
      locale: localeSetting("locale"),
      callTopic: typeof values.call_topic === "string" ? values.call_topic.trim() : "",
    };
  },
};
