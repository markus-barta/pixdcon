/**
 * The save queue of a photo frame's settings form (web/frames/saver.js,
 * PIXD-114): settings save on change. These tests drive the queue with a
 * form, a PATCH and a clock of their own: what is sent, when, and what the
 * rows say. No DOM, no pixdcon, no real timer.
 *
 * Owner: UI worker.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { SAVED_MS, SETTLE_MS, changedKeys, createSaver } from "../../web/frames/saver.js";

const NAME = "@name";

/** Let the awaits of the queue run. */
async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * A form (its values by row key), a PATCH that is answered by the test, and
 * a clock that moves when the test says so.
 *
 * @param {Record<string, unknown>} values the form as built
 * @param {{alive?: () => boolean, problem?: (key: string) => string, byFrame?: boolean, after?: (saver: ReturnType<typeof createSaver>, form: Record<string, unknown>) => void}} [o] after: what the page does after every save (frames.js rebuilds the form from the overview when nothing waits)
 */
function rig(values, o = {}) {
  const form = { ...values };
  let clock = 1_000_000;
  /** @type {Array<{at: number, fn: () => void}>} */
  let timers = [];
  /** @type {Array<{body: any, ok: () => void, fail: (reason: string) => void}>} */
  const patches = [];
  const counts = { after: 0, paint: 0, saved: /** @type {any[]} */ ([]) };
  /** @type {ReturnType<typeof createSaver>|null} */
  let saverRef = null;
  const saver = createSaver({
    read: () => ({ ...form }),
    problem: o.problem ?? (() => ""),
    patch: (body) => new Promise((resolve, reject) => patches.push({ body, ok: () => resolve(undefined), fail: (reason) => reject(new Error(reason)) })),
    after: async () => {
      counts.after += 1;
      if (o.after && saverRef) o.after(saverRef, form);
    },
    paint: () => {
      counts.paint += 1;
    },
    alive: o.alive ?? (() => true),
    nameKey: NAME,
    roomKey: "@room",
    savedText: (key) => (o.byFrame && key !== NAME ? "Sent" : "Saved"),
    failedText: (error) => `Not ${o.byFrame ? "sent" : "saved"}: ${error instanceof Error ? error.message : String(error)}`,
    saved: (body) => counts.saved.push(body),
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = { at: clock + ms, fn };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      timers = timers.filter((t) => t !== timer);
    },
  });
  saverRef = saver;
  saver.rebase({ ...form });
  return {
    saver,
    form,
    patches,
    counts,
    /** Edit a row as a person does: the value changes, then the queue hears of it. */
    edit(/** @type {string} */ key, /** @type {unknown} */ value, typed = false) {
      form[key] = value;
      saver.edited(key, typed);
    },
    /** Let time pass; timers that are due fire in order. */
    async pass(/** @type {number} */ ms) {
      clock += ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= clock).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        due.fn();
        await settle();
      }
      await settle();
    },
    now: () => clock,
    waiting: () => timers.length,
  };
}

test("saver: a choice goes at once, with only the key that changed", async () => {
  const r = rig({ order: "date", fit: "fill", gamma: 0.65 });
  r.edit("order", "random");
  assert.equal(r.saver.settling, true, "until the timer of 0 ms fires");
  await r.pass(0);
  assert.deepEqual(r.patches.map((p) => p.body), [{ settings: { order: "random" } }]);
  assert.equal(r.saver.busy, true);
  r.patches[0].ok();
  await settle();
  assert.equal(r.saver.busy, false);
  assert.deepEqual(r.saver.pending(), [], "pixdcon has it now");
  assert.deepEqual(r.saver.marks.get("order"), { state: "saved", text: "Saved", until: r.now() + SAVED_MS, retry: false });
  assert.deepEqual(r.counts.saved, [{ settings: { order: "random" } }]);
  assert.equal(r.counts.after, 1, "a fresh overview follows the save");
});

