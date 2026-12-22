/**
 * The battery on a frame's page, as the page works it (web/frames/frames.js; PIXD-219): the section's painter, the
 * record it asks for, the days under the interval's choices, the two questions about the batteries, the curve's
 * crosshair and the head chip's address. The page's own functions run here with stand-ins for the document; what
 * they say is battery.js's (test/frames/battery.test.js).
 *
 * Owner: UI worker.
 */

process.env.TZ = "Europe/Vienna";

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

/** @type {any} */
const battery = await import(new URL("../../web/frames/battery.js", import.meta.url).href);
/** @type {any} */
const { setAttr, setHtml } = await import(new URL("../../web/js/dom.js", import.meta.url).href);
/** @type {any} */
const { reason } = await import(new URL("../../web/frames/api.js", import.meta.url).href);
const source = await readFile(new URL("../../web/frames/frames.js", import.meta.url), "utf8");

const MIN = 60_000;
const DAY = 86_400_000;
const NOW = new Date("2026-12-22T21:00:00+01:00").getTime();
const text = (/** @type {string} */ html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** The source of one top-level function of the page. @param {string} name */
function fn(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `function ${name}`);
  const end = source.indexOf("\n}\n", start);
  assert.ok(end > start, `the end of ${name}`);
  return source.slice(start, end + 2);
}

/** The least of an element these functions use. @param {Record<string, any>} [extra] @returns {any} */
function el(extra = {}) {
  const attrs = new Map();
  return {
    hidden: false, innerHTML: "", textContent: "", className: "", dataset: {}, style: {}, isConnected: true, offsetParent: {},
    focused: 0, scrolled: /** @type {unknown[]} */ ([]), focusOptions: /** @type {unknown} */ (undefined),
    getAttribute: (/** @type {string} */ name) => attrs.get(name) ?? null,
    hasAttribute: (/** @type {string} */ name) => attrs.has(name),
    setAttribute: (/** @type {string} */ name, /** @type {unknown} */ value) => void attrs.set(name, String(value)),
    removeAttribute: (/** @type {string} */ name) => void attrs.delete(name),
    querySelector: () => null, querySelectorAll: () => [], closest: () => null, contains: () => false,
    focus(/** @type {unknown} */ options) { this.focused += 1; this.focusOptions = options === undefined ? undefined : JSON.parse(JSON.stringify(options)); },
    scrollIntoView(/** @type {unknown} */ options) { this.scrolled.push(options === undefined ? undefined : JSON.parse(JSON.stringify(options))); },
    replaceChildren(/** @type {any[]} */ ...nodes) { this.textContent = nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(""); },
    ...extra,
  };
}
/** Stands in for HTMLElement and its kin where the page asks `instanceof`: whatever has attributes is one. */
class Duck {
  /** @param {any} value */
  static [Symbol.hasInstance](value) { return typeof value?.getAttribute === "function"; }
}

const COST = { wake: { percent: 0.017, low: 0.012, high: 0.023, n: 22 }, picture: { percent: 0.06, low: 0.052, high: 0.069, n: 268 }, day: { percent: 0.4, low: 0.3, high: 0.55 } };
/** @param {any} [more] @returns {any} an OpenPaper frame's battery on an ordinary day */
const power = (more = {}) => ({
  percent: 70, estimated: true, volts: 6.43, usb: false, charging: false, level: "ok", at: NOW - 4 * MIN,
  batteries: { kind: "alkaline", cells: 4, since: NOW - 6 * DAY }, record: { from: NOW - 6 * DAY, wakes: 390, pictures: 380 }, cost: COST,
  plan: { wakesPerDay: 64, picturesPerDay: 64, paused: false }, empty: { likely: NOW + 13.5 * DAY, from: NOW + 10.6 * DAY, to: NOW + 16 * DAY }, learning: null, ...more,
});
/** @param {any} [more] @returns {any} what the page keeps of a card's battery (frames.js newCard) */
const kept = (more = {}) => ({ sig: "", points: null, curve: null, asking: false, askedAt: 0, error: "", busy: false, kind: null, note: null, said: null, hover: null, keys: false, ...more });
const ASKS = { password: "op-password", remove: "remove", kind: "pw-kind", fresh: "pw-fresh" };

