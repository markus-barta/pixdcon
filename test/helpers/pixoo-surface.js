/**
 * The Pixoo surface a scene's render() gets, drawing into memory only.
 *
 * Scene tests read the 64×64 RGB picture from `surface.buf`. push() keeps
 * nothing and sends nothing; setBrightness() records the level in
 * `surface.brightness`. Tests may replace either method.
 */

import { createPixooSurface } from "../../src/scenes/v1-device-facade.js";
import { loadV1Font } from "../../src/scenes/v1-shared.js";
import { sinkDriver } from "./scene-context.js";

/**
 * @param {string} [name] device name the scene sees as `deviceName`
 * @returns {Promise<any>} the surface, with `buf` and `brightness`
 */
export async function memoryPixooSurface(name = "pixoo-test") {
  /** @type {number[]} */
  const brightness = [];
  const surface = createPixooSurface(
    { name, address: "127.0.0.1" },
    {
      driver: sinkDriver(),
      async show() {},
      async requestBrightness(level) {
        brightness.push(level);
        return true;
      },
    },
    await loadV1Font(),
  );
  return Object.assign(surface, { brightness });
}
