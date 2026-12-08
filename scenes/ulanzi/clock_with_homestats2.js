/**
 * clock_with_homestats2 — Badezimmer display (Ulanzi 32x8), PIXD-132
 *
 * A second version of clock_with_homestats for one display. Same sensors and
 * the same day/night behaviour; a different picture:
 *   - HH:MM only. The colon is drawn as two pixels of its own and fades
 *     100 → 60 → 25 → 60 %, one step per frame, so the display visibly lives.
 *   - the open states on the bottom row, more compact
 *   - the boiler temperature next to the time, with a small triangle below:
 *     red and pointing up while the boiler heats, blue and pointing down else
 *   - the Sonnen battery filling from its nub: charging from the top down,
 *     discharging from the bottom up
 *
 * Pacing: the scene asks for one frame per `frame_ms` (default 1000 ms) and
 * sends one draw command per frame. pixdcon sends the next frame only after
 * the display answered the last one, so a display on weak Wi-Fi that hangs for
 * a few seconds delays frames; nothing queues up. The fade step comes from the
 * clock, not from a frame counter, so it is right again after a hang.
 *
 * Colour semantics (as clock_with_homestats):
 *   OPEN/UNLOCKED = green, CLOSED/LOCKED = red, TRANSITIONING = yellow (Nuki),
 *   UNKNOWN = yellow; blue only for Nuki jammed/error
 *
 * Day mode  (default 07:00–19:00): the colours below, bri_day
 * Night mode (default 19:00–07:00): everything dim, time in warm red, bri_night
 *
 * ── Settings topics (device+scene scoped, retained) ─────────────────────────
 * pixdcon/<device>/<scene>/settings/day_start_hour    default: 7
 * pixdcon/<device>/<scene>/settings/night_start_hour  default: 19
 * pixdcon/<device>/<scene>/settings/bri_day           default: 8  (percent)
 * pixdcon/<device>/<scene>/settings/bri_night         default: 3  (percent)
 * pixdcon/<device>/<scene>/settings/frame_ms          default: 1000
 * pixdcon/<device>/<scene>/settings/boiler_heating_w  default: 100
 * pixdcon/<device>/<scene>/settings/boiler_stale_ms   default: 1800000 (30 min)
 *
 * ── Debug override topics (global, retained, cleared with empty payload) ────
 * pixdcon/debug/mode_override    "day" | "night" | ""
 * pixdcon/debug/bri_override     1–255 | ""
 * pixdcon/debug/battery_pct      0–100 | ""
 * pixdcon/debug/battery_state    "charging" | "discharging" | "standby" | ""
 *
 * ── Sensor source topics ────────────────────────────────────────────────────
 * nuki/463F8F47/state           → numeric 1=locked 2=unlocking 3=unlocked 4=locking (Nuki VR)
 * z2m/wz/contact/te-door        → {contact: bool}
 * z2m/vk/contact/w13            → {contact: bool}
 * z2m/vr/contact/w14            → {contact: bool}
 * jhw2211/health/boiler         → {state, temp_c, checked_at} boiler temperature (retained);
 *                                 state "stale" or "error" means no current value
 * z2m/bz/powercontrol/boiler    → {power, last_seen} boiler relay; heating = a reading
 *                                 younger than 5 min with power ≥ boiler_heating_w
 * Sonnenbatterie: polled directly via API every 3s (as clock_with_homestats)
 *
 * ── Draw layout (x, y from the top-left) ────────────────────────────────────
 * x0–6    HH (rows 0–4)        x8      colon pixels (rows 1 and 3)
 * x10–16  MM                   x19–25  boiler temperature, x27 degree pixel (row 0)
 * x0–6    terrace door (row 7): closed = one bar x1–6, open = x0–2 and x4–6
 * x8–9    skylight W13 2×2 (rows 6–7)      x11–12  skylight W14 2×2
 * x14–16  Nuki bar (row 7)
 * x21–23  boiler triangle (rows 6–7): up = heating, down = not heating
 * x29–31  battery body (rows 1–6), nub at x30 on row 0 (charging) or row 7 (discharging)
 */

// ---------------------------------------------------------------------------
// Colour palettes (day tones from Markus's mock-ups, PIXD-132)
// ---------------------------------------------------------------------------