test("battery page: what a person tells of the batteries asks in place; only a kind, and new batteries once confirmed, are sent, one request at a time", async () => {
  /** @param {(method: string, path: string, body: any) => any} [answer] @param {any} [frame] */
  const rig = (answer = () => ({ power: power({ percent: 100 }) }), frame = { name: "paper 1", type: "openpaper", power: power() }) => {
    /** @type {Array<[string, string, any]>} */ const requests = [];
    /** @type {string[]} */ const focused = [];
    /** @type {string[]} */ const painted = [];
    /** @type {any[]} */ const updated = [];
    /** @type {Array<[string, string]>} */ const said = [];
    let refreshed = 0;
    /** @type {any} */
    const card = { frame, ask: "", removing: false, power: kept(), el: el({ contains: () => true }) };
    const cards = new Map([[frame.name, card]]);
    const action = runInNewContext(`${fn("askOn")}\n${fn("powerAction")}\npowerAction`, {
      ASKS, reason, powerOf: battery.powerOf, data: {}, cards, Date, document: { activeElement: {} },
      call: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
        requests.push([method, path, JSON.parse(JSON.stringify(body))]);
        return answer(method, path, body);
      },
      cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => el({ focus: () => void focused.push(selector) }),
      paintAdmin() {}, paintRemove() {},
      paintBatteries: (/** @type {any} */ c) => void painted.push(`${c.ask}|${c.power.busy}|${c.power.kind}`),
      updateCard: (/** @type {any} */ c) => void updated.push(c.frame.power),
      refresh: async () => void (refreshed += 1),
      say: (/** @type {string} */ words, /** @type {string} */ tone) => void said.push([words, tone]),
    });
    const button = (/** @type {string} */ kind) => el({ dataset: kind ? { kind } : {} });
    return { action, card, requests, focused, painted, updated, said, button, refreshed: () => refreshed };
  };

  // "Another kind" opens its question in place: nothing is sent, and the keyboard is on Cancel.
  const a = rig();
  await a.action("pw-kind", a.card, a.button(""));
  assert.deepEqual([a.card.ask, a.requests.length, a.focused.at(-1)], ["kind", 0, '.pw-bat [data-act="pw-no"]']);
  // Cancel takes it back, and the keyboard goes to the button that asked.
  await a.action("pw-no", a.card, a.button(""));
  assert.deepEqual([a.card.ask, a.requests.length, a.focused.at(-1)], ["", 0, '[data-act="pw-kind"]']);
  await a.action("pw-no", a.card, a.button(""));
  assert.equal(a.focused.length, 2, "nothing is open: Cancel does nothing");
  // A kind is sent as it is chosen, also as the answer to the question a frame asks by itself (no question of the page's is open then).
  await a.action("pw-kind-set", a.card, a.button("nimh"));
  assert.deepEqual(a.requests, [["POST", "/api/v2/frames/clients/paper%201/power", { batteries: { kind: "nimh" } }]]);
  assert.deepEqual([a.card.power.note.text, a.card.power.note.tone, a.card.power.busy, a.refreshed()], ["Kind of batteries saved", "ok", false, 1]);
  // pixdcon's answer is the battery as it stands now: shown at once, before the overview follows.
  assert.deepEqual([a.card.frame.power.percent, a.updated.at(-1).percent], [100, 100]);
  assert.deepEqual(a.painted.slice(-1), ["|true|null"], "while it is on its way the buttons are marked");
  await a.action("pw-kind-set", a.card, a.button(""));
  assert.equal(a.requests.length, 1, "a button without a kind sends nothing");

  // "New batteries put in" asks first. Its yes without the open question (a stale button) sends nothing.
  const b = rig();
  await b.action("pw-fresh-yes", b.card, b.button(""));
  assert.equal(b.requests.length, 0);
  await b.action("pw-pick", b.card, b.button("lithium"));
  assert.equal(b.card.power.kind, null, "a kind is picked only inside that question");
  await b.action("pw-fresh", b.card, b.button(""));
  assert.deepEqual([b.card.ask, b.requests.length, b.focused.at(-1)], ["fresh", 0, '.pw-bat [data-act="pw-no"]']);
  // The kind of the new ones is picked in the question; then yes sends both at once.
  await b.action("pw-pick", b.card, b.button("lithium"));
  assert.deepEqual([b.card.power.kind, b.painted.at(-1), b.requests.length], ["lithium", "fresh|false|lithium", 0]);
  await b.action("pw-fresh-yes", b.card, b.button(""));
  assert.deepEqual(b.requests, [["POST", "/api/v2/frames/clients/paper%201/power", { batteries: { kind: "lithium", fresh: true } }]]);
  assert.deepEqual([b.card.ask, b.card.power.kind, b.card.power.note.text, b.card.power.note.tone], ["", null, "New batteries: the record starts anew", "ok"]);
  // No other kind picked: the kind they have; a kind that was never told is not made up.
  const c = rig();
  await c.action("pw-fresh", c.card, c.button(""));
  await c.action("pw-fresh-yes", c.card, c.button(""));
  assert.deepEqual(c.requests[0][2], { batteries: { kind: "alkaline", fresh: true } });
  const untold = rig(undefined, { name: "paper", type: "openpaper", power: power({ batteries: { kind: null, cells: 4, since: null } }) });
  await untold.action("pw-fresh", untold.card, untold.button(""));
  await untold.action("pw-fresh-yes", untold.card, untold.button(""));
  assert.deepEqual(untold.requests[0][2], { batteries: { fresh: true } });
  // A question that was opened afresh forgets what was picked in the one before.
  const again = rig();
  await again.action("pw-fresh", again.card, again.button(""));
  await again.action("pw-pick", again.card, again.button("nimh"));
  await again.action("pw-no", again.card, again.button(""));
  await again.action("pw-fresh", again.card, again.button(""));
  assert.equal(again.card.power.kind, null);

  // One request at a time: a second click while the first is on its way sends nothing more.
  /** @type {(value: any) => void} */ let release = () => {};
  const slow = rig(() => new Promise((resolve) => (release = resolve)));
  await slow.action("pw-fresh", slow.card, slow.button(""));
  const first = slow.action("pw-fresh-yes", slow.card, slow.button(""));
  await Promise.resolve();
  assert.equal(slow.card.power.busy, true);
  await slow.action("pw-fresh-yes", slow.card, slow.button(""));
  await slow.action("pw-kind-set", slow.card, slow.button("nimh"));
  await slow.action("pw-no", slow.card, slow.button(""));
  assert.deepEqual([slow.requests.length, slow.card.ask], [1, "fresh"], "nothing else is taken meanwhile, not even Cancel");
  release({ power: power({ percent: 100 }) });
  await first;
  assert.deepEqual([slow.card.power.busy, slow.card.ask], [false, ""]);

  // It did not go through: said in the section, the question still open, to be answered again.
  const failing = rig(() => { throw new Error("pixdcon does not answer"); });
  await failing.action("pw-fresh", failing.card, failing.button(""));
  await failing.action("pw-fresh-yes", failing.card, failing.button(""));
  assert.deepEqual([failing.card.ask, failing.card.power.busy, failing.card.power.note.tone], ["fresh", false, "bad"]);
  assert.match(failing.card.power.note.text, /^Not saved: /);
  assert.equal(failing.card.frame.power.percent, 70, "the battery as it was");
  // In effect but not on disk yet (pixdcon's warning): said as a problem on the page's own line.
  const warned = rig(() => ({ power: power(), warning: "Saved in memory only" }));
  await warned.action("pw-kind-set", warned.card, warned.button("lithium"));
  assert.deepEqual(warned.said, [["Saved in memory only", "bad"]]);
  // A frame that is being removed takes no word about its batteries.
  const going = rig();
  going.card.removing = true;
  await going.action("pw-kind-set", going.card, going.button("lithium"));
  await going.action("pw-fresh", going.card, going.button(""));
  assert.deepEqual([going.requests.length, going.card.ask], [0, ""]);
  // The page's click handler hands every one of these on, and Escape closes the two questions as it closes the others.
  assert.match(fn("onClick"), /else if \(act\?\.startsWith\("pw-"\) && card\) await powerAction\(act, card, button\);/, "only for a frame the page knows");
  assert.match(source, /const ASKS = [^\n]*\{ password: "op-password", remove: "remove", kind: "pw-kind", fresh: "pw-fresh" \}/);
  assert.match(fn("closeOpen"), /cq\(card, `\[data-act="\$\{ASKS\[was\]\}"\]`\)\?\.focus\(\);/);
});

