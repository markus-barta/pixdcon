/**
 * The screen times form (web/js/view/hours.js, PIXD-223), every order of
 * things: a person who edits, saves, takes back; somebody else who saves;
 * live updates that come late; answers that are lost, or overtake the live
 * updates. All reachable states are walked, with the functions the page uses;
 * what must hold is asked of a record kept beside them, not of the draft.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { askedHours, editHours, hoursForm, hoursText, sendHours } from "../../web/js/view/hours.js";

const FAILED = "Not confirmed.";
const OFF = "";

/**
 * @typedef {object} World
 * @property {string} server what config.json says
 * @property {string} page what the page was told last
 * @property {string[]} late live updates on their way, oldest first
 * @property {any} draft
 * @property {string|null} failure
 * @property {any} call the save on its way: asked for, or carried out and not answered yet (`skips`: the live updates its answer is newer than)
 * @property {{switched: boolean, pair: string}|null} mine what the person changed and nobody ended: kept here, not read from the draft
 * @property {string[]} seen the values the person was shown as saved
 */

/** @param {World} w */
const formOf = (w) => hoursForm(w.draft, w.page, { busy: Boolean(w.call), failure: w.failure });

/** What the page puts before the person counts as shown. @param {World} w @returns {World} */
function look(w) {
  const form = formOf(w);
  const shown = !form.save ? (form.switched ? form.pair : OFF) : form.save.label === "Save mine instead" ? form.save.over : null;
  return shown === null || w.seen.includes(shown) ? w : { ...w, seen: [...w.seen, shown].sort() };
}

/** @param {World} w @param {string[]} pairs @param {number} most live updates on their way at once @returns {Array<[string, World]>} */
function steps(w, pairs, most) {
  /** @type {Array<[string, World]>} */ const out = [];
  const form = formOf(w);
  if (!w.call) {
    const edit = (/** @type {string} */ what, /** @type {any} */ change) => {
      const draft = editHours(w.draft, w.page, change);
      const mine = { switched: form.switched, pair: form.pair || "07:00 22:00", ...change };
      // Set back to what is shown as saved, and never sent: there is nothing of the person's left.
      out.push([what, { ...w, draft, failure: null, mine: draft ? mine : null }]);
      if (!draft) assert.ok((w.draft?.sent ?? null) === null && (mine.switched ? mine.pair : OFF) === w.page, `${what}: the change is gone although something else is saved`);
    };
    edit(form.switched ? "turn off" : "turn on", { switched: !form.switched });
    if (form.switched) for (const pair of pairs) if (pair !== form.pair) edit(`type ${pair}`, { pair });
    if (form.save) out.push(["Revert", { ...w, draft: null, failure: null, mine: null }]);
    if (form.save?.ready) {
      const { draft, body } = sendHours(w.draft, form.save.over);
      const mine = /** @type {any} */ (w.mine);
      assert.equal(hoursText(body.screenTimes), mine.switched ? mine.pair : OFF, "what is sent is what the person sees");
      out.push([form.save.label, { ...w, draft, failure: null, call: { asked: hoursText(body.screenTimes), over: hoursText(body.replaces) } }]);
    }
  } else if (!("answer" in w.call)) {
    const { asked, over } = w.call;
    if (w.server === over || w.server === asked) {
      if (w.server !== asked) assert.ok(w.seen.includes(w.server), `${asked} replaced ${w.server}, which this person was never shown`);
      const late = w.server === asked ? w.late : [...w.late, asked];
      const done = { ...w, server: asked, late };
      out.push(["pixdcon saves it", { ...done, call: { asked, answer: "saved", skips: late.length } }]);
      out.push(["pixdcon saves it, the answer is lost", { ...done, call: null, failure: FAILED }]);
    } else {
      out.push(["pixdcon refuses it", { ...w, call: { asked, answer: "refused", says: w.server, skips: w.late.length } }]);
      out.push(["pixdcon refuses it, the answer is lost", { ...w, call: null, failure: FAILED }]);
    }
    out.push(["it never arrives", { ...w, call: null, failure: FAILED }]);
  } else {
    // The answer says what was saved then: live updates from before it change nothing any more.
    const { answer, asked, says, skips } = w.call;
    const next = { ...w, call: null, page: skips ? w.late[skips - 1] : w.page, late: w.late.slice(skips) };
    // Unless the page has heard of something newer already.
    if (skips) assert.equal(next.page, answer === "saved" ? asked : says);
    out.push(answer === "saved" ? ["saved, says the answer", { ...next, draft: null, failure: null, mine: null }] : ["refused, says the answer", { ...next, failure: "Not saved." }]);
  }
  if (w.late.length < most) for (const value of [OFF, ...pairs.filter((pair) => !pair.startsWith(" "))]) if (value !== w.server) out.push([`somebody saves ${value || "off"}`, { ...w, server: value, late: [...w.late, value] }]);
  if (w.failure) out.push(["pixdcon restarts: what became of the save is forgotten", { ...w, failure: null }]);
  if (w.late.length) out.push(["a live update", { ...w, page: w.late[0], late: w.late.slice(1), call: w.call?.skips ? { ...w.call, skips: w.call.skips - 1 } : w.call }]);
  return out;
}

