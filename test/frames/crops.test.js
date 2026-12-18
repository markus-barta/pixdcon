import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as preview from "../../web/frames/crop-preview.js";
import { reason } from "../../web/frames/api.js";
import { esc } from "../../web/js/format.js";

const source = await readFile(
  new URL("../../web/frames/crops.js", import.meta.url),
  "utf8",
);

// The VM runs the real scan and makeRow handlers. Only the DOM surface they
// use is stubbed, including capture and the half-scale preview bounds.
class Element {
  /** @type {Map<string, Element>} */
  slots = new Map();
  /** @type {Element[]} */
  children = [];
  /** @type {Record<string, Function>} */
  events = {};
  /** @type {Record<string, string>} */
  dataset = {};
  style = { cssText: "" };
  classList = {
    toggle: (/** @type {string} */ name, /** @type {boolean} */ on) => {
      this.className = on ? name : "";
    },
  };
  innerHTML = "";
  className = "";
  textContent = "";
  value = "";
  checked = false;
  open = false;
  isConnected = true;
  captured = 0;
  setAttribute() {}
  focus() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    this.events.close();
  }
  remove() {
    this.isConnected = false;
  }
  replaceChildren() {
    this.children = [];
  }
  append(/** @type {Element} */ child) {
    this.children.push(child);
  }
  querySelector(/** @type {string} */ selector) {
    const node = this.slots.get(selector) ?? new Element();
    this.slots.set(selector, node);
    return node;
  }
  querySelectorAll() {
    return [this.querySelector("button")];
  }
  addEventListener(
    /** @type {string} */ name,
    /** @type {Function} */ listener,
  ) {
    this.events[name] = listener;
  }
  setPointerCapture(/** @type {number} */ id) {
    this.captured = id;
  }
  hasPointerCapture(/** @type {number} */ id) {
    return this.captured === id;
  }
  getBoundingClientRect() {
    return { width: 400, height: 200 };
  }
}

test("crop review: shape, filter, pointer resize and drag, keys, save/reset and close during scan", async () => {
  const host = new Element();
  const base = "/api/v2/frames/clients/paper";
  const photos = ["a", "b"].map((guid) => ({ guid, taken: "2026-01-01" }));
  const decision = {
    source: "synthetic",
    aspect: "3x4",
    shape: { width: 600, height: 800 },
    image: { width: 800, height: 400 },
    faces: [],
    mode: "crop",
    rule: "content",
    share: 0.375,
    crop: { left: 250, top: 0, width: 300, height: 400 },
  };
  const stale = Promise.withResolvers();
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const requested = Promise.withResolvers();
  /** @type {string[]} */
  const gets = [];
  /** @type {unknown[]} */
  const writes = [];
  let refreshed = 0;
  const inspect = runInNewContext(
    source
      .slice(source.indexOf("function makeRow"))
      .replace("export async", "async") + "\ninspectCrops",
    {
      ...preview,
      reason,
      esc,
      document: { createElement: () => new Element() },
      async call(
        /** @type {string} */ method,
        /** @type {string} */ path,
        /** @type {any} */ body,
      ) {
        if (method === "GET") {
          gets.push(path);
          if (path.includes("/photos")) return { photos };
          if (path.endsWith("/a")) {
            started.resolve(undefined);
            return stale.promise;
          }
          if (path.endsWith("landscape")) {
            requested.resolve(undefined);
            return late.promise;
          }
        } else {
          assert.equal(method, "PUT");
          writes.push(structuredClone({ path, body }));
        }
        const guid = path.includes("/a?") ? "a" : "b";
        return {
          ...decision,
          guid,
          exceptions: guid === "a" ? ["low confidence"] : [],
          ...(body?.crop ? { rule: "manual", crop: body.crop } : {}),
        };
      },
    },
  );
  const initial = inspect(host, { name: "paper" }, () => refreshed++);
  const dialog = host.children[0];
  const shape = dialog.querySelector("select");
  const list = dialog.querySelector(".sc-list");
  await started.promise;
  assert.match(dialog.innerHTML, /Portrait[\s\S]*Landscape/);
  shape.value = "portrait";
  await shape.events.change();
  stale.reject(new Error("obsolete"));
  await initial;
  assert.deepEqual(
    gets,
    [
      "/photos",
      "/crops/a",
      "/photos?shape=portrait",
      "/crops/a?shape=portrait",
      "/crops/b?shape=portrait",
    ].map((path) => base + path),
  );
  assert.deepEqual(
    list.children.map((row) => row.dataset.exception),
    ["1", "0"],
  );
  const filter = dialog.querySelector("input");
  filter.checked = true;
  filter.events.change();
  assert.equal(list.className, "exceptions");
  const row = list.children[0];
  const click = (/** @type {string} */ crop) =>
    row.events.click({ target: { dataset: { crop } } });
  await click("edit");
  assert.match(row.innerHTML, /sc-grip/);
  const drag = (
    /** @type {boolean} */ resize,
    /** @type {number} */ x,
    /** @type {number} */ y,
  ) => {
    row.events.pointerdown({
      isPrimary: true,
      pointerId: 7,
      clientX: 0,
      clientY: 0,
      target: { closest: () => true, matches: () => resize },
    });
    row.events.pointermove({ pointerId: 7, clientX: x, clientY: y });
    row.events.lostpointercapture();
  };
  drag(true, -30, 0);
  drag(false, 12, 20);
  for (const key of ["ArrowRight", "ArrowDown"]) {
    row.events.keydown({
      key,
      shiftKey: key === "ArrowDown",
      preventDefault() {},
      target: { matches: () => true },
    });
  }
  const crop = { left: 282, top: 40, width: 246, height: 328 };
  assert.equal(
    row.querySelector(".sc-window").style.cssText,
    preview.position(crop, decision.image),
  );
  await click("save");
  assert.match(row.innerHTML, /Reset to automatic/);
  await click("reset");
  assert.doesNotMatch(row.innerHTML, /Reset to automatic/);
  assert.deepEqual(
    writes,
    [crop, null].map((crop) => ({
      path: base + "/crops/a?shape=portrait",
      body: { source: "synthetic", aspect: "3x4", crop },
    })),
  );
  assert.equal(refreshed, 2);
  shape.value = "landscape";
  const scan = shape.events.change();
  await requested.promise;
  dialog.querySelector("button").events.click();
  late.resolve({ ...decision, guid: "a", exceptions: [] });
  await scan;
  assert.ok(!dialog.isConnected);
  assert.equal(list.children.length, 0);
  assert.equal(gets.at(-1), base + "/crops/a?shape=landscape");
});
