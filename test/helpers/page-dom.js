/**
 * A document just large enough to run the frames page's own code in a test (PIXD-200): elements built from the
 * markup the page writes, with the attributes, selectors, focus and scrolling its painters and handlers use. Not a
 * browser: nothing is laid out or drawn, so what a page looks like is not tested with it.
 *
 * What it knows of layout is what the chooser asks: `offsetTop` of a tile (six to a row, as the grid is at its
 * widest), and `scrollTop`, which only the page sets.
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
    this.scrollTop = 0;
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
  /**
   * Six tiles to a row, each row 180 px under the one before: all the chooser asks of the layout. A row is 18 px
   * taller when one of its tiles says where it is hidden in more than 40 characters (a line that wraps once more).
   */
  get offsetTop() {
    const tiles = /** @type {El[]} */ (this.parent?.nodes.filter((node) => node instanceof El && node.tag === this.tag) ?? []);
    const row = Math.floor(Math.max(0, tiles.indexOf(this)) / 6);
    let top = 0;
    for (let above = 0; above < row; above += 1)
      top += 180 + (tiles.slice(above * 6, above * 6 + 6).some((tile) => (tile.querySelector(".pp-where")?.textContent ?? "").length > 40) ? 18 : 0);
    return top;
  }
  /** Where it is in the window: a tile by its row and how far its list is scrolled; the list itself 400 px high from 0. */
  getBoundingClientRect() {
    const scroller = this.parent?.closest(".pp-body");
    const top = scroller ? this.offsetTop - scroller.scrollTop : 0;
    return { top, bottom: top + (scroller ? 180 : 400) };
  }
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
  append(/** @type {El} */ child) { this.nodes.push(child); child.parent = this; }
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
    // As a browser: the keyboard's place is scrolled into sight, unless that is asked not to happen.
    const scroller = this.parent?.closest(".pp-body");
    if (scroller && !(/** @type {any} */ (options)?.preventScroll) && (this.offsetTop < scroller.scrollTop || this.offsetTop + 180 > scroller.scrollTop + 400)) scroller.scrollTop = this.offsetTop;
    this.focused += 1;
    // (As a value of this file's realm: the page's code runs in another.)
    this.focusOptions = options === undefined ? undefined : JSON.parse(JSON.stringify(options));
    doc.activeElement = this;
  }
  /** @param {unknown} [options] */
  scrollIntoView(options) { this.scrolled.push(options === undefined ? undefined : JSON.parse(JSON.stringify(options))); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  /** What a person reads in it: its text, without what is hidden. @returns {string} */
  get shown() {
    if (this.hidden) return "";
    return this.nodes.map((node) => (node instanceof El ? node.shown : node)).join(" ").replace(/\s+/g, " ").trim();
  }
}

/** @param {string} html one element @returns {El} as the page's `fromHtml` builds it */
export function fromHtml(html) {
  const template = new El("template");
  template.innerHTML = html.trim();
  return /** @type {El} */ (template.content.firstElementChild);
}

/** `CSS.escape` for the names the page looks for: none of them needs escaping. */
export const CSS = { escape: (/** @type {string} */ text) => text };
