/**
 * Scene layers: the pure core of the overlay service for the two places a
 * scene overlay can be stored, the granular topic of a device and the
 * device's entry in the blob.
 *
 * It is the ordering rule (core/ordering.js) for these two layers, as a
 * reducer: `reduce(state, input)` answers with the next state, the decision
 * (apply, hold or drop) and the effects the service has to carry out. No
 * I/O, no clock: the overlay service feeds it the gateway's messages and
 * events and performs the effects. The rules M1 to M5, S1 to S5 and B1 to B4
 * in the header of overlay-service.js are what this file does; C1, G1 and
 * O1 to O3 below were added after the third cross-read, E1 and W1 after the
 * fourth, which also made the identity of O1 last as long as the process.
 *
 * WHAT IS HELD PER TOPIC
 *  - what the broker's store holds as far as it was delivered, and on which
 *    connection it was delivered. Nothing is removed because the settle
 *    hint passed or because nothing arrived (M4).
 *  - whether a live message was seen on the current connection: after that a
 *    replay for the topic is dropped (M2).
 *  - own writes whose echo has not come back yet. The broker forwards a
 *    topic's messages to one subscriber in the order it processed them, so
 *    everything that arrives on a topic before the echo of an own write was
 *    processed before that write. It is older than the write and never a new
 *    command, live or not. It is still what the store holds until the write
 *    lands, so the mirror takes it, in the place of a replaced value.
 *  - for the blob: the content as it should be (`base`), what the store is
 *    known to hold (`store`), and the own rewrites that are on their way.
 *    No own rewrite is remembered beyond its echo: it is known again by its
 *    mark (O1), for as long as the process lives.
 *
 * E1  WHAT IS ANNOUNCED. The "changed" effect is not written by any rule of
 *     this file. After every step `reduce` compares what the readers of
 *     this file answer before and after: for every device `layersView`
 *     (both layers with their say, the suppressions, the generation, the
 *     output, which layer decides, and whether an own write for the device
 *     is on its way), and for the blob as a document
 *     `blobView` (its text, whether it can be read, and its standing on the
 *     connection: the blob also patches devices and adds scenes, and that
 *     reader follows the same rule). It names the devices for which the
 *     answer differs, and says whether the blob's does. A change that no
 *     rule thought of announcing is announced all the same: a record that
 *     waits after a connect, one that the new connection delivers again
 *     unchanged, a suppression the broker confirmed. So a consumer that
 *     computes again only what it is told holds exactly what the precedence
 *     over the whole state says (ordering-model.test.js checks that after
 *     every step).
 *
 * W1  WHO WRITES THE BLOB. The blob is one document for all devices, and a
 *     rewrite publishes all of it. Two controllers that rewrite it lose each
 *     other's changes, and each takes the other's rewrite for a command.
 *     So one instance writes it, the one that owns the controller topics of
 *     the base topic (`blobWriter`, fixed for the run): pixdcon v1 while the
 *     transition is on, v2 after it, the edge instance never. An instance
 *     that is not the writer publishes nothing to the blob topic, and
 *     nothing that is delivered there ends one of its blob suppressions:
 *     the writer rewrites from what it last saw, so its rewrite can carry
 *     any older scene of a device, and it cannot be told from a command. A
 *     choice made there holds against the blob until a newer choice
 *     replaces it, rule 18 drops it or the device leaves. The suppression is
 *     saved as "anything stored is stale", so the next run that is the
 *     writer strips whatever the blob then holds for the device.
 *
 * C1  WHO DECIDES. A scene value is in effect only when the connection that
 *     delivered it is the current one, or the last one while the broker is
 *     away. When a newer connection exists, a value of the connection
 *     before is a record that waits: it is still listed (`confirmed`
 *     false), it decides nothing, and it gets its say back the moment this
 *     connection delivers it, as a replay or live, however late. Whether the
 *     store still holds a value cannot be asked: MQTT has no message for
 *     "this topic is empty", so a topic that was cleared while pixdcon was
 *     away simply stays silent, and its record would otherwise override the
 *     user's choice until the next restart (matrix A-182). Nothing is
 *     concluded from that silence, from the settle hint or from time: the
 *     record is not removed, no suppression ends, nothing is published. The
 *     rule is about the command a record gives, and only that. What a
 *     record holds back is kept: a suppression does not depend on the
 *     connection at all, and the other retained topics (an `enabled`
 *     overlay that switches a device off, an address, a path, a setting, a
 *     control) stay in effect across a reconnect (topic-fence.js, M4).
 *
 * G1  GENERATIONS. The choice generation of a device only rises in one run
 *     of the process, also when the device leaves the effective config and
 *     comes back: its writes may still be on their way, and their
 *     acknowledgements and echoes name generations. A plan that does not
 *     carry a higher generation than the device's last choice is refused.
 *
 * OWN WRITES OF THE BLOB
 * O1  Every rewrite carries a mark of its own (WRITE_MARK, a top-level key
 *     of the blob that pixdcon v1 and the structural overlays ignore): the
 *     number of the write and a keyed hash, made with a secret of the
 *     process, over that number and the document. The mark is the identity,
 *     and it is bound to the document: nobody else can make it before the
 *     broker has stored the write, and it does not fit any other document.
 *     Nothing has to be remembered to know it again, so no own rewrite is
 *     ever forgotten while the process lives, however many followed it. Own
 *     rewrites come back in the order they were sent, so only the oldest
 *     one on its way can be echoed: a message with its exact bytes is its
 *     echo. An acknowledgement says the write, and every rewrite sent
 *     before it, is in the store.
 * O2  A blob that carries a mark of this process which fits its document,
 *     and is not the echo that is due (a later rewrite on its way, one that
 *     was echoed already, one of an earlier connection, of any age), is
 *     that rewrite, whoever published it and when. It says what the store
 *     holds and is never a command: no suppression ends, and the blob as it
 *     should be stays. When the store then differs from the blob as it
 *     should be, the blob is published again. The document alone is not the
 *     identity: the same document without the mark, with the mark of
 *     another rewrite or of another process, or a changed document with an
 *     old mark, is an outside message like any other. Removing the mark is
 *     how somebody says: this is my command now.
 * O3  An echo or an acknowledgement confirms exactly the generations its own
 *     write carries. What else a blob shows (a device without a scene has
 *     nothing left to strip) counts only when no rewrite of pixdcon is on
 *     its way: a later one was built from other content and may carry a
 *     scene for the device into the store again.
 *     An empty payload has no identity. A clear of somebody else that the
 *     broker processes just before an own clear is taken for the echo; the
 *     store is empty either way.
 *
 * EXPLICIT WRITES (PIXD-95 item 1). A scene topic written through the API: a
 * granular scene or clear (v1 POST /api/overlay, v2 DELETE of a
 * device-scene overlay), or the blob clear (v2 DELETE of the blob, by its
 * writer only, W1). Such a write is ordered at its admission, the `explicit`
 * input, and only a certain failure (it was not sent) takes anything back.
 * Nothing about its outcome is inferred from payloads: a granular payload has
 * no identity (it is a bare scene key that v1 and Home Assistant read).
 * X1  ADMISSION. It is refused (dropped, the API answers 409) while an own
 *     write of pixdcon on the topic is on its way or due (what a tick would
 *     send, the repeat of a failed one included). Explicit writes may follow
 *     explicit writes, and own clears of a newer choice may follow explicit
 *     writes: a granular topic's outstanding list is own clears only, or
 *     explicit writes and after them own clears of newer choices.
 * X2  GRANULAR: THE NEWEST COMMAND. At its admission it retires the device's
 *     granular suppression ("replaced", evidence "command"). The state store
 *     runs it in the device's lane, as it runs choices, and removes that
 *     suppression from config.json before the write is sent; a crash in
 *     between leaves the choice retired, the general limit of two writes.
 *     In memory the suppression stays as a guard (`guard`, counted as
 *     confirmed: never saved, sends nothing): what arrives before the write
 *     is in the store is older than both, and stays hidden, until the
 *     write's acknowledgement, its echo, its failure or the end of the
 *     connection. A failure takes nothing back: the caller is told.
 * X3  GRANULAR: ITS ECHO. It is outstanding until its echo: the first live
 *     delivery of its payload while it is the oldest outstanding write. What
 *     arrives before that was processed before it (B4); once the broker has
 *     acknowledged it, such a delivery no longer changes the value, which is
 *     the acknowledged write's. The echo is not an outside command. Identical
 *     payloads cannot be told apart, the stated limit: an outside message
 *     with the same scene that the broker processed just before the write
 *     is taken as its echo, and the real echo then counts as an outside
 *     command (as O3 says for an empty blob). It ends a choice made after
 *     the write, or takes the granular layer from one whose config.json
 *     write runs then (PIXD-91): the write's scene shows instead of that
 *     choice.
 * X4  GRANULAR: UNKNOWN OUTCOMES. The explicit writes of a scene whose
 *     echo was not seen, which were not acknowledged and did not certainly
 *     fail, are kept per device (`explicitScenes`, by write number) until
 *     the connection ends: the store may come to hold one without this
 *     process having seen it. A choice made meanwhile records their scenes
 *     in its granular suppression's `alsoStale`, saved with it, so the
 *     replay of such a write, after a reconnect or a restart, is hidden and
 *     cleared, and never ends the choice. More of them than EXPLICIT_SCENES:
 *     a choice made meanwhile takes every stored value as stale
 *     (`explicitFull`). After the connection, a later choice is planned
 *     against what the next one replays.
 *     THE BROKER CONTRACT this rests on: pixdcon reconnects with the same
 *     client id (mqtt-gateway.js), so a conforming broker disconnects the
 *     earlier network connection before it accepts the new one (MQTT 3.1.1
 *     MQTT-3.1.4-2, MQTT 5 3.1.4): nothing of an earlier connection is
 *     processed after a later one has subscribed, and what an earlier
 *     connection stored is in the replay. Across a restart of the process
 *     (a new client id) it rests on the broker reading the dead process's
 *     socket before the new process subscribes, seconds later. A granular
 *     write the broker processed later than that, own clear or explicit
 *     write, would arrive as a live message and be taken as an outside
 *     command (the blob's rewrites are known by their mark, B3, O2).
 * X5  BLOB: COMMITTED AT ADMISSION. The blob as it should be is nothing from
 *     that moment (`base` null), so no rewrite of pixdcon can carry the old
 *     content back, not one built later and not the repair of an older own
 *     rewrite a later connection delivers. While the clear is outstanding no
 *     own blob write is sent. What is delivered before its echo is older: it
 *     never becomes the base; before the acknowledgement it is what the
 *     store holds. The landing (acknowledgement or echo, whichever is first)
 *     ends every blob suppression ("nothing_to_strip") and counts as heard
 *     for every device (PIXD-91), once. Until it lands, a choice is planned
 *     against what the store may still hold (the content before the clear,
 *     or what was delivered since), and saved with it: it protects also
 *     when the clear never arrives. A certain failure puts the content
 *     back, and the last delivery meanwhile is then judged as it would have
 *     been without the clear. One clear of the blob at a time.
 *
 * WHAT MQTT CANNOT ORDER. A live message that arrives while no own write is
 * on its way on its topic may have been published just before a UI choice
 * or just after it. It is taken as a new command. See overlay-service.js.
 *
 * test/contract/ordering.test.js runs the interleavings somebody thought
 * of; test/contract/ordering-model.test.js runs this file against a model
 * of a broker and of an outside client that copies pixdcon's own writes,
 * with random ones. Both must stay green when this file changes.
 *
 * WHAT IS KEPT, AND HOW MUCH. Payloads: the blob as it should be, what the
 * store holds, and the own rewrites on their way, of which there are at
 * most BLOB_IN_FLIGHT at a time (a further rewrite waits for an echo, a
 * failure or the end of the connection; nothing is lost by waiting, a
 * rewrite is built from the state of the moment it is sent). Beside them,
 * per device, the scene names own rewrites of this process have carried
 * (`ownScenes`, at most OWN_SCENES names): a choice records them, so that a
 * new process knows an old rewrite of this one by its values. A device with
 * more names than that is treated as if every stored value were stale.
 *
 * WHEN SOMETHING IS PUBLISHED. Only on evidence (core/ordering.js mayCause):
 *  - the clear of a choice on the connection the choice was made on (the
 *    choice is the newest command at that moment). It is repeated on that
 *    connection until its outcome is known.
 *  - a clear, or a blob rewrite, when a value that a suppression hides was
 *    delivered on the current connection.
 *  - a blob rewrite when a delivered own rewrite shows that the store holds
 *    an older own write than the blob as it should be.
 * To the blob topic only by the instance that is its writer (W1).
 * Never because a connection came up, the settle hint passed or a timer
 * fired without such evidence: a blind clear after a reconnect could delete
 * a command that was stored while pixdcon was away and has not been
 * delivered yet.
 *
 * WHEN A SUPPRESSION ENDS (S3), always with the evidence named:
 *   outside_command    an outside live message on the layer, with no own
 *                      write outstanding (blob: for its writer only, W1)
 *   stored_while_away  a replay with a value the suppression does not hide,
 *                      in a blob that is not a rewrite of pixdcon itself
 *                      (blob: for its writer only)
 *   confirmed          the broker acknowledged or echoed the clear or the
 *                      rewrite of the same generation
 *   nothing_to_strip   blob: a delivered blob has no scene for the device,
 *                      and no rewrite of pixdcon is on its way (for its
 *                      writer only); an explicit clear of the blob landed
 *                      (X5)
 *   replaced           a newer choice; granular: an explicit write of the
 *                      device's topic (X2)
 *   dropped           an authoritative output change from shadow to drive
 *                      after a choice made in shadow; the device left the
 *                      effective config
 *
 * Owner: core/state worker.
 */

