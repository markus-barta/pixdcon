/**
 * The days of the History control (PIXD-206): the calendar arithmetic, the
 * steps of its arrows and the line under them. How the pane sends them is in
 * client.test.js ("History (PIXD-206)" and the kind "device history").
 */

process.env.TZ = "Europe/Vienna";

import assert from "node:assert/strict";
import test from "node:test";
import { dayAfter, dayText } from "../../web/js/format.js";
import { historyLine, historySteps, previewCaption } from "../../web/js/view/model.js";

const history = { day: /** @type {string|null} */ (null), until: null, first: "2026-10-20", last: "2026-12-21", state: /** @type {const} */ ("today"), message: null };

test("History days: a day is a calendar day across the clock changes, the months and the years", () => {
  for (const [day, next] of [["2026-10-24", "2026-10-25"], ["2026-10-25", "2026-10-26"], ["2026-03-28", "2026-03-29"], ["2026-03-29", "2026-03-30"], ["2026-12-31", "2027-01-01"], ["2028-02-28", "2028-02-29"]]) {
    assert.equal(dayAfter(day, 1), next);
    assert.equal(dayAfter(next, -1), day);
  }
  assert.equal(dayText("2026-12-03"), "Thu 3 Dec");
});

test("History days: the arrows go from today to yesterday and back, and stop at the first day", () => {
  assert.deepEqual(historySteps(history, null), { previous: "2026-12-21", next: undefined });
  assert.deepEqual(historySteps(history, "2026-12-21"), { previous: "2026-12-20", next: null });
  assert.deepEqual(historySteps(history, "2026-10-20"), { previous: undefined, next: "2026-10-21" });
  assert.deepEqual(historySteps({ ...history, first: "2026-12-22" }, null), { previous: undefined, next: undefined }, "nothing kept yet");
});

test("History days: the line says what the display does with the day", () => {
  const line = (/** @type {any} */ o, output = "drive") => historyLine({ desired: { output }, history: { ...history, day: "2026-12-03", ...o } });
  assert.deepEqual(line({ day: null }), { text: "Shows how a past day looked." });
  assert.deepEqual(line({ state: "loading" }), { text: "Loading Thu 3 Dec…", spinner: true });
  assert.deepEqual(line({ state: "ready", until: "2026-12-22T11:45:00Z" }), { text: "The display shows this day. Back to today at 12:45." });
  assert.deepEqual(line({ state: "ready" }, "shadow"), { text: "The preview shows this day." });
  const ready = (/** @type {any} */ o) => historyLine({ desired: { output: "drive" }, ...o, history: { ...history, day: "2026-12-03", state: "ready" } }).text;
  for (const state of ["offline", "stale", "starting"]) assert.equal(ready({ health: { state } }), "The display shows this day once it is back.", state);
  assert.equal(ready({ health: { state: "online" } }), "The display shows this day.");
  assert.equal(ready({ desired: { output: "drive", mode: { value: "stop" } } }), "The display shows this day once it plays again.");
  assert.equal(ready({ desired: { output: "shadow" }, health: { state: "shadow" } }), "The preview shows this day.");
  assert.deepEqual(line({ state: "no_data" }), { text: "No prices are kept for this day." });
  assert.deepEqual(line({ state: "failed", message: "Not read." }), { text: "Not read.", bad: true });
});

test("History days: the line under the picture says when it came, and claims no day: the picture can still be the one before", () => {
  const caption = (/** @type {string} */ state, health = "online") => previewCaption(
    /** @type {any} */ ({ now: Date.parse("2026-12-22T11:00:01Z"), previews: new Map([["d1", { receivedAt: "2026-12-22T11:00:00Z" }]]) }),
    { name: "d1", type: "pixoo", size: { width: 64, height: 64 }, desired: { output: "drive", scene: { scene: "power_price" } }, health: { state: health }, history: { ...history, day: "2026-12-03", state } },
  );
  assert.equal(caption("ready"), "64 × 64 · picture 12:00:00");
  assert.equal(caption("ready", "offline"), "Last picture 12:00:00 · 1 s ago");
  assert.equal(caption("loading"), "64 × 64 · picture 12:00:00");
});