test("saver: typing and sliding settle 600 ms; a newer edit starts the wait anew and one PATCH carries the last value", async () => {
  const r = rig({ gamma: 0.65, battery_mah: 1200 });
  r.edit("gamma", 0.7, true);
  await r.pass(SETTLE_MS - 1);
  assert.equal(r.patches.length, 0, "not before it rests");
  r.edit("gamma", 0.75, true);
  r.edit("gamma", 0.8, true);
  assert.equal(r.waiting(), 1, "one timer, the newest");
  await r.pass(SETTLE_MS - 1);
  assert.equal(r.patches.length, 0, "the wait started anew");
  await r.pass(1);
  assert.deepEqual(r.patches.map((p) => p.body), [{ settings: { gamma: 0.8 } }]);
  r.patches[0].ok();
  await settle();
  // Back to the value pixdcon has before the timer fires: nothing to send.
  r.edit("battery_mah", 1500, true);
  r.edit("battery_mah", 1200, true);
  await r.pass(SETTLE_MS);
  assert.equal(r.patches.length, 1);
});

test("saver: the name goes as displayName, settings beside it, in one PATCH", async () => {
  const r = rig({ [NAME]: "", order: "date" });
  r.edit(NAME, "Hall", true);
  r.edit("order", "random");
  await r.pass(0);
  assert.deepEqual(r.patches.map((p) => p.body), [{ displayName: "Hall", settings: { order: "random" } }]);
});

test("saver: the room goes as room (Display Admin, PIXD-138), beside the name and the settings, in one PATCH", async () => {
  const r = rig({ [NAME]: "", "@room": "", order: "date" });
  r.edit("@room", "Wohnzimmer", true);
  r.edit("order", "random");
  await r.pass(0);
  assert.deepEqual(r.patches.map((p) => p.body), [{ room: "Wohnzimmer", settings: { order: "random" } }]);
});

test("saver: one PATCH at a time; what is edited while it runs goes when it is through, alone", async () => {
  const r = rig({ order: "date", fit: "fill", date: "month" });
  r.edit("order", "random");
  await r.pass(0);
  r.edit("fit", "fit");
  await r.pass(0);
  assert.equal(r.patches.length, 1, "the second edit found the queue busy");
  r.edit("date", "day", true);
  r.patches[0].ok();
  await settle();
  assert.deepEqual(r.patches.map((p) => p.body), [{ settings: { order: "random" } }], "date still settles: its timer sends, with what waits");
  await r.pass(SETTLE_MS);
  assert.deepEqual(r.patches[1].body, { settings: { fit: "fit", date: "day" } });
  r.patches[1].ok();
  await settle();
  assert.deepEqual(r.saver.pending(), []);
  assert.equal(r.patches.length, 2);
});

test("saver (gate PR #56, 1): an edit whose settle time runs out during 'Send again' is sent when the resend is through", async () => {
  const r = rig({ brightness: 0.72, order: "date" }, { byFrame: true });
  const again = r.saver.resend({ settings: { brightness: 0.4 } });
  assert.equal(r.saver.busy, true);
  r.edit("order", "random", true);
  await r.pass(SETTLE_MS);
  assert.deepEqual(r.patches.map((p) => p.body), [{ settings: { brightness: 0.4 } }], "the timer fired while the resend ran: nothing sent yet");
  assert.equal(r.saver.settling, false);
  assert.deepEqual(r.saver.pending(), ["order"]);
  r.patches[0].ok();
  await settle();
  assert.deepEqual(r.patches.map((p) => p.body), [{ settings: { brightness: 0.4 } }, { settings: { order: "random" } }], "the resend drained the edit");
  r.patches[1].ok();
  // "Send again" is through when what it drained is through.
  await again;
  assert.deepEqual(r.saver.pending(), []);
  assert.equal(r.saver.marks.get("order")?.text, "Sent");
  // A second "Send again" while one runs is not a second PATCH.
  void r.saver.resend({ settings: { brightness: 0.4 } });
  await r.saver.resend({ settings: { brightness: 0.4 } });
  assert.equal(r.patches.length, 3);
  r.patches[2].ok();
  await settle();
});

