/**
 * Pairing requests of the photo frames (web/frames/pairing.js; PIXD-136,
 * PIXD-114, gate PR #59): wherever the block of requests sits, one click on
 * Accept or Reject is heard once and sends one POST.
 *
 * The block sits in the Devices page's slot above the displays, outside the
 * frames' part, or (a Devices page without that slot) at the head of the
 * part. The part has the click handler as its own listener in both cases.
 * These tests place the block both ways in a small tree whose clicks bubble
 * as a browser's do, and answer the POSTs themselves. No DOM library, no
 * pixdcon.
 *
 * Owner: UI worker.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createPairingAnswers, seatPairing } from "../../web/frames/pairing.js";

/** An element that can hold children and listeners; a click bubbles from the element to the root, each listener of each element once. */
class Node {
  /** @param {string} name */
  constructor(name) {
    this.name = name;
    /** @type {Node|null} */
    this.parent = null;
    /** @type {Node[]} */
    this.children = [];
    /** @type {Map<string, Set<(event: any) => void>>} */
    this.listeners = new Map();
  }
  /** @param {Node} child */
  #take(child) {
    if (child.parent) child.parent.children = child.parent.children.filter((each) => each !== child);
    child.parent = this;
  }
  /** @param {Node} child */
  append(child) {
    this.#take(child);
    this.children.push(child);
  }
  /** @param {Node} child */
  prepend(child) {
    this.#take(child);
    this.children.unshift(child);
  }
  /** As a browser: the same listener added twice is one listener. @param {string} type @param {(event: any) => void} listener */
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  /** @param {string} type @param {(event: any) => void} listener */
  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }
  click() {
    /** @type {Node|null} */
    let at = this;
    while (at) {
      for (const listener of [...(at.listeners.get("click") ?? [])]) listener({ type: "click", target: this, currentTarget: at });
      at = at.parent;
    }
  }
}

/** Let the awaits of an answer run. */
async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The page as frames.js builds it: the frames' part with the click handler
 * as its own listener, the block of requests with an Accept button, and the
 * answers, whose POSTs the test holds.
 *
 * @param {{guard?: boolean}} [o] guard false: answers without the "one at a time" rule, to show what the seating alone does
 */
function page(o = {}) {
  /** @type {Array<{what: string, name: string, code: string, ok: (answer?: unknown) => void, fail: (reason: string) => void}>} */
  const posts = [];
  const said = /** @type {string[]} */ ([]);
  let handled = 0;
  const answers = createPairingAnswers({
    send: (what, name, code) => new Promise((resolve, reject) => posts.push({ what, name, code, ok: (answer) => resolve(answer), fail: (reason) => reject(new Error(reason)) })),
    said: (what, name, answer) => said.push(`${what} ${name}${typeof (/** @type {any} */ (answer))?.warning === "string" ? ` (${/** @type {any} */ (answer).warning})` : ""}`),
    failedText: (what, error) => `Not ${what}ed: ${error instanceof Error ? error.message : String(error)}`,
    paint: () => {},
    after: async () => {},
  });
  // What frames.js's onClick does for a pairing button.
  const onClick = (/** @type {any} */ event) => {
    handled += 1;
    if (o.guard === false) answers.marks.clear();
    void answers.answer(event.target.name === "reject" ? "reject" : "accept", "ipad-kitchen", "482913");
  };
  const part = new Node("part");
  part.addEventListener("click", onClick);
  const block = new Node("block");
  const [accept, reject] = [new Node("accept"), new Node("reject")];
  block.append(accept);
  block.append(reject);
  return { part, block, accept, reject, posts, said, answers, onClick, handled: () => handled };
}

test("pairing: one click on Accept is one POST, with the block in the Devices page's slot and with the block at the head of the frames' part", async () => {
  // In the slot above the displays: the block is outside the part and has the handler itself.
  {
    const p = page({ guard: false });
    const [main, slot] = [new Node("main"), new Node("slot")];
    main.append(slot);
    main.append(p.part);
    seatPairing(p.block, p.part, slot, p.onClick);
    assert.equal(p.block.parent, slot);
    p.accept.click();
    await settle();
    assert.equal(p.handled(), 1, "heard once");
    assert.deepEqual(p.posts.map((post) => [post.what, post.name, post.code]), [["accept", "ipad-kitchen", "482913"]], "one POST");
  }
  // No slot (an older Devices page): the block is inside the part, whose listener hears it; its own is gone.
  {
    const p = page({ guard: false });
    seatPairing(p.block, p.part, null, p.onClick);
    assert.equal(p.block.parent, p.part);
    assert.equal(p.part.children[0], p.block, "at the head of the part");
    p.accept.click();
    await settle();
    assert.equal(p.handled(), 1, "heard once, by the part");
    assert.equal(p.posts.length, 1, "one POST, not two");
    p.reject.click();
    await settle();
    assert.deepEqual(p.posts.map((post) => post.what), ["accept", "reject"], "and one for Reject");
  }
  // What the gate found: the block inside the part with a listener of its own is two POSTs for one click. seatPairing is what prevents it.
  {
    const p = page({ guard: false });
    p.block.addEventListener("click", p.onClick);
    p.part.prepend(p.block);
    p.accept.click();
    await settle();
    assert.equal(p.posts.length, 2, "the fault, reproduced without the seating");
  }
});

