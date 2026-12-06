/**
 * The save queue of one frame's settings form (PIXD-114): settings save on
 * change, there is no Save button.
 *
 *  - a choice (button, select, switch) goes at once; what is slid settles
 *    for SETTLE_MS first, and a newer edit starts that wait anew
 *  - what is typed is a draft (PIXD-146): no save sends it, not even one
 *    another row started, until it is committed (the field left, Enter, or
 *    the page changing: commitDrafts)
 *  - only the keys whose value differs from what pixdcon has are sent
 *  - one PATCH at a time; what is edited while one runs goes when it is
 *    through, whoever started it (an edit, Retry, "Send again")
 *  - a value the browser refuses is not sent and says why at its row; a
 *    change pixdcon refused or that did not arrive says so at its row with
 *    Retry, and is not sent again by itself: an edit of that row or Retry
 *    sends it
 *
 * Pure of the DOM and of pixdcon: the page (frames.js) gives it how to read
 * the form, how to check a row, how to send, and what to repaint; the tests
 * (test/frames/saver.test.js) give it stand-ins and a clock of their own.
 *
 * Owner: UI worker.
 */

/** Typing and sliding settle for this long before a change is sent. */
export const SETTLE_MS = 600;
/** How long a row says "Saved". */
export const SAVED_MS = 4000;

/** @typedef {{state: "saved"|"failed", text: string, until: number, retry: boolean}} Mark how the last change of one setting went */

/**
 * @typedef {object} SaverDeps
 * @property {() => Record<string, unknown>} read the form's values by row key, in the shape PATCH takes
 * @property {(key: string) => string} problem why a row's value cannot be sent as it stands, "" when it can
 * @property {(body: {displayName?: unknown, room?: unknown, settings?: Record<string, unknown>}) => Promise<unknown>} patch send it to pixdcon; rejects when it did not go through
 * @property {() => Promise<unknown>} after what follows every save, good or bad (the page asks for a fresh overview)
 * @property {() => void} paint what the form shows changed: marks, busy, what waits
 * @property {() => boolean} alive false once the frame's card is gone: nothing is sent for it any more
 * @property {string} nameKey the row key of the frame's name, which PATCH takes as `displayName`
 * @property {string} [roomKey] the row key of the frame's room, which PATCH takes as `room` (Display Admin, PIXD-138)
 * @property {(key: string) => string} savedText what a row says when its change went through
 * @property {(error: unknown) => string} failedText what a row says when it did not
 * @property {(body: {displayName?: unknown, room?: unknown, settings?: Record<string, unknown>}) => void} [saved] a PATCH went through
 * @property {() => number} [now]
 * @property {(fn: () => void, ms: number) => unknown} [setTimer]
 * @property {(timer: any) => void} [clearTimer]
 */

/**
 * @param {Record<string, unknown>} values @param {Record<string, unknown>} baseline
 * @returns {string[]} the keys whose value differs
 */
export function changedKeys(values, baseline) {
  return Object.keys(values).filter((key) => JSON.stringify(values[key]) !== JSON.stringify(baseline[key]));
}

