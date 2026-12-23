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
import { powerOf as serverPowerOf } from "../../src/frames/power.js";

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

/**
 * The source of a function of the page when it has one of that name, "" when not. For a test that says what the
 * page does whatever its parts are called: run against an older page it fails on what that page does, not on a name.
 * @param {string} name
 */
const opt = (name) => (new RegExp(`^(?:async )?function ${name}\\(`, "m").test(source) ? fn(name) : "");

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
const kept = (more = {}) => ({ sig: "", record: "", points: null, days: new Map(), daysOf: "", asked: "", typedAt: 0, curve: null, asking: false, askedAt: 0, error: "", busy: false, kind: null, note: null, said: null, hover: null, keys: false, ...more });
/** The interval's row of the settings form, as far as the page reads it: its choices, Custom's number, the slot under them. */
function intervalForm(/** @type {number} */ checked, typed = "", slot = el()) {
  const choices = ["30", "60", "180", "720", "1440", "custom"].map((value, i) => el({ value, checked: i === checked }));
  const custom = el({ value: typed });
  const row = el({ querySelectorAll: (/** @type {string} */ selector) => (selector === ".ch.line input[type=radio]" ? choices : []), querySelector: (/** @type {string} */ selector) => (selector === "input[type=number]" ? custom : null) });
  slot.closest = (/** @type {string} */ selector) => (selector === ".fs-row" ? row : null);
  return { slot, custom, choices, querySelector: (/** @type {string} */ selector) => (selector === ".wi" ? slot : null) };
}
/** The functions the record's question is made of, as the page has them. */
const ASKING = ["seen", "intervalChoices", "intervalsAsked", "daysSig", "askSig", "powerDue", "askPower"];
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
    const data = { clients: [frame] };
    const action = runInNewContext(`let asked = 0, answered = 0;\n${fn("askOn")}\n${fn("tellPower")}\n${fn("powerAction")}\npowerAction`, {
      ASKS, reason, powerOf: battery.powerOf, data, cards, Date, document: { activeElement: {} },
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
    return { action, card, data, requests, focused, painted, updated, said, button, refreshed: () => refreshed };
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
  // pixdcon's answer is the battery as it stands now: shown at once, before the overview follows, and put into the
  // overview the page holds, which every later paint is made from (its own test below).
  assert.deepEqual([a.card.frame.power.percent, a.updated.at(-1).percent, a.data.clients[0].power.percent], [100, 100, 100]);
  assert.equal(a.data.clients[0], a.card.frame);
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
  assert.deepEqual([failing.card.frame.power.percent, failing.data.clients[0].power.percent], [70, 70], "the battery as it was");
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
  const paintPower = runInNewContext(`${fn("daysSig")}\n${fn("paintPower")}\npaintPower`, {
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
  const card = { frame: { name: "paper", type: "openpaper", power: power() }, power: kept({ points, record: battery.recordSig(power()) }) };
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

test("battery page (PIXD-219 r2, 1): under the interval's choices the days are pixdcon's, each as pixdcon reckoned it; the page reckons none, and a number that is typed has its day once pixdcon was asked about it", async () => {
  const slot = el();
  const form = (/** @type {number} */ checked, typed = "") => intervalForm(checked, typed, slot);
  const paintWhatIf = runInNewContext(`${opt("intervalChoices")}\n${fn("paintWhatIf")}\npaintWhatIf`, { ...battery, setHtml, HTMLElement: Duck, HTMLInputElement: Duck });
  const settings = { interval_min: 15, night: { start: "23:00", end: "07:00" } };
  /** A day as pixdcon answers it. @param {number} days from now */
  const day = (days) => ({ likely: NOW + days * DAY, from: NOW + days * 0.8 * DAY, to: NOW + days * 1.2 * DAY });
  const said = new Map([[30, day(25)], [60, day(44)], [180, day(83)], [720, day(128)], [1440, day(148)], [15, day(13.5)]]);
  /** @type {any} */
  const card = { frame: { name: "paper", type: "openpaper", settings, power: power() }, form: form(5, "15"), power: kept({ days: said }) };
  const cells = () => [...slot.innerHTML.matchAll(/<span(?: class="on")?>(?:<span class="wi-a">([^<]*)<\/span><span class="wi-b">([^<]*)<\/span>)?<\/span>/g)].map(([, a, b]) => `${a ?? ""}${b ?? ""}`);
  paintWhatIf(card, NOW);
  assert.equal(slot.hidden, false);
  assert.equal(text(slot.innerHTML), "The batteries last until about 16 Jan early Feb mid- Mar late Apr mid- May 5 Jan");
  // Each cell is the day pixdcon said for that interval, in the page's words for a day: nothing is worked out here.
  assert.deepEqual(cells(), [30, 60, 180, 720, 1440].map((minutes) => battery.untilWords(said.get(minutes), NOW).label).concat(battery.untilWords(power().empty, NOW).label));
  assert.match(slot.innerHTML, /<span class="on"><span class="wi-a">5 <\/span><span class="wi-b">Jan<\/span><\/span><\/span>$/, "Custom is chosen, with the saved 15 minutes: the day the frame's own battery says");
  // The day of the interval the frame is set to is the frame's own (`power.empty`), whatever the record's answer said of it.
  card.frame = { ...card.frame, power: power({ empty: day(9) }) };
  paintWhatIf(card, NOW);
  assert.equal(cells()[5], battery.untilWords(day(9), NOW).label);
  card.frame = { ...card.frame, power: power() };
  // Another choice is marked at once (its day is there already); Custom has no day while it is not chosen.
  card.form = form(1, "15");
  paintWhatIf(card, NOW);
  assert.match(slot.innerHTML, /<span class="on"><span class="wi-a">early <\/span><span class="wi-b">Feb<\/span><\/span>/);
  assert.match(slot.innerHTML, /<span><\/span><\/span>$/);
  // A number that is typed has no day until pixdcon said one for it: none is made up meanwhile.
  card.form = form(5, "45");
  paintWhatIf(card, NOW);
  assert.match(slot.innerHTML, /<span class="on"><\/span><\/span>$/);
  card.power.days = new Map([...said, [45, day(36)]]);
  paintWhatIf(card, NOW);
  assert.equal(cells()[5], battery.untilWords(day(36), NOW).label);
  card.form = form(5, "");
  paintWhatIf(card, NOW);
  assert.match(slot.innerHTML, /<span class="on"><\/span><\/span>$/);
  // Before pixdcon said the others' days the row stands with the one that is known (so nothing jumps when they come).
  card.form = form(5, "15");
  card.power.days = new Map();
  paintWhatIf(card, NOW);
  assert.deepEqual([slot.hidden, cells()], [false, ["", "", "", "", "", "5 Jan"]]);
  card.power.days = said;
  // Paused, and rough figures, are said in its line.
  card.frame = { ...card.frame, power: power({ plan: { wakesPerDay: 64, picturesPerDay: 0, paused: true }, learning: { reason: "few-days", have: 1, need: 5 } }) };
  paintWhatIf(card, NOW);
  assert.match(text(slot.innerHTML), /^While it is paused, the batteries last until roughly /);
  // Nothing to say: out of sight. The kind of the batteries is not told; no battery is known; an answer from before
  // pixdcon reckoned (no `power`); a battery pixdcon reckons no plan for (an Inkplate tells its own days).
  for (const frame of [
    { ...card.frame, power: power({ percent: null, batteries: { kind: null, cells: 4, since: null }, cost: null, empty: null, learning: { reason: "kind" } }) },
    { ...card.frame, power: null },
    { name: "paper", type: "openpaper", settings, state: { battery: { pct: 50 } } },
    { ...card.frame, power: power({ plan: null, cost: null }) },
  ]) {
    paintWhatIf({ ...card, frame }, NOW);
    assert.deepEqual([slot.hidden, slot.innerHTML], [true, ""], JSON.stringify(frame.power ?? null).slice(0, 60));
  }
  // No interval has a day ahead: nothing to choose between. Nor once the batteries are empty (pixdcon's day for
  // every interval is the moment of that reading then: six times "today" would say nothing).
  paintWhatIf({ ...card, frame: { ...card.frame, power: power({ empty: null }) }, power: kept() }, NOW);
  assert.deepEqual([slot.hidden, slot.innerHTML], [true, ""]);
  const spent = { likely: NOW - 4 * MIN, from: NOW - 4 * MIN, to: NOW - 4 * MIN };
  paintWhatIf({ ...card, frame: { ...card.frame, power: power({ percent: 0, level: "critical", empty: spent }) }, power: kept({ days: new Map([30, 60, 180, 720, 1440].map((minutes) => [minutes, spent])) }) }, NOW);
  assert.deepEqual([slot.hidden, slot.innerHTML], [true, ""]);
  // The frame's own day is behind us and so is every other interval's: nothing. One of them still ahead: said.
  const behind = { likely: NOW - 2 * DAY, from: NOW - 3 * DAY, to: NOW - DAY };
  paintWhatIf({ ...card, frame: { ...card.frame, power: power({ percent: 3, level: "critical", empty: behind }) }, power: kept({ days: new Map([30, 60, 180, 720, 1440].map((minutes) => [minutes, behind])) }) }, NOW);
  assert.deepEqual([slot.hidden, slot.innerHTML], [true, ""]);
  paintWhatIf({ ...card, frame: { ...card.frame, power: power({ percent: 3, level: "critical", empty: behind }) }, power: kept({ days: new Map([[1440, day(2.5)]]) }) }, NOW);
  assert.deepEqual([slot.hidden, cells()], [false, ["", "", "", "", battery.untilWords(day(2.5), NOW).label, "now"]]);
  assert.equal(battery.untilWords(day(2.5), NOW).label, "25 Dec");
  // A form without the slot (another type of frame, a frame without a battery) is left alone.
  paintWhatIf({ frame: card.frame, form: { querySelector: () => null }, power: kept() }, NOW);
  paintWhatIf({ frame: card.frame, form: null, power: kept() }, NOW);

  // The review's case, end to end with pixdcon's own reckoning (src/frames/power.js): one reading of 4.14 V on
  // alkaline cells, a picture every 15 minutes, no night. At that pace nothing is left; at a slower one the cells
  // sag less and there are days. The page scaled the present day by the daily costs and said "today" five times.
  const record = { kind: /** @type {const} */ ("alkaline"), since: null, points: [{ at: NOW, volts: 4.14, usb: false, charging: false, tag: "1" }] };
  const low = (/** @type {number} */ interval_min) => /** @type {any} */ (serverPowerOf(record, { type: "openpaper", settings: { interval_min, night: null }, paused: false, now: NOW }));
  const asked = [15, 30, 60, 180, 720, 1440];
  const answered = new Map(asked.map((minutes) => [minutes, low(minutes).empty]));
  const lowCard = { frame: { name: "paper", type: "openpaper", settings: { interval_min: 15, night: null }, power: low(15) }, form: form(5, "15"), power: kept({ days: answered }) };
  paintWhatIf(lowCard, NOW);
  const left = [30, 60, 180, 720, 1440].map((minutes) => (answered.get(minutes).likely - NOW) / DAY);
  assert.ok(left.every((days, i) => days > 0 && (i === 0 || days > left[i - 1])), `longer intervals last longer: ${left}`);
  assert.ok(left[4] > 3, "a day's interval still has three days");
  assert.deepEqual(cells(), [30, 60, 180, 720, 1440, 15].map((minutes) => battery.untilWords(answered.get(minutes), NOW).label));
  assert.ok(new Set(cells()).size >= 3, `not one word for all: ${cells()}`);
  // The page has no reckoning of its own left to disagree with pixdcon's.
  assert.deepEqual([battery.whatIf, battery.changesPerDay], [undefined, undefined]);
  assert.doesNotMatch(source, /\bwhatIf\(/);
  // The settings' form has the slot only under an e-paper frame's interval; what is typed there is noted, for the
  // question that follows once the typing rests.
  assert.match(fn("onInput"), /if \(row instanceof HTMLElement && row\.dataset\.key === "interval_min"\) \{\s*card\.power\.typedAt = Date\.now\(\);\s*paintWhatIf\(card, Date\.now\(\)\);\s*\}/);
});

test("battery page (PIXD-219 r3, 9): the days under the interval's choices are of one measurement: with another one they go at once, and where pixdcon says no day (on USB) none stands on from before", async () => {
  const slot = el();
  /** @type {Record<string, any>} */ const slots = {};
  /** A day as pixdcon answers it. @param {number} days from now */
  const day = (days) => ({ likely: NOW + days * DAY, from: NOW + days * 0.8 * DAY, to: NOW + days * 1.2 * DAY });
  const said = () => new Map([[30, day(25)], [60, day(44)], [180, day(83)], [720, day(128)], [1440, day(148)]]);
  const labels = [30, 60, 180, 720, 1440].map((minutes) => battery.untilWords(/** @type {any} */ (said().get(minutes)), NOW).label);
  const cells = () => [...slot.innerHTML.matchAll(/<span(?: class="on")?>(?:<span class="wi-a">([^<]*)<\/span><span class="wi-b">([^<]*)<\/span>)?<\/span>/g)].map(([, a, b]) => `${a ?? ""}${b ?? ""}`);
  // The battery section's painter with the page's own row under the choices: the two the days pass through.
  const record = el({ contains: () => false });
  const paintPower = runInNewContext(`${opt("intervalChoices")}\n${fn("daysSig")}\n${fn("paintWhatIf")}\n${fn("paintPower")}\npaintPower`, {
    ...battery, setHtml, document: { activeElement: null }, HTMLElement: Duck, HTMLInputElement: Duck,
    cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => (selector === ".pw-rec" ? record : (slots[selector] ??= el())),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    paintBatteries() {}, paintHover() {},
    paintNote: (/** @type {any} */ into, /** @type {any} */ note) => void (into.innerHTML = note ? note.text : ""),
  });
  /** @type {any} */
  const card = { frame: { name: "paper", type: "openpaper", settings: { interval_min: 15, night: null }, power: power() }, form: intervalForm(5, "15", slot), power: kept() };
  /** The frame as the next overview has it. @param {any} more */
  const overview = (more) => {
    card.frame = { ...card.frame, power: power(more) };
    paintPower(card, NOW);
  };
  // pixdcon's answer for the frame as it stands: a day under every choice.
  paintPower(card, NOW);
  card.power.days = said();
  paintPower(card, NOW);
  assert.deepEqual([slot.hidden, cells()], [false, [...labels, "5 Jan"]]);
  overview({});
  assert.equal(cells()[0], labels[0], "the same measurement again: they stand");
  // The frame woke: another measurement. The days were reckoned from the one before. They go at once (and are asked
  // for anew, the test below); the frame's own day came with the overview and stands.
  overview({ at: NOW, percent: 69 });
  assert.deepEqual([card.power.days.size, slot.hidden, cells()], [0, false, ["", "", "", "", "", "5 Jan"]]);
  card.power.days = said();
  paintPower(card, NOW);
  assert.equal(cells()[0], labels[0]);
  // It is plugged into USB. pixdcon reckons no day for it now (`empty` null): the days from before are of a state
  // that is over, and none of them stands on. The row has nothing to say.
  const onUsb = { at: NOW + MIN, usb: true, empty: null, learning: { reason: "usb" } };
  overview(onUsb);
  assert.deepEqual([card.power.days.size, slot.hidden, slot.innerHTML], [0, true, ""]);
  // … nor do days stand where pixdcon gives the frame's own interval none, however they came to the page.
  card.power.days = said();
  paintPower(card, NOW);
  assert.deepEqual([slot.hidden, slot.innerHTML], [true, ""]);
  // Unplugged: a new measurement, with a day of its own. The others' are asked for anew, not taken from before USB.
  overview({ at: NOW + 2 * MIN, percent: 71 });
  assert.deepEqual([card.power.days.size, slot.hidden, cells()], [0, false, ["", "", "", "", "", "5 Jan"]]);
  // PIXD-219 round 4 (7): its pictures stop changing (one photo left to show, a test card). From the same
  // measurement pixdcon now reckons every interval without a picture a day: the days from before are of a frame
  // whose pictures changed, and go at once. And come back as asked when they change again.
  card.power.days = said();
  paintPower(card, NOW);
  assert.equal(cells()[0], labels[0]);
  const still = { at: NOW + 2 * MIN, percent: 71, plan: { wakesPerDay: 64, picturesPerDay: 0, paused: false }, empty: day(31) };
  overview(still);
  assert.deepEqual([card.power.days.size, slot.hidden, cells()], [0, false, ["", "", "", "", "", battery.untilWords(day(31), NOW).label]]);
  card.power.days = said();
  overview({ at: NOW + 2 * MIN, percent: 71 });
  assert.deepEqual([card.power.days.size, cells()], [0, ["", "", "", "", "", "5 Jan"]]);

  // An answer that was asked for before the frame stood another way is about the frame as it was: its days are not
  // taken, and the record is asked for again. Whether the measurement changed (USB) or what a day costs (no picture).
  for (const [name, change] of /** @type {Array<[string, any]>} */ ([["plugged into USB", onUsb], ["its pictures stopped changing", { plan: { wakesPerDay: 64, picturesPerDay: 0, paused: false }, empty: day(31) }]])) {
    /** @type {() => void} */ let release = () => {};
    const gate = new Promise((resolve) => { release = () => resolve(undefined); });
    const cards = new Map();
    const { powerDue, askPower } = runInNewContext(`${ASKING.map(fn).join("\n")}\n({ powerDue, askPower })`, {
      powerSig: battery.powerSig, recordSig: battery.recordSig, POLL_BUSY_MS: 2000, TYPED_MS: 400, HTMLElement: Duck, HTMLInputElement: Duck, reason, data: {}, root: { isConnected: true }, cards, Date,
      call: async () => (await gate, { power: power(), points: [], intervals: [...said()].map(([interval_min, empty]) => ({ interval_min, empty })) }),
      paintPower() {},
    });
    /** @type {any} */
    const asked = { frame: { name: "paper", settings: { interval_min: 15, night: null }, power: power() }, form: intervalForm(5, "15"), power: kept(), el: el({ querySelector: () => el() }) };
    cards.set("paper", asked);
    const asking = askPower(asked);
    asked.frame = { ...asked.frame, power: power(change) };
    release();
    await asking;
    assert.equal(asked.power.days.size, 0, `${name}: the days of the frame as it was are not taken`);
    assert.equal(powerDue(asked, asked.power.askedAt + 2000), true, `${name}: and it is asked again, for the frame as it stands`);
  }
});

test("battery page: the record is asked for only while its section is in sight, anew when the frame woke or its batteries changed, one question at a time; with it the days of the interval's choices", async () => {
  let visible = true;
  /** @type {string[]} */ const asked = [];
  /** @type {any[]} */ const painted = [];
  const days = (/** @type {number[]} */ list) => list.map((interval_min) => ({ interval_min, empty: { likely: NOW + interval_min * DAY / 10, from: NOW, to: NOW + interval_min * DAY } }));
  /** @type {any} */ let answer = { power: power(), points: [{ at: 1, percent: 100 }, { at: 2, percent: 99 }], intervals: days([15, 30, 60, 180, 720, 1440]) };
  const cards = new Map();
  const { powerDue, askPower } = runInNewContext(`${ASKING.map(fn).join("\n")}\n({ powerDue, askPower })`, {
    powerSig: battery.powerSig, recordSig: battery.recordSig, POLL_BUSY_MS: 2000, TYPED_MS: 400, HTMLElement: Duck, HTMLInputElement: Duck, reason, data: {}, root: { isConnected: true }, cards, Date,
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
  const card = { frame: { name: "paper 1", settings: { interval_min: 15, night: null }, power: power() }, form: intervalForm(5, "15"), power: kept(), el: el({ querySelector: (/** @type {string} */ selector) => (selector === ".pw" ? section : null) }) };
  cards.set("paper 1", card);
  // Never asked: due at once. On another tab (out of sight) it is not.
  assert.equal(powerDue(card, NOW), true);
  visible = false;
  assert.equal(powerDue(card, NOW), false);
  visible = true;
  await askPower(card);
  // One question: the record, and until when the batteries last with each interval the form offers (the number
  // in Custom among them), each once, in order.
  assert.deepEqual(asked, ["GET /api/v2/frames/clients/paper%201/power?intervals=15,30,60,180,720,1440"]);
  assert.deepEqual([card.power.points.length, card.power.error, card.power.asking, painted], [2, "", false, [2]]);
  assert.deepEqual([...card.power.days.keys()], [15, 30, 60, 180, 720, 1440]);
  assert.deepEqual(card.power.days.get(180), answer.intervals[3].empty);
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
  // An answer without points is an empty record, not an old one; one without days has none.
  answer = { power: card.frame.power };
  await askPower(card);
  assert.deepEqual([card.power.points.length, card.power.error, card.power.days.size], [0, "", 0]);
  // The frame is set another way (its night, a pause): the days were reckoned with the old one, so it is asked again.
  const quiet = card.power.askedAt;
  assert.equal(powerDue(card, quiet + DAY), false);
  card.frame = { ...card.frame, settings: { ...card.frame.settings, night: { start: "22:00", end: "07:00" } } };
  assert.equal(powerDue(card, quiet + 2000), true);
  card.frame = { ...card.frame, settings: { ...card.frame.settings, night: null }, paused: true };
  assert.equal(powerDue(card, quiet + 2000), true);
  card.frame = { ...card.frame, paused: false };
  assert.equal(powerDue(card, quiet + 2000), false);
  // Another interval chosen changes no day of any interval: nothing is asked for that.
  card.frame = { ...card.frame, settings: { ...card.frame.settings, interval_min: 60 } };
  card.form = intervalForm(1, "15");
  assert.equal(powerDue(card, quiet + DAY), true, "(the choices asked about are others now: Custom is not chosen)");
  answer = { power: card.frame.power, points: [], intervals: days([30, 60, 180, 720, 1440]) };
  await askPower(card);
  assert.equal(asked.at(-1), "GET /api/v2/frames/clients/paper%201/power?intervals=30,60,180,720,1440");
  assert.equal(powerDue(card, card.power.askedAt + DAY), false);

  // A number typed into Custom is asked about quietly, once the typing rests (400 ms): not with every key.
  card.form = intervalForm(5, "4");
  card.power.typedAt = card.power.askedAt + 10_000;
  assert.equal(powerDue(card, card.power.typedAt + 5000), false, "4 minutes is no interval pixdcon takes: nothing new to ask");
  card.form = intervalForm(5, "45");
  const typedAt = (card.power.typedAt = card.power.askedAt + 20_000);
  assert.deepEqual([powerDue(card, typedAt), powerDue(card, typedAt + 399), powerDue(card, typedAt + 400)], [false, false, true]);
  // … another key within that time starts the wait anew.
  card.power.typedAt = typedAt + 300;
  assert.deepEqual([powerDue(card, typedAt + 400), powerDue(card, typedAt + 700)], [false, true]);
  const before = { points: card.power.points, note: card.power.note, error: card.power.error };
  answer = { power: card.frame.power, points: [], intervals: days([30, 45, 60, 180, 720, 1440]) };
  await askPower(card);
  assert.equal(asked.at(-1), "GET /api/v2/frames/clients/paper%201/power?intervals=30,45,60,180,720,1440");
  assert.deepEqual([card.power.days.has(45), card.power.note, card.power.error], [true, before.note, ""], "quietly: no note, no error");
  assert.equal(powerDue(card, card.power.askedAt + DAY), false, "asked about, not again");
  // What pixdcon does not take is not asked about: a number out of its range, a fraction, no number.
  for (const typed of ["3", "1441", "7.5", "abc", ""]) {
    card.form = intervalForm(5, typed);
    await askPower(card);
    assert.equal(asked.at(-1), "GET /api/v2/frames/clients/paper%201/power?intervals=30,60,180,720,1440", typed);
    assert.equal(powerDue(card, card.power.askedAt + DAY), false, `${typed}: and it is not asked again for it`);
  }
  // A form without that row (a frame whose interval is its own): the record alone, with an empty list.
  card.form = { querySelector: () => null };
  await askPower(card);
  assert.equal(asked.at(-1), "GET /api/v2/frames/clients/paper%201/power?intervals=");

  // Only pixdcon's own `power` has a record: a frame without it is never asked for one.
  assert.equal(powerDue({ frame: { name: "x", state: { battery: { pct: 50 } } }, power: kept(), el: card.el }, NOW), false);
  assert.equal(powerDue({ frame: { name: "x", power: null }, power: kept(), el: card.el }, NOW), false);
  // A card that left the page meanwhile is not painted.
  cards.delete("paper 1");
  const count = painted.length;
  await askPower(card);
  assert.equal(painted.length, count);
  // The page's one timer asks, only with an answer to go by and a page in sight; and a paint that brings the
  // section into sight asks at once (the same guards), so the days are there without a second's wait.
  assert.match(fn("tick"), /if \(data && !document\.hidden && powerDue\(card, now\)\) void askPower\(card\);/);
  assert.match(fn("render"), /if \(!document\.hidden\) for \(const card of cards\.values\(\)\) if \(powerDue\(card, now\)\) void askPower\(card\);\s*goPower\(\);\s*\}$/);
  assert.doesNotMatch(source, /setTimeout\([^)]*askPower/, "no timer of its own: the page's one ticker");
});

test("battery page (PIXD-219 r2, 7): a word about the batteries that pixdcon took is not taken back on screen: not by an overview that could not be had, and not by an older one that comes late", async () => {
  const before = power();
  const after = power({ percent: 100, volts: 6.6, batteries: { kind: "lithium", cells: 4, since: NOW }, record: { from: NOW, wakes: 0, pictures: 0 } });
  /** The page's own refresh, question numbers and battery action; the network and the painters are stand-ins. */
  const rig = () => {
    /** @type {Array<{resolve: (answer: any) => void, reject: (error: Error) => void}>} */ const overviews = [];
    /** @type {any} */ const shared = { answer: null };
    const frame = { name: "paper", type: "openpaper", power: before };
    /** @type {any} */
    const card = { frame, ask: "fresh", removing: false, power: kept({ kind: "lithium" }), el: el({ contains: () => true }) };
    const cards = new Map([["paper", card]]);
    /** @type {any} */
    const page = runInNewContext(
      `let data = first; let asked = 0, answered = 0, told = 0, asking = 0, lastAskedAt = 0, lastAnswerAt = 0, loadError = "";
      ${["refresh", "askOn", "tellPower", "powerAction"].map(opt).join("\n")}
      // As the page's render: every card is painted from the overview the page holds.
      function render() { for (const one of data.clients) cards.get(one.name).frame = one; }
      ({ refresh, powerAction, state: () => ({ data, asked, answered, told, loadError }) })`,
      {
        first: { clients: [frame] }, cards, ASKS, reason, powerOf: battery.powerOf, Date, document: { activeElement: {} },
        call: (/** @type {string} */ method) => (method === "POST" ? Promise.resolve({ power: after }) : new Promise((resolve, reject) => overviews.push({ resolve, reject }))),
        setFrames: (/** @type {any} */ answer) => void (shared.answer = answer),
        updateCard: (/** @type {any} */ c, /** @type {any} */ f) => void (c.frame = f),
        cq: () => el(), paintAdmin() {}, paintRemove() {}, paintBatteries() {}, say() {},
      },
    );
    shared.answer = page.state().data;
    return { page, card, overviews, shared };
  };
  const shows = (/** @type {any} */ r) => [r.card.frame.power.percent, r.card.frame.power.batteries.since, r.page.state().data.clients[0].power.percent, r.shared.answer.clients[0].power.percent];

  // New batteries are told; pixdcon takes it; the overview that follows cannot be had. The page paints from the
  // overview it holds: that one has the new battery, as the Display Admin's list, which reads the same answer.
  const failed = rig();
  const told = failed.page.powerAction("pw-fresh-yes", failed.card, el());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(shows(failed), [100, NOW, 100, 100], "shown at once");
  assert.equal(failed.overviews.length, 1, "the overview is asked for");
  failed.overviews[0].reject(new Error("pixdcon does not answer"));
  await told;
  assert.equal(failed.page.state().loadError, "pixdcon does not answer");
  assert.deepEqual(shows(failed), [100, NOW, 100, 100], "still the new batteries, after the paint that follows the failed overview");
  assert.equal(failed.card.power.note.text, "New batteries: the record starts anew");

  // An overview was on its way when the word was told, and comes after pixdcon's answer to it: it is from before
  // the change, and is dropped like every overview that a newer answer overtook.
  const late = rig();
  const old = late.page.refresh();
  const sent = late.page.powerAction("pw-fresh-yes", late.card, el());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late.overviews.length, 2, "the older overview, and the one the action asks for");
  late.overviews[0].resolve({ clients: [{ name: "paper", type: "openpaper", power: before }] });
  assert.equal(await old, false, "not taken");
  assert.deepEqual(shows(late), [100, NOW, 100, 100], "the old batteries do not come back");
  // The overview asked after the change is the page's again.
  const fresh = power({ percent: 99, batteries: after.batteries, record: after.record });
  late.overviews[1].resolve({ clients: [{ name: "paper", type: "openpaper", power: fresh }] });
  await sent;
  assert.deepEqual(shows(late), [99, NOW, 99, 99]);

  // A kind alone, the same way.
  const kind = rig();
  kind.card.ask = "";
  const set = kind.page.powerAction("pw-kind-set", kind.card, el({ dataset: { kind: "nimh" } }));
  await new Promise((resolve) => setImmediate(resolve));
  kind.overviews[0].reject(new Error("no answer"));
  await set;
  assert.deepEqual(shows(kind), [100, NOW, 100, 100]);
  // A word that pixdcon did not take changes nothing of what the page holds.
  assert.match(fn("powerAction"), /if \(answer\.power && typeof answer\.power === "object"\) tellPower\(card, answer\.power\);/);
});

test("battery page (PIXD-219 r2, 8): the record's points belong to the batteries that are in: told of other ones they go at once, and an answer about the ones before is not taken", async () => {
  const old = power();
  const fresh = power({ percent: 100, volts: 6.6, batteries: { kind: "alkaline", cells: 4, since: NOW }, record: { from: NOW, wakes: 0, pictures: 0 }, empty: null, learning: { reason: "few-days", have: 0, need: 5 } });
  const points = Array.from({ length: 7 }, (_, i) => ({ at: NOW - (6 - i) * DAY - 4 * MIN, percent: 100 - 5 * i, volts: 6.6 - 0.03 * i }));
  /** @type {Record<string, any>} */ const slots = {};
  const record = el({ contains: () => false });
  const section = el();
  const cards = new Map();
  /** @type {Array<{path: string, resolve: (answer: any) => void, reject: (error: Error) => void}>} */ const questions = [];
  const page = runInNewContext(`${[...ASKING, "paintPower"].map(opt).join("\n")}\n({ powerDue, askPower, paintPower })`, {
    ...battery, setHtml, POLL_BUSY_MS: 2000, TYPED_MS: 400, HTMLElement: Duck, HTMLInputElement: Duck, reason, data: {}, root: { isConnected: true }, cards, Date, document: { activeElement: null },
    call: (/** @type {string} */ _method, /** @type {string} */ path) => new Promise((resolve, reject) => questions.push({ path, resolve, reject })),
    cq: (/** @type {unknown} */ _card, /** @type {string} */ selector) => (selector === ".pw-rec" ? record : (slots[selector] ??= el())),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    paintWhatIf() {}, paintBatteries() {}, paintHover() {},
    paintNote() {},
  });
  /** @type {any} */
  const card = { frame: { name: "paper", type: "openpaper", settings: { interval_min: 15, night: null }, power: old }, form: null, power: kept(), el: el({ querySelector: (/** @type {string} */ selector) => (selector === ".pw" ? section : null) }) };
  cards.set("paper", card);
  // The record of the batteries that are in: asked for, taken, drawn.
  page.paintPower(card, NOW);
  const first = page.askPower(card);
  questions[0].resolve({ power: old, points });
  await first;
  assert.deepEqual([card.power.points.length, record.hidden, card.power.curve?.points.length], [7, false, 7]);
  assert.match(record.innerHTML, /from 100 % to 70 %/);

  // An older question is still on its way when new batteries are told (pixdcon's answer to that word is the frame's
  // battery now). The old curve goes with that paint: it is the record of the batteries before.
  const stale = page.askPower(card);
  card.frame = { ...card.frame, power: fresh };
  page.paintPower(card, NOW);
  assert.deepEqual([card.power.points, card.power.curve, record.hidden, record.innerHTML], [null, null, true, ""], "no old points under the new batteries");
  // The old question's answer comes late: it tells of the batteries before, and is not taken.
  questions[1].resolve({ power: old, points });
  await stale;
  assert.deepEqual([card.power.points, card.power.curve, record.hidden], [null, null, true], "a late answer does not bring the old points back");
  // … and the record is asked for again shortly, not after the long wait of a failure.
  assert.deepEqual([page.powerDue(card, card.power.askedAt + 1999), page.powerDue(card, card.power.askedAt + 2000)], [false, true]);
  // That question fails: nothing of the old record is on screen through the wait for the next one.
  const again = page.askPower(card);
  questions[2].reject(new Error("pixdcon does not answer"));
  await again;
  assert.deepEqual([card.power.points, record.hidden, Boolean(card.power.error)], [null, true, true]);
  // The answer about the new batteries is taken.
  const now = page.askPower(card);
  questions[3].resolve({ power: fresh, points: [{ at: NOW, percent: 100, volts: 6.6 }] });
  await now;
  assert.deepEqual([card.power.points.length, card.power.error], [1, ""]);
  // Another kind is another record too (the same voltage is another percentage): its points go, and an answer of
  // the kind before is not taken.
  card.frame = { ...card.frame, power: { ...fresh, batteries: { ...fresh.batteries, kind: "nimh" } } };
  page.paintPower(card, NOW);
  assert.equal(card.power.points, null);
  const other = page.askPower(card);
  questions[4].resolve({ power: fresh, points: [{ at: NOW, percent: 100, volts: 6.6 }] });
  await other;
  assert.equal(card.power.points, null);
  // An answer that keeps telling of other batteries than the overview (it should not happen) is not asked for
  // every other second: like a failure, after a minute.
  const at = card.power.askedAt;
  assert.deepEqual([page.powerDue(card, at + 59_999), page.powerDue(card, at + 60_000)], [false, true]);
  // The same batteries, one more measurement: the points stay until the new ones are there.
  const same = page.askPower(card);
  questions[5].resolve({ power: card.frame.power, points });
  await same;
  card.frame = { ...card.frame, power: { ...card.frame.power, at: NOW + 15 * MIN, percent: 99 } };
  page.paintPower(card, NOW + 15 * MIN);
  assert.equal(card.power.points.length, 7);
  assert.deepEqual([battery.recordSig(old) === battery.recordSig(fresh), battery.recordSig(old) === battery.recordSig({ ...old, percent: 1, at: 5 }), battery.recordSig(null)], [false, true, ""]);
});

test("battery page (PIXD-219 r2, 12): the keyboard stays on the kind that was picked in \"New batteries put in\": the buttons are written anew with each pick, and the focus goes back to the same kind", () => {
  /** @type {string[]} */ const sought = [];
  /** A button of the question. @param {string} kind */
  const button = (kind) => el({ dataset: { act: "pw-pick", name: "paper 1", kind }, isConnected: true });
  const run = (/** @type {any} */ active) => {
    const fresh = el();
    const scope = el({ contains: (/** @type {unknown} */ node) => node === active, querySelector: (/** @type {string} */ selector) => (sought.push(selector), fresh) });
    const keepFocus = runInNewContext(`${fn("keepFocus")}\nkeepFocus`, { document: { activeElement: active }, HTMLElement: Duck, CSS: { escape: (/** @type {string} */ value) => value.replace(/ /g, "\\ ") } });
    // The slot is written anew: the button the keyboard stood on is no longer in the page.
    keepFocus(scope, () => void (active.isConnected = false));
    return fresh.focused;
  };
  assert.equal(run(button("lithium")), 1);
  assert.equal(sought.at(-1), '[data-act="pw-pick"][data-name="paper\\ 1"][data-kind="lithium"]', "the same kind, not the first button of that action");
  run(button("nimh"));
  assert.equal(sought.at(-1), '[data-act="pw-pick"][data-name="paper\\ 1"][data-kind="nimh"]');
  // The question's markup carries what the keyboard is found by.
  const html = battery.powerBatteriesHtml(power(), "paper 1", NOW, { ask: "fresh", busy: false, kind: "lithium" });
  assert.deepEqual([...html.matchAll(/data-act="pw-pick" data-name="paper 1" data-kind="(\w+)" aria-pressed="(\w+)"/g)].map(([, kind, pressed]) => `${kind}:${pressed}`), ["alkaline:false", "lithium:true", "nimh:false"]);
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