/** What must hold in every state. @param {World} w */
function check(w) {
  const form = formOf(w);
  if (w.mine) {
    assert.deepEqual([form.switched, form.pair], [w.mine.switched, w.mine.pair], "what the person changed stands there until it is saved or taken back");
    assert.ok(form.save && form.text, "and the form says that it is not saved, or what became of it");
    if (!w.call && w.failure !== "Not saved." && w.draft?.sent === (w.mine.switched ? w.mine.pair : OFF) && w.page === w.draft.over && w.page !== w.draft.sent)
      assert.match(form.text, /^Not confirmed\. .*Save again to be sure\.$/, "what was sent as it stands here may be saved, also after a restart");
  } else assert.deepEqual([form.switched ? form.pair : OFF, form.save], [w.page, null], "nothing changed: the form shows what is saved");
  if (w.call || w.late.length) return;
  assert.equal(w.page, w.server, "the page has heard of everything");
  if (w.draft && form.save?.ready && w.server !== askedHours(w.draft)) {
    assert.equal(form.save.over, w.server, "one press saves it: the button names what is saved");
    if (form.save.label === "Save mine instead") assert.ok(form.text.includes(w.server ? w.server.replace(" ", " to ") : "off"), "and the text says what that is");
  }
}

/** @param {string[]} pairs @param {number} most */
function walk(pairs, most) {
  /** @type {Map<string, {before: string|null, by: string}>} */ const known = new Map();
  /** @type {World[]} */ const open = [];
  let moves = 0;
  const reach = (/** @type {World} */ raw, /** @type {string|null} */ before, /** @type {string} */ by) => {
    const w = look(raw);
    const key = JSON.stringify([w.server, w.page, w.late, w.draft, w.failure, w.call, w.mine, w.seen]);
    if (known.has(key)) return;
    known.set(key, { before, by });
    try { check(w); } catch (error) { throw told(error, key); }
    open.push(w);
  };
  /** The shortest way to it. @param {any} error @param {string|null} key @param {string} [last] */
  const told = (error, key, last) => {
    const way = last ? [last] : [];
    for (let at = key; at; at = known.get(at)?.before ?? null) way.unshift(/** @type {any} */ (known.get(at)).by);
    return new Error(`${error.message}\n  ${way.join("\n  ")}`);
  };
  for (const saved of [OFF, pairs[0]]) reach({ server: saved, page: saved, late: [], draft: null, failure: null, call: null, mine: null, seen: [] }, null, `saved: ${saved || "off"}`);
  for (let w = open.shift(); w; w = open.shift()) {
    const key = JSON.stringify([w.server, w.page, w.late, w.draft, w.failure, w.call, w.mine, w.seen]);
    let next;
    try { next = steps(w, pairs, most); } catch (error) { throw told(error, key, "and then"); }
    for (const [by, to] of next) { moves += 1; reach(to, key, by); }
  }
  return { states: known.size, moves };
}

test("screen times form (PIXD-223): in every order of edits, saves, lost answers, late live updates and somebody else's changes nothing typed is lost, nothing unseen is replaced, and the form shows what is saved", (t) => {
  const pairs = ["06:30 18:00", "06:30 20:00", " 20:00"].concat(process.env.HOURS_WIDE ? ["08:00 20:00"] : []);
  const began = Date.now();
  const { states, moves } = walk(pairs, Number(process.env.HOURS_LATE ?? 1));
  t.diagnostic(`${states} states, ${moves} moves, ${Date.now() - began} ms`);
  assert.ok(states > 1_000, `only ${states} states`);
});

test("screen times form: a save that pixdcon did not confirm says that Save can be pressed again, a refusal does not", () => {
  const draft = editHours(null, "06:30 18:00", { pair: "06:30 20:00" });
  for (const [failure, says] of [
    ["Not confirmed: pixdcon did not answer within 15 s.", "Not confirmed: pixdcon did not answer within 15 s. Save again to be sure."],
    ["Not saved: Not these.", "Not saved: Not these."],
  ]) {
    const form = hoursForm(draft, "06:30 18:00", { busy: false, failure });
    assert.deepEqual([form.text, form.bad, form.save], [says, true, { label: "Save", over: "06:30 18:00", ready: true }]);
  }
});