test("saver: a failed resend says so in the form's note; a failed change says so at its row with Retry and is not sent again by itself", async () => {
  const r = rig({ order: "date", fit: "fill" }, { byFrame: true });
  const again = r.saver.resend({ settings: { brightness: 0.4 } });
  r.patches[0].fail("pixdcon answered 502");
  await again;
  assert.equal(r.saver.note, "Not sent: pixdcon answered 502");
  r.edit("order", "random");
  assert.equal(r.saver.note, null, "an edit is a new try");
  await r.pass(0);
  r.patches[1].fail("order must be date or random");
  await settle();
  assert.deepEqual(r.saver.marks.get("order"), { state: "failed", text: "Not sent: order must be date or random", until: Infinity, retry: true });
  assert.deepEqual(r.saver.failed(), ["order"]);
  assert.deepEqual(r.saver.pending(), ["order"], "the form keeps what was chosen");
  // Another row's change goes; the failed one stays out of it.
  r.edit("fit", "fit");
  await r.pass(0);
  assert.deepEqual(r.patches[2].body, { settings: { fit: "fit" } });
  r.patches[2].ok();
  await settle();
  assert.equal(r.patches.length, 3, "no loop: the failed key is not retried by the drain");
  // Retry sends it.
  void r.saver.retry("order");
  await settle();
  assert.deepEqual(r.patches[3].body, { settings: { order: "random" } });
  r.patches[3].ok();
  await settle();
  assert.deepEqual([r.saver.failed(), r.saver.pending()], [[], []]);
  // And so does an edit of the row.
  r.edit("order", "date");
  await r.pass(0);
  r.patches[4].fail("no");
  await settle();
  assert.deepEqual(r.saver.failed(), ["order"]);
  r.edit("order", "newest");
  assert.deepEqual(r.saver.failed(), [], "what the row said about the last try is gone");
  await r.pass(0);
  assert.deepEqual(r.patches[5].body, { settings: { order: "newest" } });
});

test("saver (PIXD-159): a row edited again while its save runs is not marked by that save's failure; its newer value goes, unchanged rows say why and offer Retry", async () => {
  const r = rig({ gamma: 0.65, fit: "fill" });
  r.edit("gamma", 0.7, true);
  r.edit("fit", "fit");
  await r.pass(SETTLE_MS);
  assert.deepEqual(r.patches.map((p) => p.body), [{ settings: { gamma: 0.7, fit: "fit" } }]);
  // While it runs, gamma is slid on to 0.8 and rests.
  r.edit("gamma", 0.8, true);
  await r.pass(SETTLE_MS);
  assert.equal(r.patches.length, 1, "busy: the newer value waits");
  r.patches[0].fail("pixdcon answered 502");
  await settle();
  assert.deepEqual(r.patches[1]?.body, { settings: { gamma: 0.8 } }, "the newer value went after the failure");
  assert.equal(r.saver.marks.get("gamma")?.state, undefined, "no failure mark of the older value while the newer one runs");
  assert.deepEqual(r.saver.marks.get("fit"), { state: "failed", text: "Not saved: pixdcon answered 502", until: Infinity, retry: true }, "an unchanged row still says why");
  r.patches[1].ok();
  await settle();
  assert.equal(r.saver.marks.get("gamma")?.state, "saved");
  assert.deepEqual(r.saver.failed(), ["fit"]);
});

test("saver (PIXD-159, gate r1): a row moved back to what pixdcon had while its save ran still says that save failed; nothing new goes, so the failure is not hidden", async () => {
  const r = rig({ gamma: 0.65 });
  r.edit("gamma", 0.7, true);
  await r.pass(SETTLE_MS);
  r.edit("gamma", 0.65, true);
  await r.pass(SETTLE_MS);
  r.patches[0].fail("pixdcon did not answer in time");
  await settle();
  assert.equal(r.patches.length, 1, "nothing to send: the form holds what pixdcon had");
  assert.deepEqual(r.saver.marks.get("gamma"), { state: "failed", text: "Not saved: pixdcon did not answer in time", until: Infinity, retry: true });
});

test("saver: a value the browser refuses is not sent and says why, without Retry; the other rows go", async () => {
  const r = rig({ battery_mah: 1200, order: "date" }, { problem: (key) => (key === "battery_mah" ? "Value must be greater than or equal to 100." : "") });
  r.edit("battery_mah", 5, true);
  r.edit("order", "random");
  await r.pass(0);
  assert.deepEqual(r.patches.map((p) => p.body), [{ settings: { order: "random" } }]);
  assert.deepEqual(r.saver.marks.get("battery_mah"), { state: "failed", text: "Value must be greater than or equal to 100.", until: Infinity, retry: false });
  r.patches[0].ok();
  await settle();
  assert.equal(r.patches.length, 1);
});

