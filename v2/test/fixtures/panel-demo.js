/**
 * panel-demo: a small Pixoo scene that exists only for tests.
 *
 * It is the "real scene with settings and MQTT input" of the test stack
 * (test/helpers/harness.js) and of test/contract/scene-instances.test.js. It
 * is not a shipped scene: nothing under scenes/ or in dev config refers to it,
 * and it imports nothing: it only uses the `context` and `device` it is given
 * (context: src/scenes/v1-scene-adapter.js, device: src/scenes/v1-device-facade.js),
 * so the same file runs under v1's loader and under v2's adapter.
 *
 * Input:
 *   pixdcon-test/panel-demo/status   retained JSON {online, level?, heartbeat_s?}
 *     online       boolean, required; anything else is ignored
 *     level        0 to 100: how much of the status strip is lit; missing or
 *                  out of range lights the whole strip
 *     heartbeat_s  seconds between two status messages (default 10). A status
 *                  older than three beats counts as offline. Its age is
 *                  measured from when it was received: any time the sender
 *                  puts into the message belongs to another clock.
 *   pixdcon-test/panel-demo/show     live JSON {value, color?}
 *     value        integer 1 to 10: side of the block, in units of `scale`
 *     color        "#rrggbb" (default #ffcc00)
 *
 * Picture (64×64, black background):
 *   rows 0 to 3    status strip: offline = dark red, whole width;
 *                  online = green, `level` percent of the width
 *   from (2, 8)    while a value is shown (for `hold_ms` after its message):
 *                  a square of value × scale pixels in the message's colour
 *   `colored` off draws both in grey and white instead.
 *
 * render() returns 200 while a value is shown and 60 otherwise. Nothing is
 * random, and time comes from Date.now() only, so a test that controls the
 * clock controls the picture.
 *
 * Owner: shared-scene fixtures (W5).
 */

const STATUS_TOPIC = "pixdcon-test/panel-demo/status";
const SHOW_TOPIC = "pixdcon-test/panel-demo/show";
const HEARTBEAT_S = 10;

/**
 * @typedef {object} Status
 * @property {boolean} online
 * @property {number|null} level
 * @property {number} heartbeat_s
 */

/**
 * @typedef {object} Shown
 * @property {number} value
 * @property {number[]} color
 */

/**
 * What the scene uses of ctx (v1-scene-adapter.js).
 *
 * @typedef {object} Context
 * @property {{all: () => Record<string, unknown>, subscribe: (cb: (values: Record<string, unknown>) => unknown) => () => void}} settings
 * @property {{subscribe: (topic: string, cb: (payload: string) => unknown) => void, unsubscribeAll: () => void}} mqtt
 */

/**
 * What the scene uses of the Pixoo surface (v1-device-facade.js).
 *
 * @typedef {object} Device
 * @property {(x: number, y: number, r: number, g: number, b: number) => void} _setPixel
 * @property {() => Promise<void>} clear
 * @property {() => Promise<void>} push
 * @property {(level: number) => Promise<boolean>} setBrightness
 */

/** @param {string} text @returns {unknown} undefined when it is not JSON */
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** @param {unknown} hex @returns {number[]|null} */
function parseColor(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) return null;
  return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
}

/** @param {Device} device @param {number} x0 @param {number} y0 @param {number} w @param {number} h @param {number[]} color */
function fill(device, x0, y0, w, h, color) {
  for (let y = y0; y < y0 + h; y++)
    for (let x = x0; x < x0 + w; x++)
      device._setPixel(x, y, color[0], color[1], color[2]);
}