const DAY = {
  NUKI_UNLOCKED: [8, 159, 28],
  NUKI_LOCKED: [236, 0, 0],
  NUKI_TRANSITIONING: [255, 255, 0],
  NUKI_ERROR: [0, 0, 255],
  OPEN: [8, 159, 28],
  CLOSED: [236, 0, 0],
  UNKNOWN: [255, 255, 0],
  TIME: [235, 235, 235],
  BOILER_HEATING: [255, 98, 98],
  BOILER_IDLE: [98, 98, 255],
  // battery: [lit, unlit]
  BATTERY_CHARGING: [
    [8, 159, 28],
    [0, 99, 12],
  ],
  BATTERY_DRAINING: [
    [236, 0, 0],
    [47, 0, 1],
  ],
};

// Night: dim but visible — TIME in warm red, as clock_with_homestats
const NIGHT = {
  NUKI_UNLOCKED: [0, 40, 0],
  NUKI_LOCKED: [40, 0, 0],
  NUKI_TRANSITIONING: [35, 35, 0],
  NUKI_ERROR: [0, 0, 40],
  OPEN: [0, 40, 0],
  CLOSED: [40, 0, 0],
  UNKNOWN: [35, 35, 0],
  TIME: [80, 30, 20],
  BOILER_HEATING: [60, 20, 20],
  BOILER_IDLE: [22, 22, 64],
  BATTERY_CHARGING: [
    [0, 60, 8],
    [0, 22, 3],
  ],
  BATTERY_DRAINING: [
    [60, 0, 0],
    [16, 0, 0],
  ],
};

// The colon's brightness, one step per frame.
const COLON_FADE = [1, 0.6, 0.25, 0.6];

// A relay reading older than this says nothing about heating (as home3's stale_ms).
const BOILER_POWER_STALE_MS = 5 * 60 * 1000;

// Brightness heartbeat — re-assert every 5 min (missed transition guard)
const BRI_HEARTBEAT_MS = 5 * 60 * 1000;
// A Sonnen outage warns once, then at most this often while it lasts (PIXD-172).
const SONNEN_WARN_REPEAT_MS = 10 * 60 * 1000;
const DEFAULT_SETTINGS = {
  dayStartHour: 7,
  nightStartHour: 19,
  briDay: 8,
  briNight: 3,
  frameMs: 1000,
  boilerHeatingW: 100,
  boilerStaleMs: 30 * 60 * 1000,
  sonnenPollMs: 3000,
  timezone: "Europe/Vienna",
  locale: "de-AT",
};

// ---------------------------------------------------------------------------

