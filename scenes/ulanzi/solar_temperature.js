/**
 * Temperature and solar yield in turn, for an AWTRIX 32x8 display (PIXD-228).
 *
 * Rebuilt from the Node-RED flow "ulanzi TC001" that drove the clock of
 * Markus's father: the same four pages in the same order, places and colours.
 *
 *   temperature      blue            "2.9  °C"
 *   solar, today     green over 5    "11.2 kWh"   red below
 *   solar, now       green over 1500 "1840 W"     red below
 *   solar, all time  yellow          "92.5 MWh"
 *
 * Sources, both over MQTT:
 *   temperature_topic   a JSON message; temperature_field names the value in it
 *   solar_topic         {"power_w": 1840, "today_kwh": 11.2, "total_kwh": 92515}, every 30 s
 *
 * A value that is not current is shown as "--", never as if it were:
 *   - nothing came for five minutes, or the value is missing in the message
 *   - the sender repeats itself: Home Assistant keeps the last value of an
 *     inverter that does not answer. In daylight the power never stands still,
 *     so the same numbers for 20 minutes at 100 W or more are old ones.
 * A retained message says nothing about its age and is left out.
 */

const MINUTE = 60_000;
const SILENT = 5 * MINUTE;
const FROZEN = 20 * MINUTE;
const FROZEN_FROM_W = 100;

const UNIT = "#FFFFD5";
const NONE = "#808080";

const number = (value) => (value === null || value === "" || typeof value === "boolean" || !Number.isFinite(Number(value)) ? null : Number(value));
const tenth = (value) => Math.round(value * 10) / 10;

function objectOf(message) {
  try {
    const value = JSON.parse(String(message));
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** One page: the value from x on, its unit at a fixed place. */
const page = (value, color, x, unit, unitX) => ({
  draw: [{ dt: value === null ? [x, 1, "--", NONE] : [x, 1, String(value), color] }, { dt: [unitX, 1, unit, UNIT] }],
});

export default {
  name: "solar_temperature",
  pretty_name: "Temperature & Solar",
  deviceType: "ulanzi",
  description: "Temperature, solar yield today, solar power now and the total yield, one after the other.",

  settingsSchema: {
    page_seconds: { type: "int", label: "Seconds per page", group: "Show", default: 7, min: 3, max: 60, step: 1 },
    green_today_kwh: { type: "int", label: "Yield today: green above (kWh)", group: "Show", default: 5, min: 0, max: 200, step: 1 },
    green_power_w: { type: "int", label: "Solar power: green above (W)", group: "Show", default: 1500, min: 0, max: 30000, step: 100 },
    temperature_topic: { type: "string", label: "Temperature topic (JSON); empty: no temperature page", group: "Sources", default: "esp32-3/ds18b20/temperature" },
    temperature_field: { type: "string", label: "Name of the temperature in that message", group: "Sources", default: "1" },
    solar_topic: { type: "string", label: "Solar topic (power_w, today_kwh, total_kwh); empty: no solar pages", group: "Sources", default: "home/hsb8/solar/status" },
  },

  async init(context) {
    this._context = context;
    this._cfg = null;
    this._configure(context.settings.all());
    this._unsubscribe = context.settings.subscribe((values) => this._configure(values));
  },

  async destroy(context) {
    this._unsubscribe?.();
    context.mqtt.unsubscribeAll();
  },

  _configure(values) {
    const before = this._cfg;
    const cfg = Object.fromEntries(Object.entries(this.settingsSchema).map(([key, field]) => [key, values[key] ?? field.default]));
    for (const key of ["temperature_topic", "temperature_field", "solar_topic"]) cfg[key] = String(cfg[key]).trim();
    this._cfg = cfg;
    // unsubscribeAll() is for good, so the listener of an older topic stays and is not heard any more.
    if (before?.temperature_topic !== cfg.temperature_topic) {
      this._temperature = null;
      this._listen(cfg.temperature_topic, "temperature_topic", (message, at) => (this._temperature = { message, at }));
    }
    if (before?.solar_topic !== cfg.solar_topic) {
      this._solar = null;
      this._listen(cfg.solar_topic, "solar_topic", (message, at) => {
        const [power, today, total] = [message.power_w, message.today_kwh, message.total_kwh].map(number);
        const last = this._solar;
        const same = last && last.power === power && last.today === today;
        this._solar = { power, today, total, at, movedAt: same ? last.movedAt : at };
      });
    }
  },

  _listen(topic, key, take) {
    if (!topic) return;
    this._context.mqtt.subscribe(topic, (payload, _topic, packet) => {
      if (packet?.retain === true || this._cfg[key] !== topic) return;
      const message = objectOf(payload);
      if (message) take(message, Date.now());
    });
  },

  /** @returns {object[]} the pages there are now, in their order */
  _pages(now) {
    const cfg = this._cfg;
    const pages = [];
    if (cfg.temperature_topic) {
      const { message, at } = this._temperature ?? { message: {}, at: 0 };
      const value = now - at > SILENT || !Object.hasOwn(message, cfg.temperature_field) ? null : number(message[cfg.temperature_field]);
      pages.push(page(value === null ? null : tenth(value), "#1E90FF", 1, "°C", 24));
    }
    if (cfg.solar_topic) {
      const solar = this._solar;
      const old = !solar || now - solar.at > SILENT || (solar.power >= FROZEN_FROM_W && now - solar.movedAt > FROZEN);
      const { power, today, total } = old ? { power: null, today: null, total: null } : solar;
      const mwh = total === null ? null : total / 1000;
      pages.push(
        page(today === null ? null : tenth(today), today > cfg.green_today_kwh ? "#00FF00" : "#FF0000", 1, "kWh", 17),
        page(power === null ? null : Math.round(power), power > cfg.green_power_w ? "#00FF00" : "#FF0000", 3, "W", 21),
        // From 100 on the tenths would run into the unit.
        page(mwh === null ? null : tenth(mwh) < 100 ? tenth(mwh) : Math.round(mwh), "#FFDB15", 1, "MWh", 17),
      );
    }
    return pages.length ? pages : [{ draw: [{ dt: [1, 1, "--", NONE] }] }];
  },

  async render(device) {
    const now = Date.now();
    const turn = this._cfg.page_seconds * 1000;
    const pages = this._pages(now);
    await device.drawCustom(pages[Math.floor(now / turn) % pages.length]);
    return turn - (now % turn);
  },
};