test("battery page: the section's painter writes each slot from the frame as last answered; a frame without a battery has no section; the screen reader hears a change, not the state a card appears with", () => {
  /** @type {Record<string, any>} */ const slots = {};
  /** @type {string[]} */ const order = [];
  const record = el({ contains: () => false });
  const paintPower = runInNewContext(`${fn("paintPower")}\npaintPower`, {
    ...battery, setHtml, document: { activeElement: null },
    cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => (selector === ".pw-rec" ? record : (slots[selector] ??= el())),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    paintWhatIf: () => void order.push("whatIf"),
    paintBatteries: () => void order.push("batteries"),
    paintHover: () => void order.push("hover"),
    paintNote: (/** @type {any} */ slot, /** @type {any} */ note) => void (slot.innerHTML = note ? note.text : ""),
  });
  const points = Array.from({ length: 7 }, (_, i) => ({ at: NOW - (6 - i) * DAY - 4 * MIN, percent: 100 - 5 * i, volts: 6.6 - 0.03 * i }));
  /** @type {any} */
  const card = { frame: { name: "paper", type: "openpaper", power: power() }, power: kept({ points }) };
  paintPower(card, NOW);
  assert.equal(slots[".pw"].hidden, false);
  assert.equal(text(slots[".pw-top"].innerHTML), "70 % 6.43 V Lasts until about 5 Jan most likely between 2 and 7 Jan");
  assert.deepEqual([slots[".pw-note"].hidden, slots[".pw-note"].innerHTML], [true, ""]);
  assert.deepEqual([slots[".pw-costs"].hidden, text(slots[".pw-costs"].innerHTML)], [false, "A new picture 0.08 % about 1 300 from a full set A wake-up without one 0.02 % A day as it is set 5.3 % 64 pictures"]);
  assert.match(record.innerHTML, /^<div class="pw-plot" role="img" tabindex="0" data-act="pw-plot" aria-label="Charge since 16 Dec: from 100 % to 70 %; reckoned to last until about 5 Jan\."/);
  assert.equal(record.hidden, false);
  assert.equal(card.power.curve.points.length, 7);
  assert.deepEqual(order, ["whatIf", "batteries", "hover"], "the days under the interval's choices first; a curve drawn anew gets its crosshair again");
  // The state the card appears with is not news; a change is said once.
  assert.deepEqual([slots[".pw-live"]?.textContent ?? "", card.power.said], ["", ""]);
  card.frame = { ...card.frame, power: power({ percent: 17, level: "low" }) };
  paintPower(card, NOW);
  assert.equal(slots[".pw-live"].textContent, "The battery is low.");
  slots[".pw-live"].textContent = "";
  paintPower(card, NOW);
  assert.equal(slots[".pw-live"].textContent, "", "not said again");
  // The same record gives the same picture: it is not written anew, and its crosshair is left alone.
  order.length = 0;
  paintPower(card, NOW);
  assert.deepEqual(order, ["whatIf", "batteries"]);
  // Drawn anew (the frame woke: one more measurement) the crosshair stands where it stood, by the pointer as by the keyboard while that is still on the plot.
  card.power.points = [...points, { at: NOW - MIN, percent: 69, volts: 6.42 }];
  [card.power.hover, card.power.keys] = [0.4, false];
  paintPower(card, NOW);
  assert.deepEqual([card.power.hover, card.power.keys, order.at(-1)], [0.4, false, "hover"]);
  // Rough figures say so; a note of how the last word went is the section's.
  card.frame = { ...card.frame, power: power({ learning: { reason: "few-days", have: 1.5, need: 5 } }) };
  card.power.note = { text: "Kind of batteries saved", tone: "ok", until: NOW + 6000 };
  paintPower(card, NOW);
  assert.deepEqual([slots[".pw-note"].hidden, slots[".pw-msg"].innerHTML], [false, "Kind of batteries saved"]);
  assert.match(text(slots[".pw-note"].innerHTML), /^Rough for now: /);
  // No record yet: the head stands, the curve's room is out of sight.
  card.power.points = null;
  paintPower(card, NOW);
  assert.deepEqual([record.hidden, record.innerHTML, card.power.curve], [true, "", null]);
  // A frame pixdcon knows no battery of: no section, nothing written into it; the interval's row is still told (it has no days then).
  const blank = { frame: { name: "paper", type: "openpaper", power: null }, power: kept() };
  slots[".pw-top"].innerHTML = "old";
  order.length = 0;
  paintPower(blank, NOW);
  assert.deepEqual([slots[".pw"].hidden, slots[".pw-top"].innerHTML, order], [true, "old", ["whatIf"]]);
  // An answer from before pixdcon reckoned (no `power`): the frame's own state, in the same section.
  paintPower({ frame: { name: "ipad", type: "ipad", state: { battery: { pct: 98 } } }, power: kept() }, NOW);
  assert.deepEqual([slots[".pw"].hidden, text(slots[".pw-top"].innerHTML)], [false, "98 %"]);
  // updateCard paints it with every answer, before the form's own line.
  assert.match(fn("updateCard"), /paintPower\(card, now\);\s*paintStatus\(card\);/);
  assert.match(fn("paintBatteries"), /keepFocus\(slot, \(\) => setHtml\(slot, power \? powerBatteriesHtml\(power, card\.frame\.name, Date\.now\(\), \{ ask, busy: card\.power\.busy, kind: card\.power\.kind \}\) : ""\)\);/);
});