import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { apply, drop, hold } from "../core/ordering.js";
import { isSuperseded } from "../state/precedence.js";

/** @typedef {import("../types.js").SceneSuppression} SceneSuppression */
/** @typedef {import("../types.js").SceneLayer} SceneLayer */
/** @typedef {import("../types.js").OutputMode} OutputMode */
/** @typedef {import("../types.js").IsoTime} IsoTime */
/** @typedef {import("../core/ordering.js").Decision} Decision */
/** @typedef {import("../core/ordering.js").EvidenceKind} EvidenceKind */

/**
 * A suppression as it lives in memory.
 *
 * @typedef {SceneSuppression & {confirmed: boolean, owedOn: number, guard?: number}} ActiveSuppression
 * confirmed: the broker acknowledged the clear or rewrite of this generation. It is out of config.json and only waits for the own echo or the end of the connection.
 * owedOn: connection on which the choice's own clear is still owed (the connection the choice was made on); 0 = none
 * guard: granular: an explicit write (this write number) replaced the choice (X2). Out of config.json (confirmed), it hides what arrives before that write is acknowledged, echoed or failed, or the connection ends, and sends nothing
 */

/**
 * @typedef {object} GranularTopic `<base>/overlay/device/<device>/scene`
 * @property {string|null} value what the store holds as far as delivered; null = nothing stored as far as known
 * @property {number} delivered connection on which `value` was last delivered or confirmed; 0 = nothing delivered in this process
 * @property {"replay"|"live"|null} origin
 * @property {number} live connection on which a live message was last delivered; 0 = none
 * @property {GranularWrite[]} outstanding own clears and explicit writes sent on the current connection whose echo has not arrived, oldest first (X1)
 * @property {boolean} wait the last attempt failed: the next one waits for the retry tick
 */

/**
 * @typedef {object} GranularWrite
 * @property {number} write
 * @property {number} generation the choice whose clear it is; 0 for an explicit write
 * @property {boolean} [explicit] written through the API (X2); its payload is `payload`. An own clear's payload is ""
 * @property {string} [payload]
 * @property {boolean} [acked] the broker acknowledged it (and so every write before it)
 * @property {boolean} [owed] an own clear sent because it was owed on this connection (not only because a hidden value was delivered): a failure owes it again
 */

/**
 * @typedef {object} BlobTopic `<base>/overlay/blob`
 * @property {string|null} base the blob as it should be: the last content an outside client stored (replay or outside live message), or an own rewrite once the store holds it; null = none known, or cleared
 * @property {boolean} valid false: `base` is not a JSON object. It is kept raw and decides nothing (M5)
 * @property {Map<string, string>} scenes device → the scene `base` names for it (`scene`, else the first of a legacy `scenes` array)
 * @property {string|null} store what the broker's store holds as far as delivered on the current connection; null = not known on this connection, "" = known to be empty
 * @property {boolean} storeOwn true: `store` is a rewrite of pixdcon itself (known by its acknowledgement or echo)
 * @property {number} delivered connection on which `base` was last delivered; 0 = never
 * @property {"replay"|"live"|null} origin
 * @property {number} live
 * @property {BlobWrite[]} outstanding own rewrites, or explicit clears (X1, X5), sent on the current connection whose echo has not arrived, oldest first, at most BLOB_IN_FLIGHT. landed: the broker acknowledged it
 * @property {boolean} wait
 */

/**
 * @typedef {object} BlobWrite
 * @property {number} write
 * @property {string} payload
 * @property {Array<{device: string, generation: number}>} generations
 * @property {boolean} landed
 * @property {{restore: {text: string|null, origin: "replay"|"live"|null, delivered: number}, seen: {payload: string, retain: boolean}|null}} [explicit] an explicit clear (X5). restore: the blob as it should be before it; seen: the last delivery before its acknowledgement, a replay or live, judged as such if the clear certainly fails
 */

/**
 * @typedef {object} LayersState
 * @property {number} connection current connection number; 0 = never connected
 * @property {boolean} connected
 * @property {string} secret what the write marks of this process are made with (O1); random per run, never leaves the process
 * @property {boolean} blobWriter this instance is the one that may publish to the blob topic (W1); fixed for the run
 * @property {number} writes number of the last own write
 * @property {Map<string, GranularTopic>} granular device → topic
 * @property {BlobTopic} blob
 * @property {Map<string, {granular?: ActiveSuppression, blob?: ActiveSuppression}>} suppressions
 * @property {Map<string, number>} generations device → generation of its last choice. Never taken back in a process, also when the device leaves the config (G1)
 * @property {Map<string, OutputMode>} outputs device → resolved output; a device that is not listed is in shadow
 * @property {Map<string, string[]>} ownScenes device → the scene names own rewrites of this process have carried for it, in the order they first did; at most OWN_SCENES. Never taken back in a process
 * @property {Set<string>} ownScenesFull devices for which own rewrites carried more names than are kept, or a name too long to keep: for them every stored value counts as pixdcon's own doing
 * @property {{granular: Map<string, number>, blob: Map<string, number>}} heard per device and layer: outside deliveries that the suppressions in place did not hide (a live command, an outside clear, a replay they do not supersede, a blob that names no scene for the device). Own writes, and what the broker processed before an own write on its way (B4), do not count. PIXD-91: a choice takes no layer in which such a delivery arrived while its config.json write ran
 * @property {Map<string, number>} driveStarts device → how often its output turned to drive in this run (PIXD-91: a choice planned in shadow is dropped when the device drove before it took effect)
 * @property {Map<string, Array<{write: number, scene: string}>>} explicitScenes device → the explicit writes of a scene on its granular topic that may still reach the store, by write number: not echoed, not acknowledged, not certainly failed, and not delivered with no write on its way; on the current connection only; oldest first, at most EXPLICIT_SCENES (X4). Each write is settled by its own number, so two writes of the same scene never settle each other
 * @property {Map<string, {count: number, log: Array<{seq: number, value: string}>}>} replays per device: the granular replays delivered with no own write on their topic on its way, numbered, the last REPLAY_LOG of them (PIXD-95 item 1, code gate r6). A choice whose config.json write runs judges those after its plan by value, across connections
 * @property {Set<string>} explicitFull devices for which more such scenes were on their way than are kept: for a choice made on this connection every stored value counts as stale. Ends with the connection
 */

/**
 * @typedef {object} ChoicePlan What a UI choice does to the two layers (overlay-service.js SupersedePlan).
 * @property {string} device
 * @property {number} generation
 * @property {IsoTime} at
 * @property {number} connection the connection the plan was made on; -1 when disconnected (PIXD-91: its own clear is owed on that connection only)
 * @property {number} heardGranular LayersState.heard.granular of the device when the plan was made (PIXD-91)
 * @property {number} heardBlob LayersState.heard.blob of the device when the plan was made (PIXD-91)
 * @property {number} replaysGranular LayersState.replays count of the device when the plan was made (code gate r6)
 * @property {number} driveStarts LayersState.driveStarts of the device when the plan was made (PIXD-91)
 * @property {SceneSuppression|null} granular
 * @property {SceneSuppression|null} blob null: a blob delivered on this connection has no scene for the device
 */

/**
 * @typedef {{type: "connect", connection: number}
 *   | {type: "disconnect", connection: number}
 *   | {type: "settled", connection: number, complete: boolean}
 *   | {type: "tick"}
 *   | {type: "granular", device: string, payload: string, retain: boolean, connection: number}
 *   | {type: "blob", payload: string, retain: boolean, connection: number}
 *   | {type: "published", write: number, outcome: "confirmed"|"failed"|"unknown"}
 *   | {type: "choice", plan: ChoicePlan}
 *   | {type: "explicit", device: string|null, payload: string, connection: number}
 *   | {type: "output", device: string, output: OutputMode}
 *   | {type: "removed", device: string}} LayersInput
 * published: outcome of an own publish, or of an explicit write. failed = it was certainly not sent; unknown = no acknowledgement in time on a connection that is still up.
 * explicit: an API write of a scene topic is admitted (X1 to X5): device null = the blob, whose payload is "" (a clear). Its write number is `state.writes` after the step; the caller publishes it on `connection` and feeds its outcome as `published`. Dropped with reason "own_write_on_its_way" (X1), "superseded_source" (not connected on that connection) or "not_writer" (the blob, W1).
 * output: an authoritative change of a device's resolved output (config.json, the environment, v1's device list).
 */

