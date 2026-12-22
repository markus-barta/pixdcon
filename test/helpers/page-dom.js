/**
 * A document just large enough to run the page's gallery in a test (PIXD-212; first PIXD-200): elements built from the
 * markup the page writes, with the attributes, selectors, events and focus it uses. Not a browser: nothing is laid out
 * or drawn, so what a page looks like is not tested with it.
 */
import assert from "node:assert/strict";

const VOID = new Set(["img", "input", "br", "use"]);
const unescape = (/** @type {string} */ s) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");

/** Where the keyboard is, as `document.activeElement` says it. @type {{activeElement: El|null}} */
export const doc = { activeElement: null };

export class El {
  /** @param {string} tag */
  constructor(tag) {
    this.tag = tag;
    /** @type {Map<string, string>} */ this.attrs = new Map();
    /** @type {Array<El|string>} */ this.nodes = [];
    /** @type {El|null} */ this.parent = null;
    this.open = false;
    /** How often the keyboard was put here and with what, and every scroll into view asked of it. */
    this.focused = 0;
    /** @type {unknown} */ this.focusOptions = undefined;
    /** @type {unknown[]} */ this.scrolled = [];
    /** @type {Record<string, string>} */ this.style = {};
    /** @type {Array<{type: string, run: (event: any) => void}>} */ this.listeners = [];
    this.dataset = new Proxy(/** @type {Record<string, string>} */ ({}), {
      get: (_, key) => this.attrs.get(`data-${String(key)}`),
      set: (_, key, value) => Boolean(this.attrs.set(`data-${String(key)}`, String(value))),
    });
  }
  get hidden() { return this.attrs.has("hidden"); }
  set hidden(on) { if (on) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(value) { this.attrs.set("class", String(value)); }
  get id() { return this.attrs.get("id") ?? ""; }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return { contains: (/** @type {string} */ name) => names().includes(name) };
  }
  /** @returns {{firstElementChild: El|null}} a template's content */
  get content() { return { firstElementChild: /** @type {El|undefined} */ (this.nodes.find((node) => node instanceof El)) ?? null }; }
  /** In the document: under an element made as `new El("root")`. */
  get isConnected() {
    /** @type {El} */ let at = this;
    while (at.parent) at = at.parent;
    return at.tag === "root";
  }
  get parentElement() { return this.parent; }
  /** @returns {El[]} its element children, in order */
  get children() { return /** @type {El[]} */ (this.nodes.filter((node) => node instanceof El)); }
  set innerHTML(/** @type {string} */ html) {
    for (const node of this.nodes) if (node instanceof El) node.parent = null;
    this.nodes = [];
    /** @type {El} */ let at = this;
    for (const [, close, tag, attrs, self, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
      if (text !== undefined) {
        if (text.trim()) at.nodes.push(unescape(text));
      } else if (close) {
        assert.equal(at.tag, tag, `</${tag}> closes <${at.tag}>`);
        at = /** @type {El} */ (at.parent);
      } else {
        const child = new El(tag);
        for (const [, name, value] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) child.attrs.set(name, unescape(value ?? ""));
        at.append(child);
        if (!self && !VOID.has(tag)) at = child;
      }
    }
    assert.equal(at, this, `<${at.tag}> is closed`);
  }
  get innerHTML() { return this.nodes.map((node) => (node instanceof El ? `<${node.tag}>` : node)).join(""); }
  /** @returns {string} */
  get textContent() { return this.nodes.map((node) => (node instanceof El ? node.textContent : node)).join(""); }
  set textContent(text) {
    for (const node of this.nodes) if (node instanceof El) node.parent = null;
    this.nodes = text ? [String(text)] : [];
  }
  append(/** @type {El[]} */ ...children) {
    for (const child of children) {
      child.remove();
      this.nodes.push(child);
      child.parent = this;
    }
  }
  replaceChildren(/** @type {El[]} */ ...children) {
    for (const node of this.nodes) if (node instanceof El) node.parent = null;
    this.nodes = [];
    this.append(...children);
  }
  /** @param {string} type @param {(event: any) => void} run */
  addEventListener(type, run) { this.listeners.push({ type, run }); }
  /** An event on this element, heard by it and by everything above it until it is stopped. @param {string} type @param {Record<string, unknown>} [more] */
  fire(type, more = {}) {
    let stopped = false;
    const event = { type, target: this, prevented: false, preventDefault() { event.prevented = true; }, stopPropagation: () => void (stopped = true), ...more };
    /** @type {El|null} */
    let at = this;
    for (; at && !stopped; at = at.parent) for (const { type: of, run } of at.listeners) if (of === type) run(event);
    return event;
  }
  /** A box's or a field's own state. */
  get checked() { return this.attrs.has("checked"); }
  set checked(on) { if (on) this.attrs.set("checked", ""); else this.attrs.delete("checked"); }
  get value() { return this.attrs.get("value") ?? ""; }
  set value(text) { this.attrs.set("value", text); }
  remove() {
    if (this.parent) this.parent.nodes = this.parent.nodes.filter((node) => node !== this);
    this.parent = null;
  }
  /** @param {El} child @param {El|null} before the child it is put in front of; null: at the end */
  insertBefore(child, before) {
    child.remove();
    const at = before ? this.nodes.indexOf(before) : -1;
    this.nodes.splice(at < 0 ? this.nodes.length : at, 0, child);
    child.parent = this;
  }
  getAttribute(/** @type {string} */ name) { return this.attrs.get(name) ?? null; }
  hasAttribute(/** @type {string} */ name) { return this.attrs.has(name); }
  setAttribute(/** @type {string} */ name, /** @type {unknown} */ value) { this.attrs.set(name, String(value)); }
  removeAttribute(/** @type {string} */ name) { this.attrs.delete(name); }
  /** @param {string} selector one compound, e.g. button.btn[data-act="x"]:not([hidden]) @returns {boolean} */
  is(selector) {
    const [, not] = /:not\((.+)\)$/.exec(selector) ?? [];
    if (not && this.is(not)) return false;
    const parts = [...selector.replace(/:not\(.+\)$/, "").matchAll(/^[a-z][a-z0-9]*|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)];
    assert.ok(parts.length > 0, `a selector this document reads: ${selector}`);
    return parts.every(([all, cls, attr, value]) =>
      cls ? this.classList.contains(cls) : attr ? this.attrs.has(attr) && (value === undefined || this.attrs.get(attr) === value.replaceAll("\\", "")) : this.tag === all);
  }
  /** @param {string} selector compounds, each an ancestor of the next @returns {boolean} */
  matches(selector) {
    const compounds = selector.trim().split(/\s+/);
    if (!this.is(/** @type {string} */ (compounds.pop()))) return false;
    for (let up = this.parent; up && compounds.length; up = up.parent) if (up.is(/** @type {string} */ (compounds.at(-1)))) compounds.pop();
    return compounds.length === 0;
  }
  /** @param {string} selector @returns {El|null} */
  closest(selector) { return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null); }
  /** @param {unknown} other */
  contains(other) {
    for (let at = /** @type {any} */ (other); at; at = at.parent) if (at === this) return true;
    return false;
  }
  /** @param {string} selector @returns {El[]} */
  querySelectorAll(selector) {
    return this.nodes.flatMap((node) => (node instanceof El ? [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)] : []));
  }
  /** @param {string} selector @returns {any} */
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  /** @param {unknown} [options] */
  focus(options) {
    this.focused += 1;
    this.focusOptions = options;
    doc.activeElement = this;
  }
  /** @param {unknown} [options] */
  scrollIntoView(options) { this.scrolled.push(options); }
  showModal() { this.open = true; }
  close() {
    if (!this.open) return;
    this.open = false;
    this.fire("close");
  }
  /** What a person reads in it: its text, without what is hidden. @returns {string} */
  get shown() {
    if (this.hidden) return "";
    return this.nodes.map((node) => (node instanceof El ? node.shown : node)).join(" ").replace(/\s+/g, " ").trim();
  }
}

/**
 * Make it the document of the page's modules, which are imported after this and find it as a browser's.
 * @returns {void}
 */
export function install() {
  Object.assign(globalThis, {
    document: { createElement: (/** @type {string} */ tag) => new El(tag), addEventListener() {}, get activeElement() { return doc.activeElement; } },
    window: { getComputedStyle: () => ({ gridTemplateColumns: "1px 1px 1px 1px" }) },
    Element: El, HTMLElement: El,
    HTMLImageElement: class { static [Symbol.hasInstance](/** @type {any} */ el) { return el?.tag === "img"; } },
    HTMLSelectElement: class { static [Symbol.hasInstance](/** @type {any} */ el) { return el?.tag === "select"; } },
  });
}