test("saver: nothing is sent for a card that is gone, and Enter sends at once", async () => {
  let alive = true;
  const r = rig({ [NAME]: "" }, { alive: () => alive });
  r.edit(NAME, "Hall", true);
  void r.saver.flushNow();
  await settle();
  assert.deepEqual(r.patches.map((p) => p.body), [{ displayName: "Hall" }], "Enter does not wait for the settle time");
  assert.equal(r.saver.settling, false);
  r.patches[0].ok();
  await settle();
  alive = false;
  r.edit(NAME, "Stairs", true);
  await r.pass(SETTLE_MS);
  assert.equal(r.patches.length, 1, "the frame was removed: its timer sends nothing");
});

test("saver: what rows say has its time; a rebuilt form is the new baseline", async () => {
  const r = rig({ order: "date", fit: "fill" });
  r.edit("order", "random");
  await r.pass(0);
  r.patches[0].ok();
  await settle();
  assert.equal(r.saver.fresh, true);
  assert.equal(r.saver.expire(r.now() + SAVED_MS - 1), false);
  assert.equal(r.saver.expire(r.now() + SAVED_MS), true, "the row's Saved is dropped");
  assert.equal(r.saver.marks.size, 0);
  await r.pass(2 * SAVED_MS);
  assert.equal(r.saver.fresh, false);
  // A failure is dropped with the form it belonged to.
  r.edit("fit", "fit");
  await r.pass(0);
  r.patches[1].fail("no");
  await settle();
  r.form.fit = "fill";
  r.saver.rebase({ ...r.form });
  assert.deepEqual([r.saver.failed(), r.saver.pending()], [[], []]);
});

test("saver: changedKeys compares values, also windows and lists", () => {
  assert.deepEqual(changedKeys({ a: 1, night: { start: "23:00", end: "07:00" }, n: null }, { a: 1, night: { start: "23:00", end: "07:00" }, n: null }), []);
  assert.deepEqual(changedKeys({ a: 2, night: null, n: null }, { a: 1, night: { start: "23:00", end: "07:00" }, n: null }), ["a", "night"]);
  // A set's list (iPad range_years): the same years are no change, another pick is.
  assert.deepEqual(changedKeys({ range_years: [2019, 2021] }, { range_years: [2019, 2021] }), []);
  assert.deepEqual(changedKeys({ range_years: [2019] }, { range_years: [2019, 2021] }), ["range_years"]);
});

test("saver (PIXD-146): a typed value is a draft: no save sends it, not even another row's, until it is committed", async () => {
  const r = rig({ [NAME]: "Kitchen", "@room": "", interval: 60 });
  // Room is committed and goes; while its PATCH runs, the name is typed (a draft).
  r.edit("@room", "Esszimmer");
  await r.pass(0);
  assert.deepEqual(r.patches.map((p) => p.body), [{ room: "Esszimmer" }]);
  r.form[NAME] = "K";
  r.saver.draft(NAME);
  assert.equal(r.waiting(), 0, "a draft schedules nothing");
  r.patches[0].ok();
  await r.pass(SETTLE_MS * 4);
  assert.equal(r.patches.length, 1, "the save's follow-up does not take the draft");
  // A choice of another row goes, without the draft.
  r.edit("interval", 120);
  await r.pass(0);
  assert.deepEqual(r.patches[1].body, { settings: { interval: 120 } });
  r.patches[1].ok();
  await r.pass(0);
  assert.ok(r.saver.drafting);
  // The field is left: the name goes.
  r.form[NAME] = "Küche";
  r.edit(NAME, "Küche");
  await r.pass(0);
  assert.deepEqual(r.patches[2].body, { displayName: "Küche" });
  assert.equal(r.saver.drafting, false);
});

test("saver (PIXD-146): the page changing commits every draft; Enter (flushNow) too", async () => {
  const r = rig({ [NAME]: "a", "@room": "" });
  r.form[NAME] = "ab";
  r.saver.draft(NAME);
  void r.saver.commitDrafts();
  await r.pass(0);
  assert.deepEqual(r.patches.map((p) => p.body), [{ displayName: "ab" }]);
  r.patches[0].ok();
  await r.pass(0);
  r.form["@room"] = "Bad";
  r.saver.draft("@room");
  void r.saver.flushNow();
  await r.pass(0);
  assert.deepEqual(r.patches[1].body, { room: "Bad" });
  r.patches[1].ok();
  await r.pass(0);
  assert.equal(await r.saver.commitDrafts(), undefined, "nothing to commit: nothing sent");
  assert.equal(r.patches.length, 2);
});

