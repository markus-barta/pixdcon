/** PIXD-190. One atomically published file per variant. Read only the
 * small header at startup. The BMP digest is verified before delivery.
 * Map insertion order is LRU, file mtime carries it across restarts.
 */
import { createHash } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

export const RENDER_CACHE_LIMIT_BYTES = 1024 ** 3;
const HEADER = 512;
const FILE = /^[a-f0-9]{64}\.s6$/;
/** @param {Buffer} bmp */
const digest = (bmp) => createHash("sha256").update(bmp).digest("hex");
/** @typedef {{key:string,guid:string,look:string,mixing:string,at:number,kind:string}} Variant */
/** @typedef {Variant & {bytes:number,hash:string,version:string,geometry?:string}} Entry */

export class RenderCache {
  /** @param {string} dir @param {string} version @param {number} [limitBytes] */
  constructor(dir, version, limitBytes = RENDER_CACHE_LIMIT_BYTES) {
    this.dir = join(dir, "spectra");
    this.version = version;
    this.limitBytes = limitBytes;
    this.bytes = 0;
    /** @type {Map<string,Entry>} */
    this.entries = new Map();
    /** @type {Map<string,Buffer>} */
    this.hot = new Map();
    this.tail = Promise.resolve();
  }

  /** Serialize publication, touch, eviction and deletion, never rendering.
   * @template T @param {()=>Promise<T>} fn */
  async #exclusive(fn) {
    const previous = this.tail;
    const { promise, resolve } = Promise.withResolvers();
    this.tail = promise;
    await previous;
    try {
      return await fn();
    } finally {
      resolve(undefined);
    }
  }

  /** @param {string} key */
  file(key) {
    if (!FILE.test(key + ".s6")) throw new Error("Invalid render key");
    return join(this.dir, key + ".s6");
  }

  async start() {
    await mkdir(this.dir, { recursive: true });
    const rows = [];
    for (const name of await readdir(this.dir)) {
      const file = join(this.dir, name);
      if (/^[a-f0-9]{64}\.s6\.tmp$/.test(name)) {
        await unlink(file);
        continue;
      }
      if (!FILE.test(name)) continue;
      const fd = await open(file, "r");
      try {
        const { size, mtimeMs } = await fd.stat();
        const header = Buffer.alloc(HEADER);
        await fd.read(header, 0, HEADER, 0);
        const row = JSON.parse(header.toString().trim());
        if (
          row.version !== this.version ||
          row.key + ".s6" !== name ||
          row.bytes !== size ||
          size <= HEADER ||
          size > this.limitBytes ||
          typeof row.guid !== "string" ||
          typeof row.mixing !== "string" ||
          typeof row.look !== "string" ||
          !Number.isFinite(row.at)
        )
          throw new Error("Obsolete render");
        rows.push({ row, mtimeMs });
      } catch {
        await unlink(file);
      } finally {
        await fd.close();
      }
    }
    for (const { row } of rows.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      this.entries.set(row.key, row);
      this.bytes += row.bytes;
    }
    await this.#trim(0);
  }

  /** @param {Entry} row */
  async #drop(row) {
    try {
      await unlink(this.file(row.key));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT")
        throw error;
    }
    this.entries.delete(row.key);
    this.hot.delete(row.key);
    this.bytes -= row.bytes;
  }
  /** @param {number} extra */
  async #trim(extra) {
    for (const row of this.entries.values()) {
      if (this.bytes + extra <= this.limitBytes) break;
      await this.#drop(row);
    }
  }
  /** @param {string} key @param {Buffer} bmp */
  #remember(key, bmp) {
    this.hot.set(key, bmp);
    if (this.hot.size > 3) this.hot.delete([...this.hot.keys()][0]);
  }
  /** @param {string} key @param {string} [geometry] */
  get(key, geometry) {
    return this.#exclusive(async () => {
      const row = this.entries.get(key);
      if (!row) return null;
      // The logical key includes source, smart version, aspect and manual
      // override. Check the actual focus / automatic crop too: a previous
      // analysis failure can resolve differently after a fresh detection.
      if (row.geometry !== geometry) {
        await this.#drop(row);
        return null;
      }
      const file = this.file(key);
      try {
        let bmp = this.hot.get(key);
        if (!bmp) {
          bmp = (await readFile(file)).subarray(HEADER);
          if (bmp.length + HEADER !== row.bytes || digest(bmp) !== row.hash)
            throw new Error("Invalid render");
          this.#remember(key, bmp);
        }
        const now = new Date();
        await utimes(file, now, now);
        this.entries.delete(key);
        this.entries.set(key, row);
        return bmp;
      } catch {
        await this.#drop(row);
        return null;
      }
    });
  }

  /** @param {Variant} variant @param {Buffer} bmp @param {string} [geometry] */
  put(variant, bmp, geometry) {
    return this.#exclusive(async () => {
      const { key } = variant;
      const bytes = HEADER + bmp.length;
      if (bytes > this.limitBytes || this.entries.has(key)) return;
      const row = {
        ...variant,
        version: this.version,
        bytes,
        hash: digest(bmp),
        geometry,
      };
      const header = Buffer.alloc(HEADER, 32);
      const json = JSON.stringify(row);
      if (Buffer.byteLength(json) > HEADER)
        throw new Error("Render metadata too large");
      header.write(json);
      const file = this.file(key);
      await this.#trim(bytes);
      try {
        await writeFile(file + ".tmp", Buffer.concat([header, bmp]));
        await rename(file + ".tmp", file);
      } catch (error) {
        try {
          await unlink(file + ".tmp");
        } catch {}
        throw error;
      }
      this.bytes += bytes;
      this.entries.set(key, row);
      this.#remember(key, bmp);
    });
  }
  /** @param {string} [guid] */
  clear(guid) {
    return this.#exclusive(async () => {
      let deleted = 0;
      for (const row of this.entries.values())
        if (guid === undefined || row.guid === guid) {
          await this.#drop(row);
          deleted++;
        }
      return { deleted };
    });
  }
  stats() {
    const photos = new Set(
      [...this.entries.values()]
        .filter((e) => e.kind !== "card")
        .map((e) => e.guid),
    ).size;
    return {
      bytes: this.bytes,
      limitBytes: this.limitBytes,
      entries: this.entries.size,
      photos,
    };
  }
}