export default {
  name: "clock_with_homestats2",
  pretty_name: "Clock + Home Stats 2",
  deviceType: "ulanzi",
  description:
    "HH:MM with a fading colon, boiler temperature, Nuki / terrace / skylights, sonnenbatterie. Day/night.",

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
    frame_ms: {
      type: "int",
      label: "Frame Interval (ms)",
      group: "Display",
      default: 1000,
      min: 500,
      max: 5000,
      step: 100,
    },
    boiler_heating_w: {
      type: "int",
      label: "Boiler Heating From (W)",
      group: "Boiler",
      default: 100,
      min: 1,
      max: 5000,
      step: 10,
    },
    boiler_stale_ms: {
      type: "int",
      label: "Boiler Value Too Old After (ms)",
      group: "Boiler",
      default: 1800000,
      min: 60000,
      max: 86400000,
      step: 60000,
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
      boilerTempC: null,
      boilerTempSeen: null,
      boilerPowerW: null,
      boilerPowerSeen: null,
    };

    this._settings = this._mapSettings(context.settings.all(), context.logger);
    this._unsubscribeSettings = context.settings.subscribe((values) => {
      const prevPoll = this._settings?.sonnenPollMs;
      this._settings = this._mapSettings(values, context.logger);
      this._lastBriSet = 0;
      if (prevPoll && prevPoll !== this._settings.sonnenPollMs) {
        this._stopSonnenPoll();
        this._startSonnenPoll(context.logger);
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

    // --- Boiler (as scenes/pixoo/home3.js) ------------------------------------
    // Temperature: Node-RED's reading with its own verdict (ok | stale | error)
    // and the time it checked. That time dates the value, so an old retained
    // message does not count as fresh after a restart.
    context.mqtt.subscribe("jhw2211/health/boiler", (msg) => {
      try {
        const d = JSON.parse(msg);
        if (d?.state === "stale" || d?.state === "error") {
          this._state.boilerTempSeen = null;
          return;
        }
        const raw = d?.temp_c;
        const temp =
          typeof raw === "number"
            ? raw
            : typeof raw === "string" && raw.trim() !== ""
              ? Number(raw)
              : NaN;
        if (!Number.isFinite(temp)) return;
        const checkedAt = Date.parse(d?.checked_at);
        this._state.boilerTempC = temp;
        this._state.boilerTempSeen = Number.isFinite(checkedAt)
          ? Math.min(checkedAt, Date.now())
          : Date.now();
      } catch {
        // not JSON: keep the last value
      }
    });
    // Relay: its measured draw says whether the element heats (the boiler's own
    // thermostat cuts it while the relay stays on). last_seen dates the reading.
    context.mqtt.subscribe("z2m/bz/powercontrol/boiler", (msg) => {
      try {
        const d = JSON.parse(msg);
        const power = typeof d?.power === "number" ? d.power : NaN;
        if (!Number.isFinite(power)) return;
        const raw = d?.last_seen;
        const lastSeen =
          typeof raw === "number"
            ? raw
            : typeof raw === "string"
              ? Date.parse(raw)
              : NaN;
        this._state.boilerPowerW = power;
        this._state.boilerPowerSeen = Number.isFinite(lastSeen)
          ? Math.min(lastSeen, Date.now())
          : Date.now();
      } catch {
        // not JSON: keep the last value
      }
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
    this._stopSonnenPoll();
  },

  // ---------------------------------------------------------------------------
  // render — one draw command per frame, one frame per frame_ms
  // ---------------------------------------------------------------------------
  async render(device) {
    if (!this._state) return 500;

    const now = new Date();
    const nowMs = now.getTime();
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: this._settings.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const hh = parts.find((part) => part.type === "hour").value;
    const mm = parts.find((part) => part.type === "minute").value;
    const hour = Number(hh);
    const { dayStartHour, nightStartHour, briDay, briNight, frameMs } =
      this._settings;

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

    // Brightness: debug override > settings (% → native 0-255). Sent only on a
    // mode change and as a heartbeat, never every frame.
    const targetBri =
      this._debug.briOverride ??
      Math.round(((isDay ? briDay : briNight) / 100) * 255);
    const modeChanged = mode !== this._lastMode;
    const briHeartbeat = nowMs - this._lastBriSet >= BRI_HEARTBEAT_MS;
    if (modeChanged || briHeartbeat) {
      await device.setBrightness(targetBri);
      this._lastBriSet = nowMs;
      this._lastMode = mode;
    }

    // Colon: the step follows the clock, so a late frame shows the right one.
    const fade = COLON_FADE[Math.floor(nowMs / frameMs) % COLON_FADE.length];
    const colon = C.TIME.map((channel) => Math.round(channel * fade));

    const terraceColor = this._openClosedColor(this._state.terraceOpen, C);
    const tx = this._state.terraceOpen ? 0 : 1; // open = shifted left, a gap at x3

    await device.drawCustom({
      draw: [
        { dt: [0, 0, hh, C.TIME] },
        { dp: [8, 1, colon] },
        { dp: [8, 3, colon] },
        { dt: [10, 0, mm, C.TIME] },
        { dl: [tx, 7, tx + 2, 7, terraceColor] },
        { dl: [4, 7, 6, 7, terraceColor] },
        { dr: [8, 6, 2, 2, this._openClosedColor(this._state.w13Open, C)] },
        { dr: [11, 6, 2, 2, this._openClosedColor(this._state.w14Open, C)] },
        { dl: [14, 7, 16, 7, this._nukiColor(C)] },
        ...this._boilerDraw(C, nowMs),
        ...this._batteryDraw(C),
      ],
    });

    return frameMs;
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
        "[clock_with_homestats2] SONNEN_BATTERY_HOST / SONNEN_BATTERY_API_TOKEN not set — battery polling disabled",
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
      logger.warn(`[clock_with_homestats2] Sonnen API ${reason}${count}`);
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
          logger.info(`[clock_with_homestats2] Sonnen API answers again after ${failures} failed polls`);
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
      `[clock_with_homestats2] Sonnenbatterie polling started (${url}, every ${this._settings.sonnenPollMs}ms)`,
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
   * Boiler: temperature at x19 (two digits, a single digit in the units
   * place), a degree pixel at (27,0) and a triangle on rows 6–7 at x21–23.
   * No value newer than boiler_stale_ms: "--" in the unknown colour, no triangle.
   */
  _boilerDraw(C, nowMs) {
    const { boilerTempC, boilerTempSeen, boilerPowerW, boilerPowerSeen } =
      this._state;
    const fresh =
      boilerTempSeen !== null &&
      Number.isFinite(boilerTempC) &&
      nowMs - boilerTempSeen <= this._settings.boilerStaleMs;
    if (!fresh) return [{ dt: [19, 0, "--", C.UNKNOWN] }];

    const heating =
      boilerPowerSeen !== null &&
      nowMs - boilerPowerSeen <= BOILER_POWER_STALE_MS &&
      boilerPowerW >= this._settings.boilerHeatingW;
    const color = heating ? C.BOILER_HEATING : C.BOILER_IDLE;
    const text = String(Math.max(0, Math.min(99, Math.round(boilerTempC))));
    return [
      { dt: [text.length === 1 ? 23 : 19, 0, text, color] },
      { dp: [27, 0, color] },
      ...(heating
        ? [{ dp: [22, 6, color] }, { dl: [21, 7, 23, 7, color] }]
        : [{ dl: [21, 6, 23, 6, color] }, { dp: [22, 7, color] }]),
    ];
  },

  /**
   * Battery x29–31. 19 cells: the nub and 3×6 body cells; the level lights
   * round(pct × 19) of them (at least one above 0 %), starting at the nub.
   *
   * Charging:    nub at (30,0), then rows 1 → 6, each row left to right.
   * Discharging: nub at (30,7), then rows 6 → 1, each row right to left
   *              (the charging picture turned by 180°).
   * Standby:     no nub; the 18 body cells from the bottom row up, in the
   *              discharging colours (as clock_with_homestats).
   */
  _batteryDraw(C) {
    const pct = this._debug.batteryPct ?? this._state.batteryPct;
    const state = this._debug.batteryState ?? this._state.batteryState;
    const charging = state === "charging";
    const [lit, unlit] = charging ? C.BATTERY_CHARGING : C.BATTERY_DRAINING;
    let left =
      pct === null || pct === 0
        ? 0
        : Math.max(1, Math.round((pct / 100) * 19));

    const cmds = [];
    const take = (cells) => {
      const count = Math.min(cells, left);
      left -= count;
      return count;
    };
    // One body row: `count` lit cells from the left (or from the right).
    const row = (y, count, fromRight) => {
      if (count === 3) return cmds.push({ dl: [29, y, 31, y, lit] });
      if (count === 0) return cmds.push({ dl: [29, y, 31, y, unlit] });
      const split = fromRight ? 31 - count : 28 + count; // last cell of the first part
      cmds.push({ dl: [29, y, split, y, fromRight ? unlit : lit] });
      cmds.push({ dl: [split + 1, y, 31, y, fromRight ? lit : unlit] });
    };

    if (charging) {
      cmds.push({ dp: [30, 0, take(1) ? lit : unlit] });
      for (let y = 1; y <= 6; y++) row(y, take(3), false);
    } else if (state === "discharging") {
      cmds.push({ dp: [30, 7, take(1) ? lit : unlit] });
      for (let y = 6; y >= 1; y--) row(y, take(3), true);
    } else {
      for (let y = 6; y >= 1; y--) row(y, take(3), false);
    }
    return cmds;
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
      frameMs: Math.max(
        500,
        Number(values.frame_ms ?? DEFAULT_SETTINGS.frameMs) ||
          DEFAULT_SETTINGS.frameMs,
      ),
      boilerHeatingW:
        values.boiler_heating_w ?? DEFAULT_SETTINGS.boilerHeatingW,
      boilerStaleMs: values.boiler_stale_ms ?? DEFAULT_SETTINGS.boilerStaleMs,
      sonnenPollMs: values.sonnen_poll_ms ?? DEFAULT_SETTINGS.sonnenPollMs,
      timezone: localeSetting("timezone"),
      locale: localeSetting("locale"),
    };
  },
};