export default {
  name: "panel-demo",
  pretty_name: "Panel Demo",
  deviceType: "pixoo",
  description: "Test fixture: a status strip and a block from MQTT",

  settingsSchema: {
    hold_ms: {
      type: "int",
      label: "Hold (ms)",
      group: "Timing",
      default: 15000,
      min: 5000,
      max: 60000,
      step: 1000,
    },
    brightness: {
      type: "int",
      label: "Brightness",
      group: "Display",
      default: 100,
      min: 1,
      max: 100,
      step: 5,
    },
    scale: {
      type: "int",
      label: "Block scale",
      group: "Display",
      default: 3,
      min: 2,
      max: 5,
      step: 1,
    },
    colored: {
      type: "boolean",
      label: "Colored",
      group: "Display",
      default: true,
    },
  },

  // Per device: init() sets every field on the instance. The values here are
  // only what an instance reads before init and after destroy.
  /** @type {Record<string, unknown>|null} */
  _settings: null,
  /** @type {(() => void)|null} */
  _unsubscribeSettings: null,
  /** @type {Status|null} */
  _status: null,
  /** @type {number|null} */
  _statusAt: null,
  /** @type {Shown|null} */
  _shown: null,
  _shownAt: 0,
  /** @type {number|null} */
  _brightness: null,
  _released: false,

  /** @param {Context} context */
  async init(context) {
    this._released = false;
    this._status = null;
    this._statusAt = null;
    this._shown = null;
    this._shownAt = 0;
    this._brightness = null;
    this._settings = context.settings.all();
    this._unsubscribeSettings = context.settings.subscribe((values) => {
      this._settings = values;
    });

    context.mqtt.subscribe(STATUS_TOPIC, (payload) => {
      if (this._released) return;
      const data = /** @type {Record<string, unknown>|null} */ (parse(payload));
      if (!data || typeof data !== "object" || typeof data.online !== "boolean")
        return;
      const { level, heartbeat_s: beat } = data;
      this._status = {
        online: data.online,
        level:
          typeof level === "number" && level >= 0 && level <= 100
            ? level
            : null,
        heartbeat_s:
          typeof beat === "number" && beat > 0 && Number.isFinite(beat * 3000)
            ? beat
            : HEARTBEAT_S,
      };
      this._statusAt = Date.now();
    });

    context.mqtt.subscribe(SHOW_TOPIC, (payload) => {
      if (this._released) return;
      const data = /** @type {Record<string, unknown>|null} */ (parse(payload));
      if (!data || typeof data !== "object") return;
      const { value } = data;
      if (typeof value !== "number" || !Number.isInteger(value)) return;
      if (value < 1 || value > 10) return;
      this._shown = { value, color: parseColor(data.color) ?? [255, 204, 0] };
      this._shownAt = Date.now();
    });
  },

  /** @param {number} now */
  _online(now) {
    return (
      this._status?.online === true &&
      this._statusAt !== null &&
      now - this._statusAt < this._status.heartbeat_s * 3000
    );
  },

  /** @param {Device} device @returns {Promise<number>} ms until the next frame */
  async render(device) {
    const settings = this._settings ?? {};
    const now = Date.now();
    const colored = settings.colored !== false;

    const brightness =
      typeof settings.brightness === "number" ? settings.brightness : 100;
    if (brightness !== this._brightness) {
      await device.setBrightness(brightness);
      this._brightness = brightness;
    }

    await device.clear();

    if (this._online(now)) {
      const level = this._status?.level ?? 100;
      const lit = Math.round((level / 100) * 64);
      fill(device, 0, 0, lit, 4, colored ? [24, 160, 72] : [255, 255, 255]);
    } else {
      fill(device, 0, 0, 64, 4, colored ? [96, 24, 24] : [96, 96, 96]);
    }

    const hold =
      typeof settings.hold_ms === "number" ? settings.hold_ms : 15000;
    const shown =
      this._shown && now - this._shownAt <= hold ? this._shown : null;
    if (shown) {
      const scale = typeof settings.scale === "number" ? settings.scale : 3;
      const side = shown.value * scale;
      fill(device, 2, 8, side, side, colored ? shown.color : [255, 255, 255]);
    }

    await device.push();
    return shown ? 200 : 60;
  },

  /** @param {Context} [context] */
  async destroy(context) {
    this._released = true;
    this._unsubscribeSettings?.();
    this._unsubscribeSettings = null;
    context?.mqtt?.unsubscribeAll?.();
    this._status = null;
    this._statusAt = null;
    this._shown = null;
    this._shownAt = 0;
  },
};