/**
 * @typedef {{type: "publish-clear", device: string, generation: number, write: number, evidence: EvidenceKind}
 *   | {type: "publish-blob", payload: string, generations: Array<{device: string, generation: number}>, write: number, evidence: EvidenceKind}
 *   | {type: "retire", device: string, layer: SceneLayer, generation: number, ended: "outside_command"|"stored_while_away"|"confirmed"|"nothing_to_strip"|"replaced"|"dropped", evidence: EvidenceKind}
 *   | {type: "changed", devices: string[], blob: boolean}
 *   | {type: "warn", message: string}} LayersEffect
 * publish-clear: retained empty payload to the device's granular topic. publish-blob: the whole blob, retained; "" clears it. Only an instance that is the blob's writer ever answers with it (W1).
 * retire: the suppression ended; the state store removes it from config.json.
 * changed: the devices for which a reader of this file answers something else than before the step (`layersView`), and whether the blob as a document does (`blobView`: its text, or its standing; the structural overlays are built from it) (E1). At most one per step, the last effect, names sorted. Derived by `reduce`, never written by a rule.
 */

/** @returns {GranularTopic} */
const newTopic = () => ({
  value: null,
  delivered: 0,
  origin: null,
  live: 0,
  outstanding: [],
  wait: false,
});

/**
 * A process starts with every device in shadow: no device has an output
 * until an `output` input says so (the overlay service feeds one per device
 * once the runtime config has resolved it, and with every later change).
 * So nothing can be published on a guess at start, and a device whose
 * output changed while the process was down is told like any other change:
 * a choice made in shadow, saved, on a device that is driven now is dropped
 * by the `output` input, as S3 f says, and not left behind.
 *
 * @param {{saved?: Array<{device: string, layer: SceneLayer, suppression: SceneSuppression}>, secret?: string, blobWriter?: boolean}} [options]
 * saved: the suppressions config.json holds (S5): taken before the first message. secret: random bytes of this run of the process, as text (the overlay service passes 16 of them); the write marks are made with it. blobWriter: this instance may publish to the blob topic (W1); default true, the overlay service passes what main.js decided for the run.
 * @returns {LayersState}
 */
export function createLayers(options = {}) {
  /** @type {LayersState} */
  const state = {
    connection: 0,
    connected: false,
    secret: options.secret ?? "",
    blobWriter: options.blobWriter ?? true,
    writes: 0,
    granular: new Map(),
    blob: {
      base: null,
      valid: true,
      scenes: new Map(),
      store: null,
      storeOwn: false,
      delivered: 0,
      origin: null,
      live: 0,
      outstanding: [],
      wait: false,
    },
    suppressions: new Map(),
    generations: new Map(),
    outputs: new Map(),
    ownScenes: new Map(),
    ownScenesFull: new Set(),
    heard: { granular: new Map(), blob: new Map() },
    driveStarts: new Map(),
    explicitScenes: new Map(),
    explicitFull: new Set(),
    replays: new Map(),
  };
  for (const { device, layer, suppression } of options.saved ?? []) {
    const entry = state.suppressions.get(device) ?? {};
    entry[layer] = {
      ...suppression,
      alsoStale: [...(suppression.alsoStale ?? [])],
      confirmed: false,
      owedOn: 0,
    };
    state.suppressions.set(device, entry);
    state.generations.set(
      device,
      Math.max(state.generations.get(device) ?? 0, suppression.generation),
    );
  }
  return state;
}

// ---------------------------------------------------------------------------
// The blob as a document
// ---------------------------------------------------------------------------

/**
 * @param {string|null} text
 * @returns {Record<string, any>|null} the blob as an object, or null when it is not a JSON object
 */
function parseBlob(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, any>} entry a device entry of the blob
 * @returns {string|null} the scene it names; a legacy `scenes` array is read as its first element (A-046)
 */
function sceneOfEntry(entry) {
  if (typeof entry.scene === "string" && entry.scene) return entry.scene;
  if (Array.isArray(entry.scenes) && typeof entry.scenes[0] === "string")
    return entry.scenes[0] || null;
  return null;
}

/**
 * @param {Record<string, any>|null} blob
 * @returns {Map<string, string>} device → scene
 */
export function blobScenes(blob) {
  /** @type {Map<string, Record<string, any>>} */
  const merged = new Map();
  for (const entry of Array.isArray(blob?.devices) ? blob.devices : []) {
    if (!entry || typeof entry !== "object" || typeof entry.name !== "string")
      continue;
    merged.set(entry.name, { ...merged.get(entry.name), ...entry });
  }
  /** @type {Map<string, string>} */
  const scenes = new Map();
  for (const [name, entry] of merged) {
    const scene = sceneOfEntry(entry);
    if (scene !== null) scenes.set(name, scene);
  }
  return scenes;
}

/**
 * The key a rewrite of pixdcon carries at the top level of the blob: its
 * write mark (O1). pixdcon v1 and the structural overlays ignore the key.
 */
export const WRITE_MARK = "_pixdcon";

/**
 * @param {Record<string, any>|null} blob
 * @returns {Record<string, any>|null} the blob without the write mark; what is compared when two blobs are asked to be the same document
 */
export function withoutMark(blob) {
  if (blob === null || !Object.hasOwn(blob, WRITE_MARK)) return blob;
  const document = { ...blob };
  delete document[WRITE_MARK];
  return document;
}

/**
 * A JSON value as text that does not depend on the order of its keys, so
 * that a document reads the same however somebody wrote it down again.
 *
 * @param {unknown} value
 * @returns {string}
 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The mark of an own rewrite (O1): the number of the write, and 16 hex
 * characters of a keyed hash over that number and the document. Nobody
 * outside the process can make it before the broker has stored the write,
 * and it fits no other document. The process can check it at any later
 * time without having kept anything about the write.
 *
 * @param {LayersState} state
 * @param {number} write number of the own write
 * @param {Record<string, any>} document the blob without a mark
 * @returns {string} "<write, base 36>.<16 hex>"
 */
const markOf = (state, write, document) =>
  `${write.toString(36)}.${createHmac("sha256", state.secret)
    .update(`${write}\n${canonical(document)}`)
    .digest("hex")
    .slice(0, 16)}`;

/**
 * Is this payload a blob rewrite of this very process: does it carry a mark
 * that this process made for exactly this document (O1, O2)? Any own
 * rewrite is known this way, the first as well as the last, on any
 * connection. An empty payload has no identity: anybody's clear looks the
 * same.
 *
 * @param {LayersState} state
 * @param {string} payload
 * @returns {number} the number of the own write, or 0
 */
export function ownWriteOf(state, payload) {
  const blob = parseBlob(payload);
  const mark = blob?.[WRITE_MARK];
  if (blob === null || typeof mark !== "string") return 0;
  const match = /^([0-9a-z]{1,11})\.[0-9a-f]{16}$/.exec(mark);
  if (!match) return 0;
  const write = parseInt(match[1], 36);
  if (!(write >= 1 && write <= state.writes)) return 0;
  const document = /** @type {Record<string, any>} */ (withoutMark(blob));
  return markOf(state, write, document) === mark ? write : 0;
}

/**
 * The blob without `scene` and the legacy `scenes` array of the given
 * devices (B1). Every other key, every other device and the order stay.
 *
 * @param {Record<string, any>} blob
 * @param {Set<string>} devices
 * @returns {Record<string, any>} a copy
 */
