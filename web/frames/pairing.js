/**
 * Pairing requests of the photo frames (PIXD-136, PIXD-114): where their
 * block sits and which one listener hears its clicks, and the one answer a
 * request gets.
 *
 * Of the DOM this uses only append, prepend and the listener calls, and it
 * makes no call itself: frames.js gives it the POST and what to repaint, the
 * tests (test/frames/pairing.test.js) a small tree of their own and a POST
 * they answer.
 *
 * Owner: UI worker.
 */

/**
 * Put the block of pairing requests where it belongs, with exactly one
 * listener for its clicks.
 *
 * In the slot the Devices page has above its displays the block stands
 * outside the frames' part, so it gets the part's click handler itself.
 * Without that slot (an older copy of the Devices page, still open across an
 * update) it sits at the head of the part, whose own listener hears what
 * bubbles up from it: the block's listener is taken away there, or one
 * click on Accept would be handled, and sent, twice.
 *
 * @param {{append: (...nodes: any[]) => void, addEventListener: (type: string, listener: (event: any) => void) => void, removeEventListener: (type: string, listener: (event: any) => void) => void}} block the pairing block
 * @param {{prepend: (...nodes: any[]) => void}} part the frames' part, which has `onClick` as its own click listener
 * @param {{append: (...nodes: any[]) => void}|null} slot the Devices page's slot for pairing requests, when it has one
 * @param {(event: any) => void} onClick the part's click handler
 */
export function seatPairing(block, part, slot, onClick) {
  if (slot) {
    slot.append(block);
    block.addEventListener("click", onClick);
  } else {
    block.removeEventListener("click", onClick);
    part.prepend(block);
  }
}

/**
 * @typedef {object} AnswerDeps
 * @property {(what: "accept"|"reject", name: string, code: string) => Promise<unknown>} send the POST; rejects when pixdcon refused or did not answer
 * @property {(what: "accept"|"reject", name: string, answer: unknown) => void} said the request was answered; `answer` is pixdcon's (it may carry a `warning`, PIXD-158)
 * @property {(what: "accept"|"reject", error: unknown) => string} failedText what the request says when it was not
 * @property {() => void} paint what the block shows changed
 * @property {() => Promise<unknown>} after what follows every answer, good or bad (a fresh overview)
 */

/**
 * The answers to pairing requests: one per request at a time. While Accept
 * or Reject of a frame is on its way, another answer for that frame is not
 * sent, however it was asked for (a second click, a second listener).
 *
 * @param {AnswerDeps} deps
 */
export function createPairingAnswers(deps) {
  /** What the block says of each request, by the frame's name: its answer is on its way, or why it failed. @type {Map<string, {busy?: string, error?: string, token?: object}>} */
  const marks = new Map();
  return {
    marks,
    /**
     * @param {"accept"|"reject"} what @param {string} name @param {string} code
     * @returns {Promise<boolean>} false when an answer for this frame was already on its way and nothing was sent
     */
    async answer(what, name, code) {
      if (marks.get(name)?.busy) return false;
      // This answer's own mark: what it does when it settles applies only
      // while the mark is still its own (a refresh cannot hand it to another).
      const token = {};
      marks.set(name, { busy: what, token });
      deps.paint();
      try {
        const answer = await deps.send(what, name, code);
        if (marks.get(name)?.token === token) marks.delete(name);
        deps.said(what, name, answer);
      } catch (error) {
        if (marks.get(name)?.token === token) marks.set(name, { error: deps.failedText(what, error) });
      }
      await deps.after();
      return true;
    },
    /**
     * Forget what was said of requests that are gone, but never an answer
     * still on its way: a request that disappears from the overview while its
     * POST runs (and asks again) must not get a second answer meanwhile.
     * @param {string[]} names the frames that still ask
     */
    keep(names) {
      for (const [name, mark] of [...marks]) if (!names.includes(name) && !mark.busy) marks.delete(name);
    },
  };
}