test("saver (PIXD-146, Codex round 2 on #83): a draft committed by the page changing replaces an older failure of its row and goes", async () => {
  const r = rig({ [NAME]: "a", "@room": "" });
  r.edit(NAME, "First");
  await r.pass(0);
  r.form[NAME] = "Second";
  r.saver.draft(NAME);
  r.patches[0].fail("no answer");
  await r.pass(0);
  assert.equal(r.saver.marks.get(NAME)?.state, "failed", "the first try failed");
  assert.equal(r.patches.length, 1, "the draft did not go with the follow-up");
  void r.saver.commitDrafts();
  await r.pass(0);
  assert.deepEqual(r.patches[1]?.body, { displayName: "Second" }, "the newer value goes, the old failure gone");
});

test("saver (PIXD-146, Codex round 3 on #83): commit sends a row's draft and nothing else; focus passing a failed row does not resend it", async () => {
  const r = rig({ [NAME]: "a", "@room": "" });
  r.edit("@room", "Bad");
  await r.pass(0);
  r.patches[0].fail("no answer");
  await r.pass(0);
  r.saver.commit("@room");
  await r.pass(SETTLE_MS);
  assert.equal(r.patches.length, 1, "no draft: focus leaving the failed row sends nothing");
  r.form[NAME] = "b";
  r.saver.draft(NAME);
  r.saver.commit(NAME);
  await r.pass(0);
  assert.deepEqual(r.patches[1]?.body, { displayName: "b" });
});

/**
 * pixdcon as the page sees it (PIXD-169): what it holds, and the page's
 * rebuild rule (frames.js): after a save the form is built anew from the
 * overview only when nothing is pending, settling or busy.
 * @param {Record<string, unknown>} held
 */
function server(held) {
  // The signature of the form as last built: frames.js rebuilds only when the overview differs (sigOf) (gate r1).
  let sig = JSON.stringify(held);
  return {
    held,
    /** @param {ReturnType<typeof createSaver>} saver @param {Record<string, unknown>} form */
    rebuild(saver, form) {
      if (JSON.stringify(held) === sig) return false;
      if (saver.pending().length || saver.settling || saver.busy) return false;
      Object.assign(form, held);
      saver.rebase({ ...held });
      sig = JSON.stringify(held);
      return true;
    },
  };
}

test("saver (PIXD-169): a failed save at the baseline, retried while another save runs, is sent once and the form is not rebuilt under it", async () => {
  const px = server({ gamma: 0.65, fit: "fill" });
  const r = rig({ gamma: 0.65, fit: "fill" }, { after: (saver, form) => px.rebuild(saver, form) });
  r.edit("gamma", 0.7, true);
  await r.pass(SETTLE_MS);
  r.edit("gamma", 0.65, true); // back to what pixdcon had, while 0.7 is on its way
  r.edit("fit", "fit");
  await r.pass(SETTLE_MS);
  px.held.gamma = 0.7; // pixdcon took 0.7, but the answer was lost
  r.patches[0].fail("pixdcon did not answer in time");
  await settle();
  assert.deepEqual(r.patches[1]?.body, { settings: { fit: "fit" } }, "the drain sends fit; gamma waits for Retry");
  assert.equal(r.saver.marks.get("gamma")?.state, "failed");
  void r.saver.retry("gamma"); // while fit's save runs
  await settle();
  assert.ok(r.saver.pending().includes("gamma"), "the retried row waits: no rebuild under it");
  px.held.fit = "fit";
  r.patches[1].ok();
  await settle();
  assert.deepEqual(r.patches[2]?.body, { settings: { gamma: 0.65 } }, "gamma goes once, at the baseline value");
  px.held.gamma = 0.65;
  r.patches[2].ok();
  await settle();
  assert.equal(r.patches.length, 3);
  assert.deepEqual([r.saver.failed(), r.saver.pending()], [[], []]);
  assert.deepEqual(px.held, { gamma: 0.65, fit: "fit" }, "pixdcon holds what the form shows");
});