export function stripBlobScenes(blob, devices) {
  const copy = structuredClone(blob);
  for (const entry of Array.isArray(copy.devices) ? copy.devices : []) {
    if (!entry || typeof entry !== "object" || !devices.has(entry.name))
      continue;
    delete entry.scene;
    delete entry.scenes;
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Reading the state
// ---------------------------------------------------------------------------

/**
 * @param {LayersState} state
 * @param {string} device
 * @param {SceneLayer} layer
 * @returns {ActiveSuppression|undefined}
 */
const suppressionOf = (state, device, layer) =>
  state.suppressions.get(device)?.[layer];

/**
 * What one scene layer holds for a device.
 *
 * @typedef {object} LayerValue
 * @property {string} scene the value the record holds
 * @property {boolean} confirmed the connection that delivered it is the current one, or the last one while the broker is away. false: a newer connection exists and has not delivered the value (again)
 * @property {boolean} inEffect confirmed, and no suppression of the layer exists. Only then the value decides what the display shows
 * @property {"replay"|"live"|null} origin
 * @property {number} connection connection on which the value was delivered
 */

/**
 * What the two layers hold for a device, for the scene precedence
 * (state/precedence.js resolveScene). A value is in effect when it was
 * delivered on the current connection (C1) and no suppression of its layer
 * exists (S2). The record itself stays either way: the Overlays page lists
 * it, with the reason.
 *
 * @param {LayersState} state
 * @param {string} device
 * @returns {{granular: LayerValue|null, blob: LayerValue|null}}
 */
export function sceneInputs(state, device) {
  const topic = state.granular.get(device);
  const blobScene = state.blob.valid
    ? state.blob.scenes.get(device)
    : undefined;
  /** @param {string} scene @param {SceneLayer} layer @param {"replay"|"live"|null} origin @param {number} delivered */
  const value = (scene, layer, origin, delivered) => {
    const confirmed = delivered === state.connection;
    return {
      scene,
      confirmed,
      inEffect: confirmed && !suppressionOf(state, device, layer),
      origin,
      connection: delivered,
    };
  };
  return {
    granular:
      topic && topic.value !== null
        ? value(topic.value, "granular", topic.origin, topic.delivered)
        : null,
    blob:
      blobScene !== undefined
        ? value(blobScene, "blob", state.blob.origin, state.blob.delivered)
        : null,
  };
}

/**
 * Everything the readers of this file answer about one device: the inputs
 * of the scene precedence as they are resolved (both layers with their
 * say), what a choice has put in their way, and what follows from the two
 * layers alone. `reduce` compares it before and after every step (E1).
 *
 * @typedef {object} LayersView
 * @property {LayerValue|null} granular
 * @property {LayerValue|null} blob
 * @property {{granular: (SceneSuppression & {confirmed: boolean})|null, blob: (SceneSuppression & {confirmed: boolean})|null}} suppressions as OverlayService.suppressions(device) answers them
 * @property {number} generation generation of the device's last choice in this run; 0 = none
 * @property {OutputMode|null} output null: the device is not in the effective config
 * @property {{layer: SceneLayer, scene: string}|null} decides the layer whose value is in effect, the granular one first, before the scene is checked against the registry; null: no overlay decides, the user's choice does
 * @property {{granular: boolean, blob: boolean}} writing an own write for the device is on its way: a clear of its granular topic, a blob rewrite that strips its scene (`OverlayRecord.clear.pending`). It ends with the echo, with a failure and with the connection
 */

/**
 * @param {LayersState} state
 * @param {string} device
 * @returns {LayersView}
 */
export function layersView(state, device) {
  const { granular, blob } = sceneInputs(state, device);
  /** @param {ActiveSuppression|undefined} active */
  const told = (active) =>
    active
      ? {
          generation: active.generation,
          at: active.at,
          value: active.value,
          alsoStale: [...active.alsoStale],
          output: active.output,
          confirmed: active.confirmed,
        }
      : null;
  const entry = state.suppressions.get(device);
  return {
    granular,
    blob,
    suppressions: { granular: told(entry?.granular), blob: told(entry?.blob) },
    generation: state.generations.get(device) ?? 0,
    output: state.outputs.get(device) ?? null,
    decides: granular?.inEffect
      ? { layer: "granular", scene: granular.scene }
      : blob?.inEffect
        ? { layer: "blob", scene: blob.scene }
        : null,
    writing: {
      granular: (state.granular.get(device)?.outstanding.length ?? 0) > 0,
      blob: state.blob.outstanding.some((write) =>
        write.generations.some((carried) => carried.device === device),
      ),
    },
  };
}

/**
 * What a reader is told about the blob as a document, beside the scenes it
 * names: the structural overlays are built from its text (blob devices and
 * scenes, overlay-service.js structural()), and count while it is confirmed.
 *
 * @typedef {object} BlobView
 * @property {string} text the blob as it should be (`base`)
 * @property {boolean} valid false: it is not a JSON object; it is listed and says nothing (M5)
 * @property {boolean} confirmed the connection that delivered it is the current one, or the last one while the broker is away
 * @property {"replay"|"live"|null} origin
 * @property {number} connection connection on which it was delivered
 */

/**
 * @param {LayersState} state
 * @returns {BlobView|null} null: no blob is held
 */
export function blobView(state) {
  const { blob } = state;
  if (blob.base === null) return null;
  return {
    text: blob.base,
    valid: blob.valid,
    confirmed: blob.delivered === state.connection,
    origin: blob.origin,
    connection: blob.delivered,
  };
}

/**
 * Every device the state says anything about.
 *
 * @param {LayersState} state
 * @returns {Iterable<string>}
 */
function* devicesOf(state) {
  yield* state.granular.keys();
  yield* state.blob.scenes.keys();
  yield* state.suppressions.keys();
  yield* state.generations.keys();
  yield* state.outputs.keys();
}

/**
 * E1: the devices for which a reader answers something else after a step
 * than before it. This is the only source of the "changed" effect.
 *
 * @param {LayersState} before
 * @param {LayersState} after
 * @returns {string[]} sorted
 */
export function changedDevices(before, after) {
  const devices = new Set([...devicesOf(before), ...devicesOf(after)]);
  return [...devices]
    .filter(
      (device) =>
        !isDeepStrictEqual(
          layersView(before, device),
          layersView(after, device),
        ),
    )
    .sort();
}

/**
 * The suppressions config.json has to hold: those whose clear or rewrite the
 * broker has not confirmed.
 *
 * @param {LayersState} state
 * @returns {Array<{device: string, layer: SceneLayer, suppression: SceneSuppression}>}
 */
export function savedSuppressions(state) {
  /** @type {Array<{device: string, layer: SceneLayer, suppression: SceneSuppression}>} */
  const saved = [];
  for (const [device, entry] of state.suppressions) {
    for (const layer of /** @type {const} */ (["granular", "blob"])) {
      const active = entry[layer];
      if (!active || active.confirmed) continue;
      // What config.json holds: the suppression without what only lives in
      // memory.
      saved.push({
        device,
        layer,
        suppression: {
          generation: active.generation,
          at: active.at,
          value: active.value,
          alsoStale: [...active.alsoStale],
          output: active.output,
        },
      });
    }
  }
  return saved;
}

/**
 * First half of a UI choice (S1): which suppressions it creates. Reads the
 * state and changes nothing, so the state store can save the plan together
 * with the choice before anything is published.
 *
 * @param {LayersState} state
 * @param {string} device
 * @param {{at: IsoTime, output: OutputMode}} choice output: the resolved output of the device now
 * @returns {ChoicePlan}
 */
export function planChoice(state, device, choice) {
  const generation = (state.generations.get(device) ?? 0) + 1;
  const current = state.connected ? state.connection : -1;
  const topic = state.granular.get(device);
  const blob = state.blob;
  // X5: while an explicit clear of the blob has not landed, the store may
  // still hold what was there before it (or what was delivered since). A
  // choice made now holds against that content, saved with it, so it
  // protects also when the clear never arrives; the landing ends it.
  const clearing = blob.outstanding.find(
    (write) => write.explicit && !write.landed,
  )?.explicit;
  const against = clearing
    ? clearing.seen !== null
      ? { text: clearing.seen.payload, delivered: current }
      : clearing.restore
    : { text: blob.base, delivered: blob.delivered };
  const againstParsed = parseBlob(against.text);
  const blobKnown =
    against.delivered === current &&
    (against.text === null || againstParsed !== null);
  /** @type {string|null} */
  const blobValue = blobKnown
    ? (blobScenes(againstParsed).get(device) ?? null)
    : null;
  // Values a rewrite of pixdcon itself can put back into the store for this
  // device, or has put back already: every scene an own rewrite of this
  // process has carried for it, on its way now, echoed long ago, or of an
  // earlier connection. Anybody can publish such a rewrite again at any
  // time, and the broker may get to one late. If one of these values is
  // delivered later it is that own, older write, never a new command; the
  // choice records them, so a new process knows them too.
  const everything = state.ownScenesFull.has(device);
  const alsoStale = everything
    ? []
    : (state.ownScenes.get(device) ?? []).filter(
        (scene) => scene !== blobValue,
      );
  // X4: more explicit writes that may still land than are kept: anything
  // stored is stale for this choice.
  const granularValue =
    topic && topic.delivered === current && !state.explicitFull.has(device)
      ? topic.value
      : null;
  // X4: explicit writes made before this choice that may still reach the
  // store are older than it; delivered later, they are stale.
  const lateExplicit = [
    ...new Set(
      (state.explicitScenes.get(device) ?? []).map(({ scene }) => scene),
    ),
  ].filter((scene) => scene !== granularValue);
  return {
    device,
    generation,
    at: choice.at,
    connection: current,
    heardGranular: state.heard.granular.get(device) ?? 0,
    heardBlob: state.heard.blob.get(device) ?? 0,
    replaysGranular: state.replays.get(device)?.count ?? 0,
    driveStarts: state.driveStarts.get(device) ?? 0,
    granular: {
      generation,
      at: choice.at,
      value: granularValue,
      alsoStale: granularValue === null ? [] : lateExplicit,
      output: choice.output,
    },
    blob: blobSuppression(),
  };

  /** @returns {SceneSuppression|null} */
  function blobSuppression() {
    const base = { generation, at: choice.at, output: choice.output };
    // W1: an instance that is not the blob's writer cannot remove anything
    // from it, and what the writer publishes next may carry any older scene
    // of the device. The choice holds against the blob as a whole, also
    // when the blob names no scene for the device right now. It is saved
    // that way (`value` null: anything stored is stale), so the run that is
    // the writer removes whatever the blob then holds for the device, the
    // older scene a rewrite of the other writer has put back included.
    if (!state.blobWriter) return { ...base, value: null, alsoStale: [] };
    // No blob known on this connection, or more own values than are kept:
    // whatever is stored is stale.
    if (!blobKnown || everything)
      return { ...base, value: null, alsoStale: [] };
    if (blobValue !== null) return { ...base, value: blobValue, alsoStale };
    // The blob is known and names no scene for the device: nothing to
    // replace, unless an own rewrite still carries one.
    if (alsoStale.length === 0) return null;
    return { ...base, value: alsoStale[0], alsoStale: alsoStale.slice(1) };
  }
}

// ---------------------------------------------------------------------------
// The reducer
// ---------------------------------------------------------------------------

/**
 * @param {LayersState} state
 * @param {LayersInput} input
 * @returns {{state: LayersState, decision: Decision, effects: LayersEffect[]}}
 */
export function reduce(state, input) {
  const next = structuredClone(state);
  /** @type {LayersEffect[]} */
  const effects = [];
  const decision = step(next, input, effects);
  // E1: what changed is read off the two states, never listed by a rule.
  const devices = changedDevices(state, next);
  const blob = !isDeepStrictEqual(blobView(state), blobView(next));
  if (devices.length > 0 || blob)
    effects.push({ type: "changed", devices, blob });
  return { state: next, decision, effects };
}

/**
 * @param {LayersState} state mutated
 * @param {LayersInput} input
 * @param {LayersEffect[]} effects
 * @returns {Decision}
 */
function step(state, input, effects) {
  switch (input.type) {
    case "connect":
      if (input.connection <= state.connection)
        return drop("superseded_source");
      newConnection(state, input.connection);
      // Nothing is published, nothing is forgotten and no suppression ends
      // because a connection came up. What changes is who may decide: a
      // scene value counts on the connection that delivered it (C1), so
      // every record waits for what this connection delivers.
      return apply();

    case "disconnect":
      if (input.connection !== state.connection || !state.connected)
        return drop("superseded_source");
      endConnection(state);
      return apply();

    case "settled":
      // A pacing hint. It is taken note of and changes nothing here: no
      // record goes, no suppression ends, nothing is published.
      return input.connection === state.connection
        ? apply("hint")
        : drop("superseded_source");

    case "tick":
      for (const topic of state.granular.values()) topic.wait = false;
      state.blob.wait = false;
      publishOwed(state, effects, "timer");
      return apply();

    case "granular":
    case "blob": {
      const stale = adoptConnection(state, input.connection);
      if (stale) return stale;
      const decision =
        input.type === "granular"
          ? granularMessage(state, input, effects)
          : blobMessage(state, input, effects);
      // Also after a drop: an older own echo is dropped as a value and is
      // still evidence of what the store holds now.
      publishOwed(state, effects, "message");
      return decision;
    }

    case "published": {
      const decision = published(state, input, effects);
      if (decision.action === "apply") publishOwed(state, effects, "ack");
      return decision;
    }

    case "choice":
      // G1: a plan that does not carry a higher generation than the device's
      // last choice was made before that choice took effect. The state
      // store plans, saves and applies the choices of one device one at a
      // time, so this is a contract error; it is refused, not guessed at.
      if (
        input.plan.generation <= (state.generations.get(input.plan.device) ?? 0)
      )
        return drop("not_newer");
      choice(state, input.plan, effects);
      publishOwed(state, effects, "command");
      return apply();

    case "explicit": {
      const decision = explicit(state, input, effects);
      if (decision.action === "apply") publishOwed(state, effects, "command");
      return decision;
    }

    case "output": {
      if (state.outputs.get(input.device) === input.output)
        return drop("unchanged");
      state.outputs.set(input.device, input.output);
      if (input.output === "drive") {
        state.driveStarts.set(
          input.device,
          (state.driveStarts.get(input.device) ?? 0) + 1,
        );
        // S3 f: a choice made in shadow never deletes anything on the broker,
        // not even later. Its suppressions go, the stored overlay shows.
        for (const layer of /** @type {const} */ (["granular", "blob"])) {
          const suppression = suppressionOf(state, input.device, layer);
          if (suppression?.output === "shadow")
            retire(state, effects, input.device, layer, "dropped", "config");
        }
      }
      publishOwed(state, effects, "config");
      return apply();
    }

    case "removed":
      for (const layer of /** @type {const} */ (["granular", "blob"]))
        if (suppressionOf(state, input.device, layer))
          retire(state, effects, input.device, layer, "dropped", "config");
      state.outputs.delete(input.device);
      // G1: the generation counter of the device stays. Its writes may
      // still be on their way, and their acknowledgements and echoes name
      // generations: a device of the same name that comes back must never
      // be handed one of them again. (The topic records stay as well: they
      // say what the store holds, whoever is configured.)
      // Without the device's suppression the blob as it should be may be
      // what the store holds already. That is settled here, on the change
      // that made it so, and not left for the next tick to find.
      adoptStore(state, effects);
      return apply();
  }
}

/**
 * A message names its connection. A lower number than the current one is a
 * connection that is gone: dropped. A higher one means the connect event
 * has not been seen yet: the connection is adopted first.
 *
 * @param {LayersState} state
 * @param {number} connection
 * @returns {Decision|null} a drop, or null to go on
 */
function adoptConnection(state, connection) {
  if (connection < state.connection) return drop("superseded_source");
  if (connection > state.connection) newConnection(state, connection);
  else if (!state.connected) return drop("superseded_source");
  return null;
}

/**
 * A newer connection exists. C1: a scene value decides on the connection
 * that delivered it. From now on the values of the connection before are
 * records that wait: listed, not in effect, until this connection delivers
 * their topic. Whether the store still holds them cannot be asked (MQTT has
 * no message for "this topic is empty"), so they get their say back by
 * being delivered and by nothing else: no hint, no time. Suppressions are
 * not touched; they do not depend on the connection. Nothing is announced
 * here: that these records wait now is a difference between the state
 * before and after, and `reduce` finds it (E1).
 *
 * @param {LayersState} state
 * @param {number} connection
 */
function newConnection(state, connection) {
  if (state.connected) endConnection(state);
  state.connection = connection;
  state.connected = true;
}

/**
 * The connection is gone. Own writes that were not echoed are no longer
 * expected; whether they reached the store is told by the next replay (B3).
 * A suppression the broker had confirmed is done: the store was clean after
 * that write, so whatever a later connection replays was stored afterwards.
 *
 * @param {LayersState} state
 */
function endConnection(state) {
  state.connected = false;
  // X4: what this connection sent is processed before a later one
  // subscribes (the broker contract): an explicit write of it is in the
  // replay, or never lands. Choices made meanwhile saved what they needed.
  state.explicitScenes.clear();
  state.explicitFull.clear();
  for (const topic of state.granular.values()) {
    topic.outstanding = [];
    topic.wait = false;
  }
  // B3: nothing is sent again, and nothing has to be kept: when a later
  // connection delivers one of these rewrites, as a replay or, should the
  // broker get to it that late, as a live message, it is known by its mark
  // (O1), like every other rewrite of this process.
  state.blob.outstanding = [];
  state.blob.wait = false;
  state.blob.store = null;
  state.blob.storeOwn = false;
  for (const [device, entry] of state.suppressions) {
    for (const layer of /** @type {const} */ (["granular", "blob"])) {
      const suppression = entry[layer];
      if (!suppression) continue;
      suppression.owedOn = 0;
      if (!suppression.confirmed) continue;
      if (layer === "granular" && suppression.guard !== undefined) {
        // X2: the explicit write's outcome is settled by what the next
        // connection delivers; the guard ends with this connection.
        delete entry[layer];
      } else if (layer === "granular") {
        // The broker confirmed the clear and its echo never came. Whatever
        // was delivered on the topic since was processed before the clear
        // and went with it: the store was empty after that write.
        const topic = state.granular.get(device);
        if (topic) topic.value = null;
        delete entry[layer];
      } else if (!state.blob.scenes.has(device)) {
        delete entry[layer];
      }
      // Blob: while the mirror still names a scene for the device (a blob
      // that was delivered before the own echo, so the rewrite on top of
      // it is not confirmed), the suppression keeps hiding it until the
      // next connection delivers the blob.
    }
    if (!entry.granular && !entry.blob) state.suppressions.delete(device);
  }
}

/**
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 * @param {string} device
 * @param {SceneLayer} layer
 * @param {Extract<LayersEffect, {type: "retire"}>["ended"]} ended
 * @param {EvidenceKind} evidence
 */
function retire(state, effects, device, layer, ended, evidence) {
  const entry = state.suppressions.get(device);
  const suppression = entry?.[layer];
  if (!entry || !suppression) return;
  delete entry[layer];
  if (!entry.granular && !entry.blob) state.suppressions.delete(device);
  // Once confirmed it is out of config.json already: nothing to report.
  if (!suppression.confirmed)
    effects.push({
      type: "retire",
      device,
      layer,
      generation: suppression.generation,
      ended,
      evidence,
    });
}

/**
 * The broker confirmed the write of this generation (S3 c): out of
 * config.json, kept in memory until the echo or the end of the connection.
 *
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 * @param {string} device
 * @param {SceneLayer} layer
 * @param {number} generation
 */
function confirm(state, effects, device, layer, generation) {
  const suppression = suppressionOf(state, device, layer);
  if (!suppression || suppression.generation !== generation) return;
  if (suppression.confirmed) return;
  suppression.confirmed = true;
  effects.push({
    type: "retire",
    device,
    layer,
    generation,
    ended: "confirmed",
    evidence: "ack",
  });
}

/**
 * @param {LayersState} state
 * @param {Extract<LayersInput, {type: "granular"}>} message
 * @param {LayersEffect[]} effects
 * @returns {Decision}
 */
function granularMessage(state, message, effects) {
  const { device, payload } = message;
  let topic = state.granular.get(device);
  if (!topic) {
    topic = newTopic();
    state.granular.set(device, topic);
  }
  const suppression = suppressionOf(state, device, "granular");

  /** An outside delivery on the device's topic (PIXD-91). */
  const heard = () =>
    state.heard.granular.set(device, (state.heard.granular.get(device) ?? 0) + 1);

  // X3: an explicit write the broker has acknowledged is what the store
  // holds; what arrives before its echo was processed before it.
  const acked = topic.outstanding.some(
    (write) => write.explicit && write.acked,
  );

  if (message.retain) {
    if (topic.live === state.connection) return drop("replay_after_live"); // M2
    if (payload === "") return drop("empty_replay");
    if (acked) return drop("before_own_write");
    // X4: delivered by a connection with no write of this process on its
    // way: an explicit write of that scene has reached the store.
    if (topic.outstanding.length === 0) forgetExplicit(state, device, payload);
    topic.value = payload;
    topic.delivered = state.connection;
    topic.origin = "replay";
    // A replay is not counted as heard (PIXD-91): its age is unknown, so a
    // choice whose config.json write runs judges it by value instead, when
    // it is saved (takeable) and when it takes effect (choice), on whatever
    // connection that is. A replay of a write older than the choice, an
    // explicit one of its connection included (X4), stays hidden.
    if (topic.outstanding.length === 0) {
      const replays = state.replays.get(device) ?? { count: 0, log: [] };
      replays.count += 1;
      replays.log = [
        ...replays.log,
        { seq: replays.count, value: payload },
      ].slice(-REPLAY_LOG);
      state.replays.set(device, replays);
    }
    // Older than an own clear that is on its way, like everything that
    // arrives before its echo: taken as what the store holds, and as
    // nothing else. No suppression is judged by it.
    if (topic.outstanding.length > 0) return apply("before_own_write");
    if (
      suppression &&
      !isSuperseded({ value: payload, origin: "replay" }, suppression)
    )
      retire(
        state,
        effects,
        device,
        "granular",
        "stored_while_away",
        "message",
      ); // S3 b
    return apply(
      suppressionOf(state, device, "granular") ? "superseded" : "current",
    );
  }

  topic.live = state.connection;
  const head = topic.outstanding[0];
  if (head && (head.explicit ? head.payload : "") === payload) {
    // The echo of the oldest write on its way: own writes come back in the
    // order they were sent. An empty payload, or a scene, has no identity:
    // the same payload processed just before it is taken for it (O3, X3).
    topic.outstanding.shift();
    // A later write the broker has acknowledged is in the store on top of
    // this one: the value stays that write's.
    if (!topic.outstanding.some((write) => write.acked)) {
      topic.value = payload === "" ? null : payload;
      topic.delivered = state.connection;
      topic.origin = "live";
    }
    if (head.explicit) {
      // X3: not an outside command. The guard of the choice it replaced
      // ends (X2); a suppression in place after that is a newer choice's:
      // it hides the value, and its clear follows the write.
      settleExplicit(state, device, head.write);
      endGuard(state, device, head.write);
      return apply("own_echo");
    }
    // The echo of an own clear: the store is clean as of that write.
    if (suppression && suppression.generation === head.generation) {
      confirm(state, effects, device, "granular", head.generation);
      retire(state, effects, device, "granular", "confirmed", "ack");
    }
    return apply("own_echo");
  }

  // Processed by the broker before a write that is still on its way: older
  // than that write, and gone from the store once the write lands. Before
  // an explicit write is acknowledged it is what the store holds until
  // then, so the mirror takes it; before an own clear, as a value the
  // choice replaced: no suppression ends. Should the write turn out not to
  // have been sent, the value is still there. After an explicit write's
  // acknowledgement the store holds that write: nothing changes (X3).
  if (head) {
    if (acked) return drop("before_own_write");
    topic.value = payload === "" ? null : payload;
    topic.delivered = state.connection;
    topic.origin = "live";
    return apply("before_own_write");
  }

  // X4: nothing of this process is on its way: that scene is in the store.
  forgetExplicit(state, device, payload);
  if (payload === "") {
    heard();
    topic.value = null;
    topic.delivered = state.connection;
    topic.origin = "live";
    // Somebody else cleared the topic (S3 a).
    if (suppression)
      retire(state, effects, device, "granular", "outside_command", "message");
    return apply("current");
  }

  topic.value = payload;
  topic.delivered = state.connection;
  topic.origin = "live";
  heard();
  if (suppression)
    retire(state, effects, device, "granular", "outside_command", "message"); // S3 a
  return apply();
}

/**
 * The devices whose scene the blob may be rewritten without: an active
 * suppression of the blob layer, made while the device was driven, on a
 * device that is driven now (S4). None for an instance that is not the
 * blob's writer (W1).
 *
 * @param {LayersState} state
 * @returns {Set<string>}
 */
function strippable(state) {
  /** @type {Set<string>} */
  const devices = new Set();
  if (!state.blobWriter) return devices;
  for (const [device, entry] of state.suppressions) {
    if (
      entry.blob &&
      entry.blob.output === "drive" &&
      state.outputs.get(device) === "drive"
    )
      devices.add(device);
  }
  return devices;
}

/**
 * @param {LayersState} state
 * @param {string|null} text the new `base`
 * @param {"replay"|"live"} origin
 */
function setBase(state, text, origin) {
  const blob = state.blob;
  const parsed = parseBlob(text);
  blob.base = text;
  blob.valid = text === null || parsed !== null;
  blob.scenes = blobScenes(parsed);
  blob.delivered = state.connection;
  blob.origin = origin;
}

/** How many own rewrites of the blob may be on their way at a time. */
export const BLOB_IN_FLIGHT = 16;

/** How many scene names of own rewrites are kept per device, and how long one may be. */
export const OWN_SCENES = 64;
const OWN_SCENE_LENGTH = 256;

/**
 * A rewrite is about to be sent: remember, per device, the scenes it
 * carries. They are what this process can put back into the store, at any
 * later time, through this very rewrite (planChoice `alsoStale`).
 *
 * @param {LayersState} state
 * @param {Record<string, any>} document
 */
function rememberOwnScenes(state, document) {
  for (const [device, scene] of blobScenes(document)) {
    if (state.ownScenesFull.has(device)) continue;
    const known = state.ownScenes.get(device) ?? [];
    if (known.includes(scene)) continue;
    if (known.length >= OWN_SCENES || scene.length > OWN_SCENE_LENGTH) {
      // More than is kept: from now on every stored value of the device
      // counts as pixdcon's own doing, which is the conservative side.
      state.ownScenesFull.add(device);
      state.ownScenes.delete(device);
      continue;
    }
    state.ownScenes.set(device, [...known, scene]);
  }
}

/**
 * What a delivered blob that is not a rewrite of pixdcon says about the
 * suppressions of the blob layer (S3 a, b and d). Only for the instance
 * that writes the blob: for every other one nothing that is delivered
 * there ends a suppression (W1).
 *
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 * @param {"replay"|"live"} origin
 * @param {boolean} own the blob is a rewrite of this process: it names nothing new
 */
function judgeBlobSuppressions(state, effects, origin, own) {
  if (!state.blobWriter) return;
  const blob = state.blob;
  for (const [device, entry] of [...state.suppressions]) {
    if (!entry.blob) continue;
    const scene = blob.scenes.get(device);
    if (scene === undefined)
      retire(state, effects, device, "blob", "nothing_to_strip", "message"); // S3 d
    // O2: what pixdcon wrote itself is never a command, whatever it names.
    else if (own) continue;
    else if (origin === "live")
      retire(state, effects, device, "blob", "outside_command", "message"); // S3 a
    else if (!isSuperseded({ value: scene, origin: "replay" }, entry.blob))
      retire(state, effects, device, "blob", "stored_while_away", "message"); // S3 b
  }
}

/**
 * PIXD-91: an outside blob that the blob suppressions in place do not hide,
 * counted per device (LayersState.heard): a live one for every device, a
 * replay for every device whose scene in it is not superseded or that it
 * names no scene for. Called before the suppressions are judged by it.
 *
 * @param {LayersState} state
 * @param {"replay"|"live"} origin
 */
function heardBlob(state, origin) {
  // W1: another controller's blob is never a command here; nothing counts.
  if (!state.blobWriter) return;
  const blob = state.blob;
  const devices = new Set([
    ...state.outputs.keys(),
    ...blob.scenes.keys(),
    ...state.suppressions.keys(),
  ]);
  for (const device of devices) {
    const scene = blob.scenes.get(device);
    const active = suppressionOf(state, device, "blob");
    if (
      origin === "replay" &&
      scene !== undefined &&
      active &&
      isSuperseded({ value: scene, origin: "replay" }, active)
    )
      continue;
    state.heard.blob.set(device, (state.heard.blob.get(device) ?? 0) + 1);
  }
}

/**
 * @param {LayersState} state
 * @param {Extract<LayersInput, {type: "blob"}>} message
 * @param {LayersEffect[]} effects
 * @returns {Decision}
 */
function blobMessage(state, message, effects) {
  const blob = state.blob;
  const { payload } = message;

  if (message.retain) {
    if (blob.live === state.connection) return drop("replay_after_live"); // M2
    // Code gate r7: what an explicit clear that has not landed may still be
    // undone by is kept with its kind, a replay included: should the clear
    // certainly fail, it is judged as it came.
    const head = blob.outstanding[0];
    if (head?.explicit && !head.landed && payload !== "") {
      blob.store = payload;
      blob.storeOwn = ownWriteOf(state, payload) > 0;
      head.explicit.seen = { payload, retain: true };
    }
    if (blob.outstanding.length > 0) return drop("before_own_write");
    if (payload === "") return drop("empty_replay");
    const own = ownWriteOf(state, payload) > 0;
    if (own && !isBlobAsItShouldBe(state, payload)) {
      // The store holds a rewrite of pixdcon itself that is older than the
      // blob as it should be (B4 across a reconnect). It is evidence of what
      // the store holds and never a command: the newer content stays, and
      // the blob is published again.
      blob.store = payload;
      blob.storeOwn = true;
      effects.push({
        type: "warn",
        message:
          "the broker replays an older blob rewrite of pixdcon; the blob is published again as it should be",
      });
      return drop("older_own_write");
    }
    setBase(state, payload, "replay");
    blob.store = payload;
    blob.storeOwn = own;
    // M5: an unusable blob is kept raw. It names no scene and ends no
    // suppression.
    if (!blob.valid) return hold("invalid_blob");
    if (!own) heardBlob(state, "replay");
    judgeBlobSuppressions(state, effects, "replay", own);
    return apply();
  }

  blob.live = state.connection;
  const head = blob.outstanding[0];
  if (head?.explicit) {
    // X5: an explicit clear is the only write on its way (one at a time,
    // never beside an own rewrite). An empty payload is its echo (O3).
    if (payload === "") {
      blob.outstanding.shift();
      explicitBlobLanded(state, effects, head, "message");
      return apply("own_echo");
    }
    // Processed by the broker before the clear: older than it, and never
    // the base. Before the acknowledgement it is what the store holds, and
    // what is judged should the clear turn out not to have been sent.
    if (!head.landed) {
      blob.store = payload;
      blob.storeOwn = ownWriteOf(state, payload) > 0;
      head.explicit.seen = { payload, retain: false };
    }
    return drop("before_own_write");
  }
  if (head && head.payload === payload) {
    // O1: own rewrites come back in the order they were sent, so only the
    // oldest one on its way can be echoed. This is its echo. It says what
    // the store holds now and is never a command (B2).
    blob.outstanding.shift();
    const landed = ownBlobLanded(state, effects, head);
    // A later rewrite that the broker has acknowledged already is in the
    // store on top of this one.
    const later = blob.outstanding.findLast((write) => write.landed);
    if (later) blob.store = later.payload;
    if (landed) {
      // O3: the echo has confirmed the generations its own write carries
      // (ownBlobLanded). What else it shows, a device without a scene has
      // nothing left to strip, counts only when no rewrite of pixdcon is
      // still on its way: a later one was built from another content and
      // may carry a scene for the device into the store again.
      if (blob.outstanding.length === 0)
        for (const [device, entry] of [...state.suppressions]) {
          if (entry.blob && !blob.scenes.has(device))
            retire(state, effects, device, "blob", "confirmed", "ack");
        }
      return apply("own_echo");
    }
    // An older own write came back after something newer was applied. It
    // does not replace that: the store is brought back to what it should be.
    effects.push({
      type: "warn",
      message:
        "an older blob rewrite of pixdcon reached the broker after a newer blob; the blob is published again as it should be",
    });
    return drop("older_own_echo");
  }

  const older = blob.outstanding.length > 0;
  if (ownWriteOf(state, payload) > 0) {
    // O2: a rewrite of this process, known by its mark, and not the echo
    // that is due: a later one that is still on its way, one that was
    // echoed already, however long ago, or one of a connection before.
    // Whoever published it, and when: it is what the store holds at this
    // moment, and it is never a command. No suppression ends, and the blob
    // as it should be stays what it is.
    blob.store = payload;
    blob.storeOwn = true;
    // Own rewrites on their way will overwrite it; their echoes tell.
    if (older) return apply("own_twin");
    if (!isBlobAsItShouldBe(state, payload)) {
      effects.push({
        type: "warn",
        message:
          "an older blob rewrite of pixdcon is in the store again; the blob is published again as it should be",
      });
      return drop("older_own_write");
    }
    // The store holds the blob as it should be, delivered on this connection.
    setBase(state, payload, "live");
    judgeBlobSuppressions(state, effects, "live", true);
    return apply("own_twin");
  }

  if (payload === "") {
    // Somebody cleared the blob.
    setBase(state, null, "live");
    blob.store = "";
    blob.storeOwn = false;
    // Nothing is left to strip, unless an own rewrite is still on its way:
    // the broker processed this clear before it, so the rewrite puts a blob
    // back, with the scenes it carries. The suppressions stay to hide them,
    // and the blob is cleared again once the own echo shows it.
    if (!older) {
      heardBlob(state, "live");
      judgeBlobSuppressions(state, effects, "live", false);
    }
    return apply(older ? "before_own_write" : "current");
  }

  setBase(state, payload, "live");
  blob.store = payload;
  blob.storeOwn = false;
  if (!blob.valid) return hold("invalid_blob");
  // S3 a: without an own rewrite on its way, a new command for every device
  // it names a scene for, as far as this instance may judge that (W1).
  // Else B4: processed by the broker before an own rewrite that is still on
  // its way. Its content is the new base; the scenes of superseded devices
  // stay hidden, and the rewrite is built again from this content.
  if (!older) {
    heardBlob(state, "live");
    judgeBlobSuppressions(state, effects, "live", false);
  }
  return apply(older ? "before_own_write" : "current");
}

/**
 * An own rewrite is known to be in the store: the broker acknowledged it,
 * or its echo arrived. Until its echo arrives nothing that the broker
 * processed after it can have been delivered (one topic, one order), so at
 * this moment the store holds exactly this payload. The suppressions it
 * carries are confirmed. When the payload is the blob as it should be, it
 * becomes the base: the scenes it stripped are gone from the mirror, too.
 *
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 * @param {BlobTopic["outstanding"][number]} own
 * @returns {boolean} false: it is an older write than the blob as it should be
 */
function ownBlobLanded(state, effects, own) {
  state.blob.store = own.payload;
  state.blob.storeOwn = true;
  for (const { device, generation } of own.generations)
    confirm(state, effects, device, "blob", generation);
  if (!isBlobAsItShouldBe(state, own.payload)) {
    // An older write than the blob as it should be. What it stripped is
    // still gone from the store for good: those scenes leave the base too,
    // so no later rewrite can put them back (a device that goes into shadow
    // meanwhile is no longer stripped, and must not be restored either).
    const base = state.blob.valid ? parseBlob(state.blob.base) : null;
    if (base !== null && own.generations.length > 0) {
      const folded = stripBlobScenes(
        base,
        new Set(own.generations.map(({ device }) => device)),
      );
      if (!isDeepStrictEqual(base, folded)) {
        state.blob.base = JSON.stringify(folded);
        state.blob.scenes = blobScenes(folded);
      }
    }
    // With its strips folded in, the blob as it should be may be exactly
    // what this write put into the store. Then there is nothing to repair,
    // and the store's content is the base, delivered on this connection.
    if (!isBlobAsItShouldBe(state, own.payload)) return false;
  }
  setBase(state, own.payload === "" ? null : own.payload, "live");
  return true;
}

/**
 * Is this payload the blob as it should be now: the base without the scenes
 * of the devices that may be stripped?
 *
 * @param {LayersState} state
 * @param {string} payload
 * @returns {boolean}
 */
function isBlobAsItShouldBe(state, payload) {
  const wanted = wantedBlob(state);
  if (wanted === null) return payload === "";
  return isDeepStrictEqual(
    withoutMark(parseBlob(payload)),
    withoutMark(wanted),
  );
}

/**
 * @param {LayersState} state
 * @returns {Record<string, any>|null} null: there should be no blob
 */
function wantedBlob(state) {
  const base = state.blob.valid ? parseBlob(state.blob.base) : null;
  if (base === null) return null;
  // What an own rewrite on its way strips stays stripped: a later rewrite
  // never puts a scene back that an earlier one is removing, also when the
  // device has gone into shadow meanwhile and is no longer stripped anew.
  const devices = strippable(state);
  for (const write of state.blob.outstanding)
    for (const { device } of write.generations) devices.add(device);
  return stripBlobScenes(base, devices);
}

/**
 * @param {LayersState} state
 * @param {Extract<LayersInput, {type: "published"}>} result
 * @param {LayersEffect[]} effects
 * @returns {Decision}
 */
function published(state, result, effects) {
  // X4: certainly not sent, also when its connection is gone already (a
  // write withdrawn after the disconnect): it can never land.
  if (result.outcome === "failed")
    for (const device of [...state.explicitScenes.keys()])
      settleExplicit(state, device, result.write);
  for (const [device, topic] of state.granular) {
    const index = topic.outstanding.findIndex(
      (write) => write.write === result.write,
    );
    if (index < 0) continue;
    const own = topic.outstanding[index];
    const { generation } = own;
    if (result.outcome === "confirmed") {
      // One connection, one order: the writes sent before it are in the
      // store too, and one acknowledged after it is on top of it.
      const later = topic.outstanding
        .slice(index + 1)
        .some((write) => write.acked);
      for (const write of topic.outstanding.slice(0, index + 1)) {
        write.acked = true;
        // X4: in the store, so none of them can land later.
        if (write.explicit) settleExplicit(state, device, write.write);
      }
      if (own.explicit) {
        // X3: the store holds the explicit write. It may no longer arrive
        // late: it has arrived (X4).
        settleExplicit(state, device, own.write);
        endGuard(state, device, own.write);
        if (!later) {
          topic.value = own.payload || null;
          topic.delivered = state.connection;
          topic.origin = "live";
        }
        return apply();
      }
      // The store is clean as of this write. A replay that still arrives on
      // this connection is older and is dropped while the echo is awaited.
      if (!later) {
        topic.value = null;
        topic.delivered = state.connection;
      }
      confirm(state, effects, device, "granular", generation);
    } else if (result.outcome === "failed" && own.explicit) {
      // X2: certainly not sent. Nothing else is taken back: the caller is
      // told, and the suppression it retired stays retired.
      topic.outstanding.splice(index, 1);
      settleExplicit(state, device, own.write);
      endGuard(state, device, own.write, true);
    } else if (result.outcome === "failed") {
      topic.outstanding.splice(index, 1);
      topic.wait = true;
      // Repeated on the evidence it was sent on: owed on this connection, or
      // a hidden value delivered on it (publishOwed checks that again). Never
      // owed anew: a choice planned on another connection owes nothing here
      // (PIXD-91), and a repeat without evidence would be a blind clear.
      const suppression = suppressionOf(state, device, "granular");
      if (suppression && suppression.generation === generation && own.owed)
        suppression.owedOn = state.connection;
    }
    return apply();
  }
  const blob = state.blob;
  const index = blob.outstanding.findIndex(
    (write) => write.write === result.write,
  );
  if (index < 0) return drop("unknown_write"); // of a connection that is gone
  const own = blob.outstanding[index];
  if (own.explicit) {
    if (result.outcome === "confirmed") {
      for (const write of blob.outstanding.slice(0, index + 1))
        explicitBlobLanded(state, effects, write, "ack");
    } else if (result.outcome === "failed") {
      blob.outstanding.splice(index, 1);
      explicitBlobFailed(state, effects, own.explicit);
    }
    return apply();
  }
  if (result.outcome === "confirmed") {
    // The write stays outstanding until its echo: what arrives before that
    // was processed before it. The rewrites sent before it have landed too
    // (one connection, one order); their echoes are still to come.
    for (const write of blob.outstanding.slice(0, index + 1))
      write.landed = true;
    ownBlobLanded(state, effects, blob.outstanding[index]);
  } else if (result.outcome === "failed") {
    blob.outstanding.splice(index, 1);
    blob.wait = true;
  }
  return apply();
}

/** How many scenes of explicit writes that may still land are kept per device (X4). */
export const EXPLICIT_SCENES = 16;

/**
 * Is an own write of pixdcon on a scene topic on its way, or due (what the
 * next tick would send, the repeat of a failed one included)? Explicit
 * writes are not own writes here: they may follow each other (X1). Asked of
 * a copy (`reduce`), so it cannot drift from what is really sent.
 *
 * @param {LayersState} state
 * @param {string|null} device its granular topic; null: the blob
 * @returns {boolean}
 */
export function ownWriteDue(state, device) {
  const outstanding =
    device === null
      ? state.blob.outstanding
      : (state.granular.get(device)?.outstanding ?? []);
  if (outstanding.some((write) => !write.explicit)) return true;
  const { effects } = reduce(state, { type: "tick" });
  return effects.some((effect) =>
    device === null
      ? effect.type === "publish-blob"
      : effect.type === "publish-clear" && effect.device === device,
  );
}

/**
 * X1 to X5: an explicit write is admitted, or refused.
 *
 * @param {LayersState} state
 * @param {Extract<LayersInput, {type: "explicit"}>} input
 * @param {LayersEffect[]} effects
 * @returns {Decision}
 */
function explicit(state, input, effects) {
  if (!state.connected || input.connection !== state.connection)
    return drop("superseded_source");
  const { device } = input;
  if (device === null) {
    if (!state.blobWriter) return drop("not_writer"); // W1
    // One clear of the blob at a time: a certain failure puts back exactly
    // the content before it (X5).
    if (state.blob.outstanding.length > 0 || ownWriteDue(state, null))
      return drop("own_write_on_its_way");
    const blob = state.blob;
    blob.outstanding.push({
      write: ++state.writes,
      payload: "",
      generations: [],
      landed: false,
      explicit: {
        restore: {
          text: blob.base,
          origin: blob.origin,
          delivered: blob.delivered,
        },
        seen: null,
      },
    });
    // X5: committed. The blob as it should be is nothing.
    setBase(state, null, "live");
    return apply();
  }
  if (ownWriteDue(state, device)) return drop("own_write_on_its_way");
  let topic = state.granular.get(device);
  if (!topic) {
    topic = newTopic();
    state.granular.set(device, topic);
  }
  const write = ++state.writes;
  // X2: the newest command. Nothing of the choice it replaces is cleared
  // after it: the suppression leaves config.json now (the retire), and in
  // memory it only guards, sending nothing, against what arrives before the
  // write is in the store (older than both), until its acknowledgement, its
  // echo, its failure or the end of the connection.
  const suppression = suppressionOf(state, device, "granular");
  if (suppression && !suppression.confirmed) {
    effects.push({
      type: "retire",
      device,
      layer: "granular",
      generation: suppression.generation,
      ended: "replaced",
      evidence: "command",
    });
    suppression.confirmed = true;
    suppression.owedOn = 0;
    suppression.guard = write;
  }
  topic.outstanding.push({
    write,
    generation: 0,
    explicit: true,
    payload: input.payload,
  });
  if (input.payload !== "" && !state.explicitFull.has(device)) {
    const scenes = [
      ...(state.explicitScenes.get(device) ?? []),
      { write, scene: input.payload },
    ];
    if (scenes.length > EXPLICIT_SCENES) {
      // More than is kept: none is forgotten, every stored value of the
      // device counts as stale for a later choice, the conservative side
      // (as ownScenesFull for the blob).
      state.explicitFull.add(device);
      state.explicitScenes.delete(device);
    } else state.explicitScenes.set(device, scenes);
  }
  return apply();
}

/**
 * X2: the guard of a replaced choice ends: the explicit write it waited for
 * (or a later one, which follows it on the connection) is in the store, or
 * certainly not sent. Out of config.json already: nothing to report.
 *
 * @param {LayersState} state
 * @param {string} device
 * @param {number} write
 * @param {boolean} [exact] a failure settles that write only
 */
function endGuard(state, device, write, exact = false) {
  const suppression = suppressionOf(state, device, "granular");
  if (suppression?.guard === undefined) return;
  if (exact ? suppression.guard !== write : suppression.guard > write) return;
  const entry = /** @type {{granular?: ActiveSuppression, blob?: ActiveSuppression}} */ (
    state.suppressions.get(device)
  );
  delete entry.granular;
  if (!entry.blob) state.suppressions.delete(device);
}

/**
 * X4: an explicit write is settled (its echo, acknowledgement or certain
 * failure): it can no longer reach the store later. By its number only.
 *
 * @param {LayersState} state
 * @param {string} device
 * @param {number} write
 */
function settleExplicit(state, device, write) {
  const writes = state.explicitScenes.get(device);
  if (!writes) return;
  const kept = writes.filter((known) => known.write !== write);
  if (kept.length > 0) state.explicitScenes.set(device, kept);
  else state.explicitScenes.delete(device);
}

/**
 * X4: a connection with no write of this process on its way delivered
 * this scene: it is in the store. Every explicit write of it is settled.
 *
 * @param {LayersState} state
 * @param {string} device
 * @param {string} scene
 */
function forgetExplicit(state, device, scene) {
  const writes = state.explicitScenes.get(device);
  if (!writes || scene === "") return;
  const kept = writes.filter((known) => known.scene !== scene);
  if (kept.length > 0) state.explicitScenes.set(device, kept);
  else state.explicitScenes.delete(device);
}

/**
 * X5: an explicit clear of the blob landed (its acknowledgement or its
 * echo, whichever is first). The store is empty; every blob suppression has
 * nothing left to strip, and every device heard an outside command.
 *
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 * @param {BlobWrite} write
 * @param {EvidenceKind} evidence
 */
function explicitBlobLanded(state, effects, write, evidence) {
  if (!write.explicit || write.landed) return;
  write.landed = true;
  state.blob.store = "";
  state.blob.storeOwn = false;
  heardBlob(state, "live");
  if (!state.blobWriter) return; // W1
  for (const [device, entry] of [...state.suppressions])
    if (entry.blob)
      retire(state, effects, device, "blob", "nothing_to_strip", evidence);
}

/**
 * X5: an explicit clear of the blob was certainly not sent. The blob as it
 * should be is what it was before; what was delivered meanwhile is judged
 * now, as it would have been without the clear.
 *
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 * @param {NonNullable<BlobWrite["explicit"]>} clear
 */
function explicitBlobFailed(state, effects, clear) {
  const blob = state.blob;
  const { restore } = clear;
  setBase(state, restore.text, restore.origin ?? "live");
  blob.delivered = restore.delivered;
  if (clear.seen !== null)
    blobMessage(
      state,
      {
        type: "blob",
        payload: clear.seen.payload,
        retain: clear.seen.retain,
        connection: state.connection,
      },
      effects,
    );
}

/**
 * Second half of a UI choice: the plan takes effect (S1, S3 e).
 *
 * @param {LayersState} state
 * @param {ChoicePlan} plan
 * @param {LayersEffect[]} effects
 */
function choice(state, plan, effects) {
  const { device } = plan;
  for (const layer of /** @type {const} */ (["granular", "blob"]))
    if (suppressionOf(state, device, layer))
      retire(state, effects, device, layer, "replaced", "command");
  state.generations.set(device, plan.generation);
  // PIXD-91: the plan was made before the awaited config.json write, and the
  // connection may have changed since. The choice's own clear is owed on the
  // connection it was planned on only. On a later one, what the broker holds
  // may have been stored after the choice; nothing is cleared there before
  // that connection delivers a value the choice hides (publishOwed then
  // clears it on that evidence).
  const owedOn =
    state.connected && plan.connection === state.connection
      ? state.connection
      : 0;
  /** @type {{granular?: ActiveSuppression, blob?: ActiveSuppression}} */
  const entry = {};
  for (const layer of /** @type {const} */ (["granular", "blob"])) {
    const suppression = plan[layer];
    if (!suppression) continue;
    entry[layer] = {
      ...suppression,
      alsoStale: [...suppression.alsoStale],
      confirmed: false,
      owedOn: layer === "granular" ? owedOn : 0,
    };
  }
  if (!entry.blob && state.blob.outstanding.length > 0) {
    // The blob names no scene for the device, so the plan has nothing to
    // save. But an own rewrite is still on its way, and a blob that the
    // broker processed before it can arrive before its echo and name one:
    // older than the rewrite, and so older than this choice. A guard hides
    // it for exactly that time. It is not saved (it counts as confirmed)
    // and goes with the echo or with the connection.
    entry.blob = {
      generation: plan.generation,
      at: plan.at,
      value: null,
      alsoStale: [],
      output: plan.granular?.output ?? state.outputs.get(device) ?? "shadow",
      confirmed: true,
      owedOn: 0,
    };
  }
  if (entry.granular || entry.blob) state.suppressions.set(device, entry);
  // PIXD-91: the plan was made before the awaited config.json write. What
  // happened in between is not judged after the fact; the choice stays on
  // the safe side, and its suppression in that layer goes at once, the saved
  // copy with it (the retire):
  //  - S3 f: a plan made in shadow deletes nothing once the device drove at
  //    any time before it took effect, as when it starts to drive after the
  //    choice. The stored overlay shows.
  //  - a layer in which an outside message arrived meanwhile: it may be newer
  //    than the choice, so it stays in effect and is never cleared or
  //    stripped by it.
  //  - PIXD-156, code gate r6: a replay since the plan, on any connection,
  //    hidden by an older choice or by none, is judged by value as it
  //    would have been with this choice in effect: one the choice does not
  //    hide was stored while pixdcon was away (S3 b; granular: the replay
  //    log, untaken; blob: what the current connection replayed).
  const why = untaken(state, plan);
  for (const layer of /** @type {const} */ (["granular", "blob"])) {
    const suppression = suppressionOf(state, device, layer);
    if (!suppression || suppression.generation !== plan.generation) continue;
    // The blob guard above is not in the plan; S3 f ends it all the same.
    const reason =
      why[layer] ??
      (why.drove && suppression.output === "shadow" ? "drove" : null) ??
      (layer === "blob" &&
      plan.connection !== state.connection &&
      storedWhileAway(state, device, layer, suppression)
        ? "stored"
        : null);
    if (reason === "drove")
      retire(state, effects, device, layer, "dropped", "command");
    else if (reason === "heard")
      retire(state, effects, device, layer, "outside_command", "message");
    else if (reason === "stored")
      retire(state, effects, device, layer, "stored_while_away", "message");
  }
}

/**
 * PIXD-156: did the current connection replay a value in this layer that
 * the suppression does not hide? Not one of an own blob rewrite (O2), and
 * for the blob only on its writer (W1).
 *
 * @param {LayersState} state
 * @param {string} device
 * @param {SceneLayer} layer
 * @param {SceneSuppression} suppression
 * @returns {boolean}
 */
function storedWhileAway(state, device, layer, suppression) {
  if (!state.connected) return false;
  /** @type {string|null} */
  let value = null;
  if (layer === "granular") {
    const topic = state.granular.get(device);
    if (topic?.delivered === state.connection && topic.origin === "replay")
      value = topic.value;
  } else {
    const blob = state.blob;
    if (
      state.blobWriter &&
      blob.valid &&
      !blob.storeOwn &&
      blob.delivered === state.connection &&
      blob.origin === "replay"
    )
      value = blob.scenes.get(device) ?? null;
  }
  return (
    value !== null && !isSuperseded({ value, origin: "replay" }, suppression)
  );
}

/**
 * PIXD-91: the layers of a plan that it cannot take now, and why: "drove"
 * (made in shadow, and the device drove since, S3 f) or "heard" (an outside
 * delivery that the suppressions in place did not hide arrived since).
 *
 * @param {LayersState} state
 * @param {ChoicePlan} plan
 * @returns {Record<SceneLayer, "drove"|"heard"|"stored"|null> & {drove: boolean}} drove: the device drives now or drove since the plan was made. stored: granular, a replay since the plan that its suppression does not hide (code gate r6)
 */
function untaken(state, plan) {
  const { device } = plan;
  const drove =
    state.outputs.get(device) === "drive" ||
    (state.driveStarts.get(device) ?? 0) !== plan.driveStarts;
  /** @type {Record<SceneLayer, boolean>} */
  const heard = {
    granular: (state.heard.granular.get(device) ?? 0) !== plan.heardGranular,
    blob: (state.heard.blob.get(device) ?? 0) !== plan.heardBlob,
  };
  /** @type {Record<SceneLayer, "drove"|"heard"|"stored"|null> & {drove: boolean}} */
  const why = { granular: null, blob: null, drove };
  for (const layer of /** @type {const} */ (["granular", "blob"])) {
    if (drove && plan[layer]?.output === "shadow") why[layer] = "drove";
    else if (heard[layer]) why[layer] = "heard";
    else if (layer === "granular" && plan.granular && replayedSince(state, plan))
      why.granular = "stored";
  }
  return why;
}

/** How many granular replays per device are kept for the plans that wait (code gate r6). */
export const REPLAY_LOG = 16;

/**
 * Code gate r6: was a granular replay delivered since the plan was made
 * that its suppression does not hide? Then it was stored while pixdcon was
 * away, after the choice: newer. Also when more replays came than are kept
 * (the conservative side).
 *
 * @param {LayersState} state
 * @param {ChoicePlan} plan
 * @returns {boolean}
 */
function replayedSince(state, plan) {
  const replays = state.replays.get(plan.device);
  const suppression = plan.granular;
  if (!replays || !suppression || replays.count === plan.replaysGranular)
    return false;
  const since = replays.log.filter((entry) => entry.seq > plan.replaysGranular);
  if (since.length < replays.count - plan.replaysGranular) return true;
  return since.some(
    ({ value }) => !isSuperseded({ value, origin: "replay" }, suppression),
  );
}

/**
 * PIXD-91: the plan as config.json should hold it when the choice is written:
 * without the layers it can no longer take (untaken). The state store calls
 * it inside its write, so a layer that heard something before the file is
 * written never reaches it, and no crash before its retire can bring it
 * back. (What arrives while the file itself is written is retired after the
 * write; a crash in between is the general limit of two writes.)
 *
 * @param {LayersState} state
 * @param {ChoicePlan} plan
 * @returns {ChoicePlan}
 */
export function takeable(state, plan) {
  const why = untaken(state, plan);
  return {
    ...plan,
    granular: why.granular ? null : plan.granular,
    blob: why.blob ? null : plan.blob,
  };
}

/**
 * The store, as delivered on this connection, holds the blob as it should
 * be, and no rewrite of pixdcon is on its way to change that: then the
 * store's content is the base, delivered on this connection, whichever way
 * the two came to agree (an own echo, a copy of an own rewrite, a rewrite
 * that turned out not to have been sent). A device the store names no scene
 * for has nothing left to strip (S3 d).
 *
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 */
function adoptStore(state, effects) {
  const blob = state.blob;
  if (blob.store === null || !blob.valid || blob.outstanding.length > 0) return;
  const content = blob.store === "" ? null : blob.store;
  if (blob.delivered === state.connection && blob.base === content) return;
  if (!isBlobAsItShouldBe(state, blob.store)) return;
  setBase(state, content, blob.origin ?? "live");
  if (!state.blobWriter) return; // W1: nothing delivered ends a suppression
  for (const [device, entry] of [...state.suppressions]) {
    if (entry.blob && !blob.scenes.has(device))
      retire(state, effects, device, "blob", "nothing_to_strip", "message");
  }
}

/**
 * Publish what evidence authorises and nothing else (see the header).
 *
 * @param {LayersState} state
 * @param {LayersEffect[]} effects
 * @param {EvidenceKind} evidence what led here; a tick repeats what a message, a command or an acknowledgement authorised before
 */
function publishOwed(state, effects, evidence) {
  if (!state.connected) return;

  for (const [device, entry] of state.suppressions) {
    const suppression = entry.granular;
    if (!suppression || suppression.confirmed) continue;
    if (suppression.output !== "drive") continue;
    if (state.outputs.get(device) !== "drive") continue;
    const topic = state.granular.get(device) ?? newTopic();
    if (topic.wait) continue;
    if (
      topic.outstanding.some(
        (write) => write.generation === suppression.generation,
      )
    )
      continue;
    const hiddenValueDelivered =
      topic.delivered === state.connection && topic.value !== null;
    const ownClearOwed = suppression.owedOn === state.connection;
    if (!hiddenValueDelivered && !ownClearOwed) continue;
    const write = ++state.writes;
    topic.outstanding.push({
      write,
      generation: suppression.generation,
      owed: ownClearOwed,
    });
    suppression.owedOn = 0;
    state.granular.set(device, topic);
    effects.push({
      type: "publish-clear",
      device,
      generation: suppression.generation,
      write,
      evidence,
    });
  }

  const blob = state.blob;
  adoptStore(state, effects);
  // W1: only one instance writes the blob. Every other one leaves it as it
  // is; its suppressions hide what they have to.
  if (!state.blobWriter) return;
  // X5: while an explicit clear is on its way nothing else is written.
  if (blob.outstanding.some((write) => write.explicit)) return;
  // Without the store's content as delivered on this connection there is no
  // evidence that anything has to be written.
  if (blob.wait || blob.store === null || !blob.valid) return;
  // No more than BLOB_IN_FLIGHT rewrites are on their way at a time. What is
  // owed is not lost: it is built again, from the state of that moment,
  // when an echo, a failure or the end of the connection has made room.
  if (blob.outstanding.length >= BLOB_IN_FLIGHT) return;
  const wanted = wantedBlob(state);
  const stored = parseBlob(blob.store);
  if (wanted === null) {
    // The blob was cleared by somebody else, and the store holds an older own
    // rewrite again: clear it.
    if (blob.store === "" || blob.base !== null) return;
    if (blob.outstanding.some((write) => write.payload === "")) return;
    const write = ++state.writes;
    blob.outstanding.push({
      write,
      payload: "",
      generations: [],
      landed: false,
    });
    effects.push({
      type: "publish-blob",
      payload: "",
      generations: [],
      write,
      evidence,
    });
    return;
  }
  // The same document, whatever mark it carries: nothing to write.
  if (isDeepStrictEqual(withoutMark(stored), withoutMark(wanted))) return;
  if (
    blob.outstanding.some((write) =>
      isDeepStrictEqual(
        withoutMark(parseBlob(write.payload)),
        withoutMark(wanted),
      ),
    )
  )
    return;
  const stripped = strippable(state);
  const generations = [...state.suppressions]
    .filter(([device, entry]) => entry.blob && stripped.has(device))
    .map(([device, entry]) => ({
      device,
      generation: /** @type {ActiveSuppression} */ (entry.blob).generation,
    }));
  const write = ++state.writes;
  // O1: every rewrite carries its own mark, made for this document. It is
  // known by it for the life of the process; nothing else is kept of it
  // beyond its echo, except the scenes it carries (planChoice).
  const document = /** @type {Record<string, any>} */ (withoutMark(wanted));
  const payload = JSON.stringify({
    ...document,
    [WRITE_MARK]: markOf(state, write, document),
  });
  rememberOwnScenes(state, document);
  blob.outstanding.push({ write, payload, generations, landed: false });
  effects.push({ type: "publish-blob", payload, generations, write, evidence });
}
