/**
 * The screen times of a display as the Display tab edits them (PIXD-223): a
 * small form for one value, the hours or off, that two people may change.
 *
 * What is saved comes from the store alone, whoever saved it and however the
 * page heard of it. What a person changes is a draft beside it. The draft
 * says what stands in the form, and which saved value stood there when it
 * was begun: that one, and no other, it may replace, and pixdcon refuses it
 * when something else is saved by then. When the page shows something else as
 * saved, a button says so and replaces what it names.
 *
 * A draft ends in three ways: pixdcon answered that exactly this is saved;
 * the person takes it back (Revert); the person sets the form back to what is
 * saved before anything was sent. No live update, refusal, lost answer or
 * closed page ends it, and nothing is sent without a press on a button (or
 * Enter).
 *
 * A saved value, and what a draft asks for, is a text: "HH:MM HH:MM", or ""
 * for no screen times.
 *
 * Owner: UI worker.
 */

/** The hours a display starts with when its screen times are turned on. */
const FIRST_HOURS = "07:00 22:00";
/** After a save that pixdcon did not confirm: it is saved, or it is not, and the same once more settles it. */
const AGAIN = " Save again to be sure.";

/**
 * @typedef {object} HoursDraft
 * @property {boolean} switched the switch: on or off
 * @property {string} pair what stands in the two times, also half a time, and also while the switch is off
 * @property {string} over the saved value this change replaces: it stood beside the form
 * @property {string|null} sent what was sent last: it may be saved although no answer said so; null: nothing was sent yet
 */

/** @param {{from: string, to: string}|null|undefined} times @returns {string} */
export const hoursText = (times) => (times ? `${times.from} ${times.to}` : "");

/** @param {string} text @returns {{from: string, to: string}|null} */
const hoursOf = (text) => (text ? { from: text.split(" ")[0], to: text.split(" ")[1] } : null);

/** @param {HoursDraft} draft @returns {string} the value it asks for */
export const askedHours = (draft) => (draft.switched ? draft.pair : "");

/** @param {HoursDraft} draft @returns {string} what is missing before it can be saved, "" when nothing is */
function missing(draft) {
  if (!draft.switched) return "";
  if (!/^\d\d:\d\d \d\d:\d\d$/.test(draft.pair)) return "Enter both times.";
  const [from, to] = draft.pair.split(" ");
  return from === to ? "The two times are the same." : "";
}

/**
 * The person changes the switch or a time.
 *
 * @param {HoursDraft|null} draft
 * @param {string} saved what the page shows as saved
 * @param {{switched?: boolean, pair?: string}} change
 * @returns {HoursDraft|null} null: the form is back to what is saved
 */
export function editHours(draft, saved, change) {
  const next = { ...(draft ?? { switched: saved !== "", pair: saved || FIRST_HOURS, over: saved, sent: null }), ...change };
  return next.sent === null && askedHours(next) === saved ? null : next;
}

/**
 * The person presses a button of the form that saves.
 *
 * @param {HoursDraft} draft
 * @param {string} over the saved value the button names
 * @returns {{draft: HoursDraft, body: {screenTimes: {from: string, to: string}|null, replaces: {from: string, to: string}|null}}}
 */
export const sendHours = (draft, over) => ({
  draft: { ...draft, over, sent: askedHours(draft) },
  body: { screenTimes: hoursOf(askedHours(draft)), replaces: hoursOf(over) },
});

/**
 * What the form shows.
 *
 * @param {HoursDraft|null} draft
 * @param {string} saved what the page shows as saved
 * @param {{busy: boolean, failure: string|null}} last the last save: on its way, or what became of it
 * @returns {{switched: boolean, pair: string, text: string, bad: boolean, save: {label: string, over: string, ready: boolean}|null}} save null: nothing was changed
 */
export function hoursForm(draft, saved, { busy, failure }) {
  if (!draft) return { switched: saved !== "", pair: saved, text: "", bad: false, save: null };
  const asked = askedHours(draft);
  const lacks = missing(draft);
  // Saved since by somebody else, or by a save of this form whose answer was lost.
  const other = saved !== draft.over && saved !== asked;
  const [text, bad] = busy
    ? ["Saving…", false]
    : other
      ? [`${saved ? `Saved by now: ${saved.replace(" ", " to ")}.` : "The screen times are off by now."}${lacks ? ` ${lacks}` : ""}`, true]
      : lacks
        ? [lacks, false]
        : saved === asked
          ? ["This is what is saved.", false]
          : failure
            ? [`${failure}${failure.startsWith("Not confirmed") ? AGAIN : ""}`, true]
            // What became of it is not known here any more: pixdcon was restarted since, for one.
            : draft.sent === asked
              ? [`Not confirmed.${AGAIN}`, true]
              : ["Not saved yet.", false];
  return { switched: draft.switched, pair: draft.pair, text, bad, save: { label: other ? "Save mine instead" : "Save", over: other ? saved : draft.over, ready: !busy && !lacks } };
}