/** @param {SaverDeps} deps */
export function createSaver(deps) {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((/** @type {() => void} */ fn, /** @type {number} */ ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? clearTimeout;

  /** The form's values as pixdcon has them: when the form was built, and what was saved since. @type {Record<string, unknown>} */
  let baseline = {};
  /** What rows say about their last change. @type {Map<string, Mark>} */
  const marks = new Map();
  let busy = false;
  /** The settle time of the newest edit: what setTimer gave, null when none waits. @type {any} */
  let timer = null;
  let savedAt = 0;
  /** A failure that belongs to no row ("Send again"). @type {string|null} */
  let note = null;
  /** Rows being typed in: their value is a draft, sent by no save until it is committed (PIXD-146). @type {Set<string>} */
  const drafts = new Set();
  /**
   * Rows whose last save failed: pixdcon may or may not hold what was sent
   * (PIXD-169). Untouched, the next form built from pixdcon's answer settles
   * them (rebase), as before.
   * @type {Set<string>}
   */
  const uncertain = new Set();
  /**
   * Uncertain rows the person tried again (Retry, an edit, a commit): their
   * value goes once even when it equals the baseline, and until it is
   * through they count as pending, so the form is not rebuilt under them
   * (PIXD-169).
   * @type {Set<string>}
   */
  const forced = new Set();
  /** When each forced row was tried again, by `tries` (gate r1: a save ends only the tries made before it started). @type {Map<string, number>} */
  const triedAt = new Map();
  let tries = 0;
  /** A row is tried again: an uncertain one must go, whatever its value. @param {string} key */
  function again(key) {
    if (!uncertain.has(key)) return;
    forced.add(key);
    triedAt.set(key, ++tries);
  }
  /** The try of a forced row is over (it went through, or failed, or the browser refused its value). @param {string} key */
  function settle(key) {
    forced.delete(key);
    triedAt.delete(key);
  }
  /** What waits to go: changed rows, and uncertain rows tried again. @param {Record<string, unknown>} values */
  function waiting(values) {
    return [...new Set([...changedKeys(values, baseline), ...[...forced].filter((key) => Object.hasOwn(values, key))])];
  }

  /** @param {Record<string, unknown>} sent @returns {{displayName?: unknown, room?: unknown, settings?: Record<string, unknown>}} what PATCH takes */
  function bodyOf(sent) {
    /** @type {{displayName?: unknown, room?: unknown, settings?: Record<string, unknown>}} */
    const body = {};
    if (Object.hasOwn(sent, deps.nameKey)) body.displayName = sent[deps.nameKey];
    if (deps.roomKey && Object.hasOwn(sent, deps.roomKey)) body.room = sent[deps.roomKey];
    const settings = Object.fromEntries(Object.entries(sent).filter(([key]) => key !== deps.nameKey && key !== deps.roomKey));
    if (Object.keys(settings).length) body.settings = settings;
    return body;
  }

  /**
   * Send what the form has that pixdcon has not, the keys that can go: not
   * while a save runs (it calls this again when it is through), not a value
   * the browser refuses, and not one that failed until it is edited or
   * retried. A card that is gone sends nothing.
   */
  async function flush() {
    if (busy || !deps.alive()) return;
    const values = deps.read();
    /** @type {Record<string, unknown>} */
    const sent = {};
    for (const key of waiting(values)) {
      if (marks.get(key)?.state === "failed" || drafts.has(key)) continue;
      const problem = deps.problem(key);
      if (problem) {
        marks.set(key, { state: "failed", text: problem, until: Infinity, retry: false });
        // The try ends here: a value the browser refuses never blocks the form's rebuild (gate r1).
        settle(key);
      }
      else sent[key] = values[key];
    }
    if (Object.keys(sent).length === 0) {
      deps.paint();
      return;
    }
    await save(bodyOf(sent), sent);
  }

  /**
   * One PATCH. Every save ends by sending what was edited while it ran: an
   * edit whose settle time ran out meanwhile found the queue busy and waits
   * for exactly this, whoever started the save.
   *
   * @param {{displayName?: unknown, room?: unknown, settings?: Record<string, unknown>}} body
   * @param {Record<string, unknown>} sent the form's values that go with it, by row key
   */
  async function save(body, sent) {
    const keys = Object.keys(sent);
    const started = tries;
    busy = true;
    note = null;
    for (const key of keys) marks.delete(key);
    deps.paint();
    try {
      await deps.patch(body);
      Object.assign(baseline, sent);
      for (const key of keys) {
        uncertain.delete(key);
        settle(key);
      }
      savedAt = now();
      for (const key of keys) marks.set(key, { state: "saved", text: deps.savedText(key), until: savedAt + SAVED_MS, retry: false });
      deps.saved?.(body);
    } catch (error) {
      const text = deps.failedText(error);
      // A row edited on while this save ran, to a value the drain below
      // sends, is not marked by this failure (PIXD-159). Every other row
      // says it: one that still holds the sent value, one still being typed
      // in (until its draft is committed, PIXD-146), and one moved back to
      // what pixdcon had, which sends nothing although the failed save may
      // have arrived (gate r1).
      const current = deps.alive() ? deps.read() : sent;
      /** @param {string} key @param {Record<string, unknown>} values */
      const same = (key, values) => JSON.stringify(current[key]) === JSON.stringify(values[key]);
      for (const key of keys) {
        uncertain.add(key); // pixdcon may hold it or not (PIXD-169)
        // Tried again by the person while this save ran: that newer try
        // stands and goes with the drain. Otherwise this try is over: only
        // the person tries again, never a loop (gate r1).
        const newer = (triedAt.get(key) ?? 0) > started;
        if (!newer) settle(key);
        if (!newer && (drafts.has(key) || same(key, sent) || same(key, baseline)))
          marks.set(key, { state: "failed", text, until: Infinity, retry: true });
      }
      if (keys.length === 0) note = text;
    }
    busy = false;
    deps.paint();
    await deps.after();
    // An edit that still settles goes when its timer fires; one whose timer fired during this save goes now.
    if (timer === null) await flush();
  }

  function stopTimer() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  return {
    /**
     * The form was built anew from what pixdcon answered: its values are the
     * baseline, and what rows said of failures of the old form is gone.
     *
     * @param {Record<string, unknown>} values
     */
    rebase(values) {
      baseline = values;
      // pixdcon's answer settles what nobody tried again (PIXD-169).
      for (const key of [...uncertain]) if (!forced.has(key)) uncertain.delete(key);
      // (forced rows are pending: the page does not rebuild under them)
      for (const [key, mark] of marks) if (mark.state === "failed") marks.delete(key);
    },
    /**
     * A row was edited: a new try, so what it said about the last one is
     * gone. A choice goes at once; what is typed or slid waits until it rests.
     *
     * @param {string} key the row's key, "" when the edit was in no row @param {boolean} typed
     */
    edited(key, typed) {
      drafts.delete(key);
      marks.delete(key);
      again(key);
      note = null;
      stopTimer();
      timer = setTimer(() => {
        timer = null;
        void flush();
      }, typed ? SETTLE_MS : 0);
      deps.paint();
    },
    /**
     * A row is being typed in: its value is a draft. Nothing is scheduled,
     * and no save sends it until edited() or commitDrafts() commits it.
     * @param {string} key
     */
    draft(key) {
      if (!key) return;
      drafts.add(key);
      marks.delete(key);
      note = null;
      deps.paint();
    },
    /**
     * The field was left (or its change came): its draft, if it has one, is committed and goes now. A row without a
     * draft is left as it is: focus passing through says nothing new (a failed row waits for Retry or an edit).
     * @param {string} key
     */
    commit(key) {
      if (!drafts.has(key)) return;
      this.edited(key, false);
    },
    /** The page changes (or Enter): every draft is committed and sent now. */
    commitDrafts() {
      if (drafts.size === 0) return Promise.resolve();
      // A newer value is a new try: what its row said about an older one that failed is gone, as edited() does.
      for (const key of drafts) {
        marks.delete(key);
        again(key);
      }
      drafts.clear();
      stopTimer();
      return flush();
    },
    /** What was typed or slid goes now, not after its settle time (Enter in the form): drafts too. */
    flushNow() {
      for (const key of drafts) {
        marks.delete(key);
        again(key);
      }
      drafts.clear();
      stopTimer();
      return flush();
    },
    /** Retry of a row whose change did not go through. @param {string} key */
    retry(key) {
      marks.delete(key);
      again(key);
      return flush();
    },
    /**
     * Send a body that is not the form's ("Send again" of a set the frame
     * never got). Not while a save runs.
     *
     * @param {{displayName?: unknown, room?: unknown, settings?: Record<string, unknown>}} body
     */
    resend(body) {
      return busy ? Promise.resolve() : save(body, {});
    },
    /** Drop what had its time. @param {number} at @returns {boolean} true when something was dropped */
    expire(at) {
      let dropped = false;
      for (const [key, mark] of marks)
        if (at >= mark.until) {
          marks.delete(key);
          dropped = true;
        }
      if (savedAt > 0 && at - savedAt >= 2 * SAVED_MS) {
        savedAt = 0;
        dropped = true;
      }
      return dropped;
    },
    /** @returns {string[]} keys whose value pixdcon does not have yet, and failed rows tried again until they are through (PIXD-169) */
    pending: () => waiting(deps.read()),
    /** @returns {string[]} keys whose last change did not go through */
    failed: () => [...marks].filter(([, mark]) => mark.state === "failed").map(([key]) => key),
    marks,
    /** A save is on its way. */
    get busy() {
      return busy;
    },
    /** An edit waits for its settle time. */
    get settling() {
      return timer !== null;
    },
    /** A row is being typed in (its draft is not committed yet). */
    get drafting() {
      return drafts.size > 0;
    },
    /** A save went through within the last 2 × SAVED_MS. */
    get fresh() {
      return savedAt > 0 && now() - savedAt < 2 * SAVED_MS;
    },
    /** A failure that belongs to no row. */
    get note() {
      return note;
    },
  };
}