test("battery page: under the interval's choices the days follow the form as it stands, so a choice or a typed number shows its day at once", () => {
  const slot = el();
  /** @param {number} checked the chosen choice @param {string} [typed] Custom's number */
  const form = (checked, typed = "") => {
    const choices = ["30", "60", "180", "720", "1440", "custom"].map((value, i) => el({ value, checked: i === checked }));
    const custom = el({ value: typed });
    const row = el({ querySelectorAll: (/** @type {string} */ selector) => (selector === ".ch.line input[type=radio]" ? choices : []), querySelector: (/** @type {string} */ selector) => (selector === "input[type=number]" ? custom : null) });
    slot.closest = (/** @type {string} */ selector) => (selector === ".fs-row" ? row : null);
    return { querySelector: (/** @type {string} */ selector) => (selector === ".wi" ? slot : null) };
  };
  const paintWhatIf = runInNewContext(`${fn("paintWhatIf")}\npaintWhatIf`, { ...battery, setHtml, HTMLElement: Duck, HTMLInputElement: Duck });
  const settings = { interval_min: 15, night: { start: "23:00", end: "07:00" } };
  /** @type {any} */
  const card = { frame: { name: "paper", type: "openpaper", settings, power: power() }, form: form(5, "15") };
  paintWhatIf(card, NOW);
  assert.equal(slot.hidden, false);
  assert.equal(text(slot.innerHTML), "The batteries last until about 16 Jan early Feb mid- Mar early May May 5 Jan");
  assert.match(slot.innerHTML, /<span class="on"><span class="wi-a">5 <\/span><span class="wi-b">Jan<\/span><\/span><\/span>$/, "Custom is chosen, with the saved 15 minutes: pixdcon's own day");
  // Another choice is marked at once (its day was there already); Custom has no day while it is not chosen.
  card.form = form(1, "15");
  paintWhatIf(card, NOW);
  assert.match(slot.innerHTML, /<span class="on"><span class="wi-a">early <\/span><span class="wi-b">Feb<\/span><\/span>/);
  assert.match(slot.innerHTML, /<span><\/span><\/span>$/);
  // A number that is typed shows its day as it is typed; an empty field has none.
  card.form = form(5, "45");
  paintWhatIf(card, NOW);
  assert.match(slot.innerHTML, /<span class="on"><span class="wi-a">early <\/span><span class="wi-b">Feb<\/span><\/span><\/span>$|<span class="on"><span class="wi-a">\d+ <\/span><span class="wi-b">Jan<\/span><\/span><\/span>$/);
  const typed = /<span class="on"><span class="wi-a">([^<]*)<\/span><span class="wi-b">([^<]*)<\/span>/.exec(slot.innerHTML);
  const expected = battery.untilWords(battery.whatIf(power(), settings, [45], NOW)[0], NOW);
  assert.deepEqual([typed?.[1], typed?.[2]], expected.parts);
  card.form = form(5, "");
  paintWhatIf(card, NOW);
  assert.match(slot.innerHTML, /<span class="on"><\/span><\/span>$/);
  // Paused, and rough figures, are said in its line.
  card.frame = { ...card.frame, power: power({ plan: { wakesPerDay: 64, picturesPerDay: 0, paused: true }, learning: { reason: "few-days", have: 1, need: 5 } }) };
  card.form = form(5, "15");
  paintWhatIf(card, NOW);
  assert.match(text(slot.innerHTML), /^While it is paused, the batteries last until roughly /);
  // Nothing to reckon with: out of sight. The kind of the batteries is not told; no battery is known; no costs yet.
  for (const one of [power({ percent: null, batteries: { kind: null, cells: 4, since: null }, cost: null, empty: null }), null, power({ cost: null }), power({ empty: null })]) {
    card.frame = { ...card.frame, power: one };
    paintWhatIf(card, NOW);
    assert.deepEqual([slot.hidden, slot.innerHTML], [true, ""]);
  }
  // A form without the slot (another type of frame, a frame without a battery) is left alone.
  paintWhatIf({ frame: card.frame, form: { querySelector: () => null } }, NOW);
  paintWhatIf({ frame: card.frame, form: null }, NOW);
  // The settings' form has the slot only under an e-paper frame's interval, and the page fills it as the interval is changed.
  assert.match(fn("onInput"), /paintWhatIf\(card, Date\.now\(\)\)/);
});