test("pairing: the block moves between the two placements without gaining or losing a listener", async () => {
  const p = page({ guard: false });
  const [main, slot] = [new Node("main"), new Node("slot")];
  main.append(slot);
  main.append(p.part);
  // The Devices page is mounted again and again: seating twice in the slot is still one listener.
  seatPairing(p.block, p.part, slot, p.onClick);
  seatPairing(p.block, p.part, slot, p.onClick);
  p.accept.click();
  await settle();
  assert.equal(p.posts.length, 1);
  // Then a page without the slot, then one with it again.
  seatPairing(p.block, p.part, null, p.onClick);
  p.accept.click();
  await settle();
  assert.equal(p.posts.length, 2, "inside the part: once");
  seatPairing(p.block, p.part, slot, p.onClick);
  assert.equal(p.block.parent, slot);
  p.accept.click();
  await settle();
  assert.equal(p.posts.length, 3, "back in the slot: once");
  assert.equal(p.handled(), 3);
});

test("pairing: while an answer for a frame is on its way, a second one for it is not sent; a failure says why and can be tried again", async () => {
  const p = page();
  seatPairing(p.block, p.part, null, p.onClick);
  // Two clicks before pixdcon answered, and a second listener as well (the fault above): still one POST.
  p.block.addEventListener("click", p.onClick);
  p.accept.click();
  p.accept.click();
  await settle();
  assert.equal(p.handled(), 4, "four deliveries");
  assert.equal(p.posts.length, 1, "one POST");
  assert.equal(p.answers.marks.get("ipad-kitchen")?.busy, "accept");
  assert.equal(await p.answers.answer("reject", "ipad-kitchen", ""), false, "nor another answer while that one runs");
  // Refused: the request says why, and the next click sends again.
  p.posts[0].fail("the codes do not match");
  await settle();
  assert.deepEqual(p.answers.marks.get("ipad-kitchen"), { error: "Not accepted: the codes do not match" });
  assert.deepEqual(p.said, []);
  p.block.removeEventListener("click", p.onClick);
  p.accept.click();
  await settle();
  assert.equal(p.posts.length, 2);
  p.posts[1].ok();
  await settle();
  assert.deepEqual(p.said, ["accept ipad-kitchen"]);
  assert.equal(p.answers.marks.has("ipad-kitchen"), false);
  // What was said of a request that is gone is forgotten; another frame's stays.
  p.answers.marks.set("gone", { error: "x" });
  p.answers.marks.set("inkplate7", { busy: "accept" });
  p.answers.keep(["inkplate7"]);
  assert.deepEqual([...p.answers.marks.keys()], ["inkplate7"]);
});

test("pairing: a request that vanishes from the overview while its answer runs, and asks again, gets no second answer meanwhile", async () => {
  const p = page();
  seatPairing(p.block, p.part, null, p.onClick);
  p.accept.click();
  await settle();
  assert.equal(p.posts.length, 1);
  // A refresh in which the request is gone (the server took the accept already, or it expired) …
  p.answers.keep([]);
  assert.equal(p.answers.marks.get("ipad-kitchen")?.busy, "accept", "an answer on its way is not forgotten");
  // … and the frame asks again: no second answer while the first runs.
  assert.equal(await p.answers.answer("accept", "ipad-kitchen", "111111"), false);
  assert.equal(p.posts.length, 1);
  // The first answer settles: its own mark goes, nothing else is touched.
  p.posts[0].ok();
  await settle();
  assert.equal(p.answers.marks.has("ipad-kitchen"), false);
  // A mark that is not the answer's own (set meanwhile) survives that answer's settling.
  p.accept.click();
  await settle();
  assert.equal(p.posts.length, 2);
  p.answers.marks.set("ipad-kitchen", { error: "said by someone else" });
  p.posts[1].ok();
  await settle();
  assert.deepEqual(p.answers.marks.get("ipad-kitchen"), { error: "said by someone else" });
});

test("pairing (PIXD-158): an answer that went through but is not on disk yet says so; it is still an answer, not a failure", async () => {
  const p = page();
  seatPairing(p.block, p.part, null, p.onClick);
  p.accept.click();
  await settle();
  p.posts[0].ok({ warning: "not on disk yet" });
  await settle();
  assert.deepEqual(p.said, ["accept ipad-kitchen (not on disk yet)"]);
  assert.equal(p.answers.marks.has("ipad-kitchen"), false, "no error at the request");
});