test("saver (PIXD-169): an uncertain row nobody tries again is settled by the next overview: no send, the form shows what pixdcon holds", async () => {
  const px = server({ gamma: 0.65, fit: "fill" });
  const r = rig({ gamma: 0.65, fit: "fill" }, { after: (saver, form) => px.rebuild(saver, form) });
  r.edit("gamma", 0.7, true);
  await r.pass(SETTLE_MS);
  r.edit("gamma", 0.65, true);
  await r.pass(SETTLE_MS);
  px.held.gamma = 0.7;
  r.patches[0].fail("pixdcon did not answer in time");
  await settle();
  // The rebuild ran after the failed save: nothing was pending.
  assert.equal(r.form.gamma, 0.7, "the form shows what pixdcon holds");
  await r.saver.flushNow();
  assert.equal(r.patches.length, 1, "no automatic resend");
  assert.deepEqual([r.saver.failed(), r.saver.pending()], [[], []]);
});

test("saver (PIXD-169): a committed draft back at the baseline after a failed save goes once; a failure of that send waits for Retry (no loop)", async () => {
  const r = rig({ [NAME]: "a", "@room": "" });
  r.edit(NAME, "b");
  await r.pass(0);
  r.patches[0].fail("no answer");
  await settle();
  r.form[NAME] = "a";
  r.saver.draft(NAME);
  void r.saver.commitDrafts();
  await settle();
  assert.deepEqual(r.patches[1]?.body, { displayName: "a" });
  r.patches[1].fail("no answer");
  await settle();
  await r.pass(SETTLE_MS * 3);
  assert.equal(r.patches.length, 2, "no automatic resend");
  assert.equal(r.saver.marks.get(NAME)?.state, "failed");
  void r.saver.retry(NAME);
  await settle();
  assert.deepEqual(r.patches[2]?.body, { displayName: "a" });
});

test("saver (PIXD-169, gate r1): a person who moves a row back while its Retry runs keeps that newer try when the Retry fails; it goes once, at the baseline", async () => {
  const px = server({ gamma: 0.65 });
  const r = rig({ gamma: 0.65 }, { after: (saver, form) => px.rebuild(saver, form) });
  r.edit("gamma", 0.7, true);
  await r.pass(SETTLE_MS);
  px.held.gamma = 0.7; // it arrived; the answer did not
  r.patches[0].fail("pixdcon did not answer in time");
  await settle();
  assert.equal(r.saver.marks.get("gamma")?.state, "failed");
  void r.saver.retry("gamma"); // sends 0.7 again
  await settle();
  assert.deepEqual(r.patches[1]?.body, { settings: { gamma: 0.7 } });
  r.edit("gamma", 0.65, true); // the person slides back while the Retry runs
  await r.pass(SETTLE_MS);
  r.patches[1].fail("pixdcon did not answer in time");
  await settle();
  assert.deepEqual(r.patches[2]?.body, { settings: { gamma: 0.65 } }, "the newer try goes, at the baseline");
  px.held.gamma = 0.65;
  r.patches[2].ok();
  await settle();
  assert.equal(r.patches.length, 3);
  assert.deepEqual([r.saver.failed(), r.saver.pending()], [[], []]);
  assert.equal(px.held.gamma, 0.65);
});

test("saver (PIXD-169, gate r1): a retried row whose value the browser refuses ends its try: it says why, sends nothing, and does not hold the form's rebuild", async () => {
  /** @type {Record<string, unknown>} */
  const refused = {};
  const r = rig({ battery_mah: 1200 }, { problem: (key) => (refused[key] ? "Whole numbers only" : "") });
  r.edit("battery_mah", 1500);
  await r.pass(0);
  r.patches[0].fail("no answer");
  await settle();
  // The person types 1200.1: the form reads it as 1200 (the baseline), the browser refuses it.
  refused.battery_mah = true;
  r.edit("battery_mah", 1200, true);
  await r.pass(SETTLE_MS);
  assert.equal(r.patches.length, 1, "nothing is sent");
  assert.deepEqual(r.saver.marks.get("battery_mah"), { state: "failed", text: "Whole numbers only", until: Infinity, retry: false });
  assert.deepEqual(r.saver.pending(), [], "the form may be rebuilt from pixdcon's answer");
});