test("battery page: the record is asked for only while its section is in sight, anew when the frame woke or its batteries changed, one question at a time", async () => {
  let visible = true;
  /** @type {string[]} */ const asked = [];
  /** @type {any[]} */ const painted = [];
  /** @type {any} */ let answer = { power: power(), points: [{ at: 1, percent: 100 }, { at: 2, percent: 99 }] };
  const cards = new Map();
  const { powerDue, askPower } = runInNewContext(`${fn("seen")}\n${fn("powerDue")}\n${fn("askPower")}\n({ powerDue, askPower })`, {
    powerSig: battery.powerSig, POLL_BUSY_MS: 2000, HTMLElement: Duck, reason, data: {}, root: { isConnected: true }, cards, Date,
    call: async (/** @type {string} */ method, /** @type {string} */ path) => {
      asked.push(`${method} ${path}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    paintPower: (/** @type {any} */ c) => void painted.push(c.power.points?.length ?? null),
  });
  const section = el();
  Object.defineProperty(section, "offsetParent", { get: () => (visible ? {} : null) });
  /** @type {any} */
  const card = { frame: { name: "paper 1", power: power() }, power: kept(), el: el({ querySelector: (/** @type {string} */ selector) => (selector === ".pw" ? section : null) }) };
  cards.set("paper 1", card);
  // Never asked: due at once. On another tab (out of sight) it is not.
  assert.equal(powerDue(card, NOW), true);
  visible = false;
  assert.equal(powerDue(card, NOW), false);
  visible = true;
  await askPower(card);
  assert.deepEqual(asked, ["GET /api/v2/frames/clients/paper%201/power"]);
  assert.deepEqual([card.power.points.length, card.power.error, card.power.asking, painted], [2, "", false, [2]]);
  // The same battery asks nothing anew.
  assert.equal(powerDue(card, NOW + 60 * MIN), false);
  // The frame woke (another measurement): asked again, with the page's busy rhythm and not faster.
  card.frame = { ...card.frame, power: power({ at: NOW + 15 * MIN, record: { ...power().record, wakes: 391 } }) };
  card.power.askedAt = NOW;
  assert.deepEqual([powerDue(card, NOW + 1999), powerDue(card, NOW + 2000)], [false, true]);
  // While a question is on its way no other is asked.
  card.power.asking = true;
  assert.equal(powerDue(card, NOW + DAY), false);
  card.power.asking = false;
  // A record that could not be had leaves the one the page has, and is asked for again after a minute.
  answer = new Error("pixdcon does not answer");
  await askPower(card);
  assert.deepEqual([card.power.points.length, Boolean(card.power.error), card.power.asking], [2, true, false]);
  const failedAt = card.power.askedAt;
  assert.deepEqual([powerDue(card, failedAt + 59_999), powerDue(card, failedAt + 60_000)], [false, true]);
  // An answer without points is an empty record, not an old one.
  answer = { power: power() };
  await askPower(card);
  assert.deepEqual([card.power.points.length, card.power.error], [0, ""]);
  // Only pixdcon's own `power` has a record: a frame without it is never asked for one.
  assert.equal(powerDue({ frame: { name: "x", state: { battery: { pct: 50 } } }, power: kept(), el: card.el }, NOW), false);
  assert.equal(powerDue({ frame: { name: "x", power: null }, power: kept(), el: card.el }, NOW), false);
  // A card that left the page meanwhile is not painted.
  cards.delete("paper 1");
  const before = painted.length;
  await askPower(card);
  assert.equal(painted.length, before);
  // The page's one timer asks, only with an answer to go by and a page in sight.
  assert.match(fn("tick"), /if \(data && !document\.hidden && powerDue\(card, now\)\) void askPower\(card\);/);
});

test("battery page, the curve's crosshair: it follows the pointer and the arrow keys, says what stands there, and goes when the pointer or the keyboard leaves", () => {
  const cross = el(), dotAt = el(), tip = el(), live = el();
  const plot = el({ querySelector: (/** @type {string} */ selector) => ({ ".pw-cross": cross, ".pw-at": dotAt, ".pw-tip": tip })[selector] ?? null, getBoundingClientRect: () => ({ left: 100, width: 400 }) });
  plot.closest = (/** @type {string} */ selector) => (selector === ".pw-plot" ? plot : selector === "[data-frame]" ? el({ getAttribute: () => "paper" }) : null);
  const points = Array.from({ length: 7 }, (_, i) => ({ at: NOW - (6 - i) * DAY - 4 * MIN, percent: 100 - 5 * i }));
  const curve = battery.curveOf(points, power(), NOW);
  /** @type {any} */
  const card = { frame: { name: "paper" }, power: kept({ curve, points }), el: el({ querySelector: (/** @type {string} */ selector) => (selector === ".pw-plot" ? plot : null), contains: (/** @type {unknown} */ node) => node === plot }) };
  const cards = new Map([["paper", card]]);
  const api = runInNewContext(`${["paintHover", "onPointerMove", "onPointerLeave", "stepCurve"].map(fn).join("\n")}\n({ paintHover, onPointerMove, onPointerLeave, stepCurve })`, {
    curveAt: battery.curveAt, setAttr, cards, HTMLElement: Duck, Element: Duck, Date: { now: () => NOW },
    document: { createElement: () => ({ textContent: "" }) },
    cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => (selector === ".pw-live" ? live : el()),
  });
  // Nowhere: nothing shows.
  api.paintHover(card);
  assert.deepEqual([cross.hidden, dotAt.hidden, tip.hidden, plot.hasAttribute("data-on")], [true, true, true, false]);
  // The pointer over the record: the measurement nearest to it, the hairline and the dot at that measurement's own place.
  api.onPointerMove({ target: plot, clientX: 100 });
  assert.deepEqual([card.power.hover, card.power.keys, cross.hidden, plot.hasAttribute("data-on")], [0, false, false, true]);
  assert.deepEqual([tip.textContent, cross.style.left, dotAt.style.top, tip.getAttribute("data-side"), dotAt.hasAttribute("data-reckoned")], ["100 % 16 Dec, 20:56", "0.00%", "0.00%", "r", false]);
  assert.equal(live.textContent, "", "the pointer's readout is not read out");
  // On the reckoned line: about, and a day; the words stand on the side that has room.
  api.onPointerMove({ target: plot, clientX: 100 + 400 * ((curve.last.x + curve.end.x) / 200) });
  assert.deepEqual([tip.textContent, dotAt.hasAttribute("data-reckoned"), tip.getAttribute("data-side")], ["about 35 % 29 Dec", true, "l"]);
  // Off the curve (over anything else of the page): gone. Leaving the plot itself too.
  api.onPointerMove({ target: el() });
  assert.deepEqual([card.power.hover, cross.hidden, plot.hasAttribute("data-on")], [null, true, false]);
  api.onPointerMove({ target: plot, clientX: 300 });
  api.onPointerLeave({ target: plot });
  assert.deepEqual([card.power.hover, tip.hidden], [null, true]);
  api.onPointerLeave({ target: el() });
  // The keyboard: from the newest measurement, a step a key; Home and End to the ends; what stands there is read out.
  assert.equal(api.stepCurve(card, "ArrowLeft"), true);
  assert.ok(Math.abs(card.power.hover - (curve.last.x / 100 - 1 / 48)) < 1e-9);
  assert.deepEqual([card.power.keys, tip.textContent, live.textContent], [true, "70 % 20:56", "70 %, 20:56"], "a step left of the newest measurement is still nearest to it; today has only its time");
  api.stepCurve(card, "Home");
  assert.deepEqual([card.power.hover, live.textContent], [0, "100 %, 16 Dec, 20:56"]);
  api.stepCurve(card, "ArrowLeft");
  assert.equal(card.power.hover, 0, "not past the start");
  api.stepCurve(card, "End");
  assert.deepEqual([card.power.hover, live.textContent], [1, "about 0 %, 5 Jan"]);
  api.stepCurve(card, "ArrowRight");
  assert.equal(card.power.hover, 1, "not past the end");
  // Other keys are not the curve's; a card without a curve takes none.
  assert.deepEqual([api.stepCurve(card, "Enter"), api.stepCurve(card, "Tab"), api.stepCurve({ power: kept() }, "ArrowLeft")], [false, false, false]);
  // The pointer moving elsewhere does not take the keyboard's crosshair away; the pointer on the plot takes it over.
  api.onPointerMove({ target: el() });
  api.onPointerLeave({ target: plot });
  assert.deepEqual([card.power.hover, card.power.keys], [1, true]);
  api.onPointerMove({ target: plot, clientX: 300 });
  assert.deepEqual([card.power.hover, card.power.keys], [0.5, false]);
  // The page hands the keys on before anything else of its own, and the keyboard leaving the plot takes the crosshair with it.
  assert.match(fn("onKeydown"), /if \(curved && stepCurve\(curved, key\)\) event\.preventDefault\(\);\s*else if \(key === "Escape"/);
  assert.match(fn("onFocusOut"), /if \(card\?\.power\.keys\) \{\s*\[card\.power\.hover, card\.power\.keys\] = \[null, false\];\s*paintHover\(card\);/);
  assert.match(source, /root\.addEventListener\("pointermove", onPointerMove\);\s*root\.addEventListener\("pointerleave", onPointerLeave, true\);/);
});

test("battery page: the head chip's address brings the Battery section into view and gives it the keyboard; the address then gives way to the frame's own", () => {
  /** @type {string[]} */ const replaced = [];
  const heading = el();
  let visible = true;
  const section = el({ querySelector: (/** @type {string} */ selector) => (selector === "h4" ? heading : null) });
  Object.defineProperty(section, "offsetParent", { get: () => (visible ? {} : null) });
  const cardEl = el({ querySelector: (/** @type {string} */ selector) => (selector === ".pw" ? section : null) });
  const cards = new Map([["openpaper 1", { el: cardEl }]]);
  const window = { location: { hash: "" }, history: { replaceState: (/** @type {unknown} */ _state, /** @type {string} */ _title, /** @type {string} */ url) => void replaced.push(url) }, matchMedia: () => ({ matches: false }) };
  /** @type {{data: any}} */
  const context = { data: {} };
  const goPower = runInNewContext(`${fn("seen")}\n${fn("goPower")}\ngoPower`, { window, cards, HTMLElement: Duck, get data() { return context.data; } });
  // Any other address: nothing.
  for (const hash of ["", "#/displays", "#/displays/~openpaper%201", "#/displays/~openpaper%201/settings", "#/displays/~openpaper%201/battery/x", "#/displays/pixoo/battery"]) {
    window.location.hash = hash;
    goPower();
  }
  assert.deepEqual([replaced, heading.focused, section.scrolled], [[], 0, []]);
  // The chip's address: the section comes into view, its heading gets the keyboard (without a second scroll), and the address is the frame's own again.
  window.location.hash = "#/displays/~openpaper%201/battery";
  goPower();
  assert.deepEqual(replaced, ["#/displays/~openpaper%201"]);
  assert.deepEqual([section.scrolled, heading.focused, heading.focusOptions], [[{ block: "start", behavior: "smooth" }], 1, { preventScroll: true }]);
  // Who asked for less motion gets none.
  window.matchMedia = () => ({ matches: true });
  goPower();
  assert.deepEqual(section.scrolled.at(-1), { block: "start", behavior: "auto" });
  // Before the overview is there, and before the section is on the page: not yet, the address stays to be tried again.
  replaced.length = 0;
  context.data = null;
  goPower();
  context.data = {};
  visible = false;
  goPower();
  assert.deepEqual([replaced, heading.focused], [[], 2]);
  // The card is on show but has no battery to lead to: the address has done what it can.
  cardEl.setAttribute("data-admin-on", "");
  goPower();
  assert.deepEqual([replaced, heading.focused], [["#/displays/~openpaper%201"], 2]);
  // A frame the page does not know: nothing.
  window.location.hash = "#/displays/~gone/battery";
  goPower();
  assert.equal(replaced.length, 1);
  // It is tried with every paint, and by the page's ticker for a page that was opened with the address.
  assert.match(fn("render"), /goPower\(\);\s*\}$/);
  assert.match(fn("tick"), /goPower\(\);/);
  assert.match(fn("cardHtml"), /<section class="pw" aria-labelledby="[^"]+" hidden>\s*<h4 class="fp-h" id="[^"]+" tabindex="-1">Battery<\/h4>/);
});
