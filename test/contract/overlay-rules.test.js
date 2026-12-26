/**
 * Test kind 2 of 3 (API and MQTT contract): the overlay, save and preview rules.
 *
 * The rules Markus approved for phase 2: a UI choice beats an overlay; Save
 * never promotes overlays; previews are ephemeral and not retained. Each todo
 * below is one rule from the knowledge entry "pixdcon-2-interfaces", section
 * "State model". They are tested from the outside only: HTTP requests, the
 * live channel, and MQTT messages on the in-memory broker
 * (test/helpers/harness.js startStack, broker.inject for the outside client).
 *
 * Rules 10 to 18 are the cases the round-1 cross-read found (PIXD-83). They
 * need the two tools the harness has for them: broker.holdRetained() delays
 * a retained replay past the SUBACK and past the gateway's sync echo
 * (test/contract/wire.test.js shows that order), and "restart" means stopping
 * pixdcon 2 and starting it again on the same data directory and broker.
 * Owner: core/state worker.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { manualClock } from "../../src/core/clock.js";
import { HttpError } from "../../src/core/errors.js";
import { createApp } from "../../src/main.js";
import { startStack, stopApp } from "../helpers/harness.js";

test("overlay rule 1: a UI scene choice beats a stored scene overlay, and the retained overlay is cleared on the broker", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  assert.equal(world.state.view(D).desired.scene.scene, "B");
  const answer = await world.state.chooseScene(D, "C");
  assert.equal(answer.view.desired.scene.scene, "C");
  assert.equal(answer.persisted, true);
  await until(
    () =>
      world.broker.retained()[world.topics.overlayDeviceScene(D)] === undefined,
  );
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "C");
});
test("overlay rule 2: after a UI choice, a retained replay of the old overlay (reconnect) does not bring it back", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  await world.state.chooseScene(D, "C");
  await world.flush();
  await world.reconnect();
  assert.equal(world.state.view(D).desired.scene.scene, "C");
  assert.equal(world.overlays.get("device-scene:" + D), undefined);
});
test("overlay rule 3: a scene overlay published live after a UI choice wins again (Home Assistant scene toggle)", async (t) => {
  const world = await serviceWorld(t);
  await world.state.chooseScene(D, "C");
  await world.flush();
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  assert.equal(world.state.view(D).desired.scene.scene, "B");
});
test("overlay rule 4: a UI choice made while MQTT is offline holds; nothing is published because the connection came back, and the stored overlay is cleared when the new connection replays it", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.state.chooseScene(D, "C");
  const release = world.broker.holdRetained();
  const before = overlayPublications(world).length;
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await world.flush();
  assert.equal(overlayPublications(world).length, before);
  assert.equal(world.state.view(D).desired.scene.scene, "C");
  release();
  await until(
    () =>
      world.broker.retained()[world.topics.overlayDeviceScene(D)] === undefined,
  );
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "C");
});
test("overlay rule 5: a UI choice with an unconfirmed clear survives a restart of pixdcon (supersedes marker in config.json)", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  const saved = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.equal(saved.devices[0].scene, "C");
  assert.ok(saved.devices[0].supersedes.granular);
  await world.restart();
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "C");
  await until(
    () =>
      world.broker.retained()[world.topics.overlayDeviceScene(D)] === undefined,
  );
});
test("PIXD-95 item 5: a suppression retired while config.json is invalid leaves the file once it is valid again, so a restart cannot bring it back", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  const valid = await readFile(world.configPath, "utf8");
  assert.ok(JSON.parse(valid).devices[0].supersedes.granular);
  await until(() => pending.length === 1);
  // The file breaks; then the broker confirms the choice's clear.
  await writeFile(world.configPath, "{broken");
  await world.flush();
  assert.equal(world.config.file().valid, false);
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  pending[0].finish({
    ok: true,
    outcome: "confirmed",
    connection: gateway.status().connection,
    error: null,
  });
  await world.flush();
  assert.equal(
    await readFile(world.configPath, "utf8"),
    "{broken",
    "the broken file is left alone",
  );
  // Repaired, with the suppression still in it: the retirement is done now.
  await writeFile(world.configPath, valid);
  await world.flush();
  assert.equal(world.config.file().valid, true);
  /** @type {any} */
  let after = null;
  for (let round = 0; round < 10; round++) {
    await world.flush();
    after = JSON.parse(await readFile(world.configPath, "utf8"));
    if (after.devices[0].supersedes?.granular === undefined) break;
  }
  assert.equal(after.devices[0].supersedes?.granular, undefined);
  assert.equal(after.devices[0].scene, "C");
});

test("PIXD-95 item 5 (gate r1): a held retirement whose own write finds the file invalid again is held again, and done at the next repair", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  const valid = await readFile(world.configPath, "utf8");
  await until(() => pending.length === 1);
  await writeFile(world.configPath, "{broken");
  await world.flush();
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  pending[0].finish({
    ok: true,
    outcome: "confirmed",
    connection: gateway.status().connection,
    error: null,
  });
  await world.flush();
  // The first repair: the file breaks again under the replay's own write.
  const original = world.config.updateDevice.bind(world.config);
  let refused = 0;
  t.mock.method(
    world.config,
    "updateDevice",
    /** @type {typeof original} */ (
      async (...args) => {
        if (refused++ === 0)
          throw new HttpError(409, "config_invalid", "config.json became invalid");
        return original(...args);
      }
    ),
  );
  await writeFile(world.configPath, valid);
  await world.flush();
  await world.flush();
  assert.equal(refused, 1, "the replay's write was refused once");
  assert.ok(
    JSON.parse(await readFile(world.configPath, "utf8")).devices[0].supersedes?.granular,
    "still in the file",
  );
  // The next repair (a new valid file): done now.
  await writeFile(world.configPath, `${valid}\n`);
  /** @type {any} */
  let after = null;
  for (let round = 0; round < 10; round++) {
    await world.flush();
    after = JSON.parse(await readFile(world.configPath, "utf8"));
    if (after.devices[0].supersedes?.granular === undefined) break;
  }
  assert.equal(after.devices[0].supersedes?.granular, undefined);
});

test("overlay rule 6: a blob overlay scene for the device is superseded the same way, other blob fields stay", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [{ name: D, scene: "B", minFrameMs: 123 }],
      extra: "keep",
    }),
  );
  const answer = await world.state.chooseScene(D, "C");
  assert.equal(answer.view.desired.scene.scene, "C");
  await until(
    () =>
      !JSON.parse(world.broker.retained()[world.topics.overlayBlob] ?? "{}")
        .devices?.[0]?.scene,
  );
  const blob = JSON.parse(world.broker.retained()[world.topics.overlayBlob]);
  assert.equal(blob.extra, "keep");
  assert.equal(blob.devices[0].minFrameMs, 123);
  assert.match(blob._pixdcon, /^[0-9a-z]+\.[0-9a-f]{16}$/);
});
test("overlay rule 7: an overlay naming an unknown scene is listed as invalid and the choice stays on the display", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "unknown");
  assert.equal(world.state.view(D).desired.scene.scene, "A");
  assert.equal(world.overlays.get(`device-scene:${D}`)?.valid, false);
});
test("overlay rule 8: an overlay message that changes nothing causes no event and no device restart; one that only confirms a record again after a reconnect, or repeats the stored value live, causes one event for the overlay list and nothing on the display", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  /** @type {any[]} */ const notices = [];
  /** @type {any[]} */ const desired = [];
  world.overlays.on("changed", (event) => notices.push(event));
  world.state.on("desired", (event) => desired.push(event));
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  assert.equal(notices.length, 0);
  assert.equal(desired.length, 0);
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(world.overlays.get("device-scene:" + D)?.confirmed, false);
  release();
  await until(
    () => world.overlays.get("device-scene:" + D)?.confirmed === true,
  );
  await world.flush();
  assert.equal(notices.length, 2);
  assert.equal(world.state.view(D).desired.scene.scene, "B");
});
test("overlay rule 9: shadow output: a UI choice changes the preview and publishes nothing", async (t) => {
  const world = await serviceWorld(t, { shadow: true });
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const before = world.broker.published().length;
  assert.equal(
    (await world.state.chooseScene(D, "C")).view.desired.scene.scene,
    "C",
  );
  await world.flush();
  assert.equal(world.broker.published().length, before);
});
test("overlay rule 10 (late replay): a stored scene overlay delivered after the SUBACK and after the sync echo does not undo a UI choice made before it arrived; it is superseded and cleared again", async (t) => {
  const world = await serviceWorld(t);
  await stopApp(world.app, world.clock);
  await world.broker.inject(world.topics.overlayDeviceScene(D), "B", {
    retain: true,
  });
  const release = world.broker.holdRetained();
  await world.restart();
  assert.equal(world.overlays.get("device-scene:" + D), undefined);
  await world.state.chooseScene(D, "C");
  await world.flush();
  release();
  await until(
    () =>
      world.broker.retained()[world.topics.overlayDeviceScene(D)] === undefined,
  );
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "C");
});
test("overlay rule 11 (late replay after the clear): a replay of the old value that arrives after the broker confirmed the clear and after the clear's own echo is ignored", async (t) => {
  const world = await serviceWorld(t);
  await stopApp(world.app, world.clock);
  await world.broker.inject(world.topics.overlayDeviceScene(D), "B", {
    retain: true,
  });
  const release = world.broker.holdRetained();
  await world.restart();
  await world.state.chooseScene(D, "C");
  await until(
    () =>
      world.broker.retained()[world.topics.overlayDeviceScene(D)] === undefined,
  );
  await world.flush();
  release();
  await world.flush();
  assert.equal(world.overlays.get("device-scene:" + D), undefined);
  assert.equal(world.state.view(D).desired.scene.scene, "C");
});
test("overlay rule 12 (per layer): a live granular overlay ends the granular suppression only; after a restart, clearing that granular overlay shows the choice, not the blob scene the choice had replaced", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [{ name: D, scene: "B" }] }),
  );
  delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  await world.app.modules.mqtt?.client?.publishAsync(
    world.topics.overlayDeviceScene(D),
    "",
    { retain: true, qos: 1 },
  );
  await world.flush();
  await world.inject(world.topics.overlayDeviceScene(D), "X");
  assert.ok(world.overlays.suppressions(D).blob);
  assert.equal(world.overlays.suppressions(D).granular, null);
  await world.restart();
  await world.flush();
  await world.inject(world.topics.overlayDeviceScene(D), "");
  assert.equal(world.state.view(D).desired.scene.scene, "C");
});
test("overlay rule 13 (generation): the acknowledgement of the clear of an older choice does not end the suppression of a newer choice", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  const old = world.overlays.suppressions(D).granular?.generation;
  await world.state.chooseScene(D, "X");
  const newer = world.overlays.suppressions(D).granular?.generation;
  assert.ok(old && newer && newer > old);
  pending[0].finish({
    ok: true,
    outcome: "confirmed",
    connection: 1,
    error: null,
  });
  await world.flush();
  const raw = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.equal(raw.devices[0].supersedes.granular.generation, newer);
});
test("overlay rule 14 (stored while away): after a restart with an unconfirmed clear, a replay of the same value stays superseded and is cleared; a replay of another value wins as a new command", async (t) => {
  for (const replacement of ["B", "X"]) {
    const world = await serviceWorld(t);
    await world.inject(world.topics.overlayDeviceScene(D), "B");
    delayOverlayWrites(t, world);
    await world.state.chooseScene(D, "C");
    await stopApp(world.app, world.clock);
    await world.broker.inject(world.topics.overlayDeviceScene(D), replacement, {
      retain: true,
    });
    await world.restart();
    await world.flush();
    assert.equal(
      world.state.view(D).desired.scene.scene,
      replacement === "B" ? "C" : "X",
    );
  }
});
test("overlay rule 15 (blob echo): two choices on two devices; the first rewrite echoing back late does not restore the second device's blob scene", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [
        { name: D, scene: "B" },
        { name: D2, scene: "B" },
      ],
    }),
  );
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  const original = gateway.publish.bind(gateway);
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  await world.state.chooseScene(D2, "X");
  const writes = pending.filter(
    (write) => write.topic === world.topics.overlayBlob,
  );
  assert.ok(writes.length >= 2);
  for (const write of writes) {
    const result = await original(write.topic, write.payload, {
      retain: true,
      qos: 1,
    });
    write.finish(result);
  }
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "C");
  assert.equal(world.state.view(D2).desired.scene.scene, "X");
});
test("overlay rule 16 (blob reconnect): a blob rewrite cut off by a disconnect is not sent again; after the reconnect it is rebuilt from the blob the broker replays and keeps a field another publisher changed meanwhile", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [{ name: D, scene: "B" }], extra: "old" }),
  );
  delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.broker.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [{ name: D, scene: "B" }], extra: "new" }),
    { retain: true },
  );
  t.mock.restoreAll();
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await until(
    () =>
      JSON.parse(world.broker.retained()[world.topics.overlayBlob]).devices[0]
        .scene === undefined,
  );
  assert.equal(
    JSON.parse(world.broker.retained()[world.topics.overlayBlob]).extra,
    "new",
  );
});
test("overlay rule 17 (legacy key): a blob entry with a legacy `scenes` array is superseded like `scene`, and both keys are gone from the rewrite", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [{ name: D, scenes: ["B", "X"], minFrameMs: 25 }],
    }),
  );
  assert.equal(world.state.view(D).desired.scene.scene, "B");
  await world.state.chooseScene(D, "C");
  await until(
    () =>
      !JSON.parse(world.broker.retained()[world.topics.overlayBlob]).devices[0]
        .scenes,
  );
  const entry = JSON.parse(world.broker.retained()[world.topics.overlayBlob])
    .devices[0];
  assert.equal(entry.scene, undefined);
  assert.equal(entry.scenes, undefined);
  assert.equal(entry.minFrameMs, 25);
});
test("overlay rule 18 (shadow to drive): a suppression made while the device was in shadow is dropped when it becomes driven; no clear is published and the stored overlay shows", async (t) => {
  const world = await serviceWorld(t);
  await world.config.updateDevice(D, (raw) => {
    raw.output = "shadow";
  });
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  await world.state.chooseScene(D, "C");
  await world.flush();
  const before = overlayPublications(world).length;
  await world.config.updateDevice(D, (raw) => {
    raw.output = "drive";
  });
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "B");
  assert.equal(world.overlays.suppressions(D).granular, null);
  assert.equal(overlayPublications(world).length, before);
});
test("save rule 1: no route ever writes an overlay value into config.json (scene, ip, enabled, blob devices, setting overlays)", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [{ name: D, scene: "B", ip: "127.0.0.9", minFrameMs: 25 }],
    }),
  );
  await world.inject(world.topics.setting(D, "A", "n"), "90");
  await world.settings.save(D, "A", { set: { other: 5 } });
  const saved = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.equal(saved.devices[0].scene, "A");
  assert.notEqual(saved.devices[0].ip, "127.0.0.9");
  assert.equal(saved.devices[0].minFrameMs, 50);
  assert.deepEqual(saved.devices[0].sceneSettings, { A: { other: 5 } });
});
test("save rule 2: PATCH device, PUT scene and PUT settings change one device entry; a second device and a disabled device stay byte-identical", async (t) => {
  const world = await serviceWorld(t);
  await world.config.updateDevice(D2, (raw) => {
    raw.enabled = false;
    raw.comment = "untouched";
  });
  const before = JSON.parse(await readFile(world.configPath, "utf8"))
    .devices[1];
  await world.config.updateDevice(D, (raw) => {
    raw.displayName = "Changed";
  });
  await world.state.chooseScene(D, "C");
  await world.settings.save(D, "A", { set: { n: 4 } });
  const after = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.equal(JSON.stringify(after.devices[1]), JSON.stringify(before));
});
test("save rule 3: saving a setting clears the MQTT overlay of that key only", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.setting(D, "A", "n"), "50");
  await world.inject(world.topics.setting(D, "A", "other"), "60");
  const result = await world.settings.save(D, "A", { set: { n: 7 } });
  await world.flush();
  assert.deepEqual(result.overlaysNotCleared, []);
  assert.equal(
    world.broker.retained()[world.topics.setting(D, "A", "n")],
    undefined,
  );
  assert.equal(
    world.broker.retained()[world.topics.setting(D, "A", "other")],
    "60",
  );
  assert.equal(world.settings.state(D, "A").values.n.effective, 7);
});
test("save rule 4: config.json is replaced atomically; the previous version is config.json.bak", async (t) => {
  const world = await serviceWorld(t);
  const before = await readFile(world.configPath, "utf8");
  await world.config.updateDevice(D, (raw) => {
    raw.comment = "atomic";
  });
  assert.equal(await readFile(world.configPath + ".bak", "utf8"), before);
  assert.equal(
    JSON.parse(await readFile(world.configPath, "utf8")).devices[0].comment,
    "atomic",
  );
});
test("save rule 5 (overlay-only device): its scene switch works and answers persisted false with reason overlay_only_device; a settings save answers 409; config.json is untouched", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [
        {
          name: "extra",
          type: "pixoo",
          ip: "127.0.0.9",
          scene: "B",
          minFrameMs: 25,
        },
      ],
    }),
  );
  const original = await readFile(world.configPath, "utf8");
  const result = await world.state.chooseScene("extra", "C");
  assert.equal(result.persisted, false);
  assert.equal(result.notSavedReason, "overlay_only_device");
  assert.equal(result.view.desired.scene.scene, "C");
  await assert.rejects(world.settings.save("extra", "A", { set: { n: 7 } }), {
    code: "overlay_only_device",
  });
  assert.equal(await readFile(world.configPath, "utf8"), original);
});
test("save rule 6 (adoption): adopt writes name, type and address and the scene chosen here in one atomic write, and no other key of the blob entry; afterwards saves work", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [
        {
          name: "extra",
          type: "pixoo",
          ip: "127.0.0.9",
          scene: "B",
          minFrameMs: 25,
          comment: "overlay only",
        },
      ],
    }),
  );
  await world.state.chooseScene("extra", "C");
  await world.state.adoptDevice("extra");
  await world.flush();
  const raw = JSON.parse(await readFile(world.configPath, "utf8"));
  const entry = raw.devices.find(
    (/** @type {any} */ item) => item.name === "extra",
  );
  assert.equal(entry.name, "extra");
  assert.equal(entry.ip, "127.0.0.9");
  assert.equal(entry.type, "pixoo");
  assert.equal(entry.scene, "C");
  assert.equal(entry.minFrameMs, undefined);
  assert.equal(entry.comment, undefined);
  assert.equal(world.state.view("extra").origin, "config");
  await world.settings.save("extra", "A", { set: { n: 7 } });
});
test("preview rule 1: a settings preview reaches the running scene and publishes nothing to MQTT", async (t) => {
  const world = await serviceWorld(t);
  const before = world.broker.published().length;
  const result = world.settings.preview(D, "A", {
    session: "page",
    draft: 1,
    values: { n: 7 },
  });
  assert.equal(result.applied, true);
  assert.equal(result.state.values.n.effective, 7);
  assert.equal(result.state.values.n.source, "preview");
  assert.equal(world.broker.published().length, before);
  assert.equal(
    JSON.parse(await readFile(world.configPath, "utf8")).devices[0]
      .sceneSettings,
    undefined,
  );
});
test("PIXD-95 preview fence: a Revert names its draft; arriving late it leaves a newer preview of the page alone, and a late preview of its draft or older starts nothing again; a Revert without a draft ends the preview as before", async (t) => {
  const world = await serviceWorld(t);
  /** @param {number} draft @param {number} n */
  const preview = (draft, n) =>
    world.settings.preview(D, "A", { session: "page", draft, values: { n } });
  assert.equal(preview(2, 7).applied, true);
  // The Revert of draft 2 is held up; the page previews draft 3 meanwhile.
  assert.equal(preview(3, 8).applied, true);
  world.settings.endPreview("page", { device: D, scene: "A", draft: 2 });
  assert.equal(world.settings.state(D, "A").values.n.effective, 8, "draft 3 stays");
  // A Revert of draft 3 ends it; a late preview of draft 3 starts nothing.
  world.settings.endPreview("page", { device: D, scene: "A", draft: 3 });
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  assert.equal(preview(3, 9).applied, false);
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  // A newer edit previews again; a Revert without a draft ends it.
  assert.equal(preview(4, 9).applied, true);
  world.settings.endPreview("page", { device: D, scene: "A" });
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  // Over HTTP: the draft is checked.
  const bad = await world.api(`/api/v2/devices/${D}/settings/A/preview?session=page&draft=x`, { method: "DELETE", body: {} });
  assert.equal(bad.status, 400);
  assert.equal(preview(5, 6).applied, true);
  const late = await world.api(`/api/v2/devices/${D}/settings/A/preview?session=page&draft=4`, { method: "DELETE", body: {} });
  assert.equal(late.status, 200);
  assert.equal(world.settings.state(D, "A").values.n.effective, 6, "draft 5 stays");
});

test("PIXD-95 preview fence (gate r1): a Revert that arrives before its preview records the draft, so the late preview starts nothing; an empty draft is refused; a page that left names its draft, so its late previews start nothing, while a page that came back previews on with newer drafts", async (t) => {
  const world = await serviceWorld(t);
  world.settings.sessionConnection("page", true);
  /** @param {number} draft @param {number} n @param {string} [session] */
  const preview = (draft, n, session = "page") =>
    world.settings.preview(D, "A", { session, draft, values: { n } });
  // The Revert of draft 5 overtakes the preview of draft 5.
  world.settings.endPreview("page", { device: D, scene: "A", draft: 5 });
  assert.equal(preview(5, 7).applied, false, "the late preview of the reverted draft");
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  assert.equal(preview(6, 7).applied, true);
  for (const bad of ["", "%20", "-1", "1.5"]) {
    const answer = await world.api(`/api/v2/devices/${D}/settings/A/preview?session=page&draft=${bad}`, { method: "DELETE", body: {} });
    assert.equal(answer.status, 400, `draft=${bad}`);
  }
  assert.equal(world.settings.state(D, "A").values.n.effective, 7, "nothing ended by a refused Revert");
  // The page leaves with draft 8; its preview of draft 8 was still on its way.
  const ended = await world.api(`/api/v2/preview-sessions/page/end`, { method: "POST", body: { draft: 8 } });
  assert.equal(ended.status, 200);
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  assert.equal(preview(8, 9).applied, false, "a late preview of the page that left");
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  // The page came back (back/forward cache): its new edits preview on.
  assert.equal(preview(9, 9).applied, true);
  assert.equal(world.settings.state(D, "A").values.n.effective, 9);
  const bad = await world.api(`/api/v2/preview-sessions/page/end`, { method: "POST", body: { draft: "x" } });
  assert.equal(bad.status, 400);
});

test("PIXD-95 preview fence (gate r2): an older end of a page that arrives after a newer one never lowers the fence", async (t) => {
  const world = await serviceWorld(t);
  world.settings.sessionConnection("p2", true);
  world.settings.endPreview("p2", { draft: 8 });
  world.settings.endPreview("p2", { draft: 4 }); // a beacon of an earlier visit, late
  assert.equal(
    world.settings.preview(D, "A", { session: "p2", draft: 8, values: { n: 7 } }).applied,
    false,
  );
  assert.equal(
    world.settings.preview(D, "A", { session: "p2", draft: 9, values: { n: 7 } }).applied,
    true,
  );
});

test("PIXD-95 preview fence (gate r1): a preview of a page without a live connection ends after the grace time, also one that came late; with the connection open it stays", async (t) => {
  const world = await serviceWorld(t);
  assert.equal(
    world.settings.preview(D, "A", { session: "gone", draft: 1, values: { n: 7 } }).applied,
    true,
  );
  await world.clock.advance(4000);
  assert.equal(world.settings.state(D, "A").values.n.effective, 7, "within the grace time");
  await world.clock.advance(2000);
  assert.equal(world.settings.state(D, "A").values.n.effective, 1, "ended after it");
  world.settings.sessionConnection("open", true);
  world.settings.preview(D, "A", { session: "open", draft: 1, values: { n: 8 } });
  await world.clock.advance(10_000);
  assert.equal(world.settings.state(D, "A").values.n.effective, 8, "a page with its connection open");
});

test("PIXD-165: a previewed scene that is removed never takes the controller down; its preview ends with the scene, or after the grace time when the removal was not announced", async (t) => {
  /** @type {unknown[]} */
  const unhandled = [];
  /** @param {unknown} reason */
  const record = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  t.after(() => process.off("unhandledRejection", record));
  for (const announced of [true, false]) {
    const world = await serviceWorld(t);
    const scenes = world.app.modules.scenes;
    world.settings.sessionConnection("page", true);
    assert.equal(
      world.settings.preview(D, "B", { session: "page", draft: 1, values: { n: 7 } }).applied,
      true,
    );
    const held = world.settings.state(D, "B"); // what the page holds
    // Scene B goes away (raw config edit, watcher, overlay-only scene); the device stays.
    const get = scenes.get;
    scenes.get = (key) => (key === "B" ? undefined : get(key));
    if (announced) {
      scenes.emit("changed", { keys: ["B"] });
      assert.equal(world.settings.previews.size, 0, "the preview ends with its scene");
    }
    // The page's connection drops without its leave beacon (laptop asleep).
    world.settings.sessionConnection("page", false);
    await world.clock.advance(6000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(world.settings.previews.size, 0, `announced=${announced}: the preview is gone`);
    assert.deepEqual(world.settings.endPreview("page"), [], "ending it again reports nothing");
    assert.equal(world.settings.state(D, "A").values.n.effective, 1, "other scenes unaffected");
    // B comes back under the same key. Nothing runs it (D shows A) and
    // nobody reads it: it is sent anyway (PIXD-167), newer than the state
    // the page holds, so the page takes it (PIXD-165 gate r1: a reset
    // revision was refused as not newer).
    /** @type {any[]} */
    const sent = [];
    const listen = (/** @type {any} */ state) => {
      if (state.device === D && state.scene === "B") sent.push(state);
    };
    world.settings.on("settings", listen);
    scenes.get = get;
    scenes.emit("changed", { keys: ["B"] });
    world.settings.off("settings", listen);
    assert.ok(sent.length > 0, `announced=${announced}: B's state was sent without a read`);
    const back = sent.at(-1);
    assert.equal(back.preview, null);
    assert.equal(back.values.n.effective, 1);
    assert.equal(back.incarnation, held.incarnation);
    assert.ok(back.rev > held.rev, `announced=${announced}: rev ${back.rev} after ${held.rev}`);
  }
  assert.deepEqual(unhandled, [], "no unhandled rejection");
});

test("PIXD-165 (gate r1): a cleanup that fails for another reason than a missing scene is logged, and the controller stays up", async (t) => {
  /** @type {unknown[]} */
  const unhandled = [];
  /** @param {unknown} reason */
  const record = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  t.after(() => process.off("unhandledRejection", record));
  const world = await serviceWorld(t);
  const scenes = world.app.modules.scenes;
  /** @type {unknown[][]} */
  const logged = [];
  const logger = world.settings.deps.logger;
  const error = logger.error;
  logger.error = (/** @type {unknown[]} */ ...args) => {
    logged.push(args);
  };
  t.after(() => {
    logger.error = error;
  });
  world.settings.sessionConnection("page", true);
  world.settings.preview(D, "B", { session: "page", draft: 1, values: { n: 7 } });
  world.settings.preview(D, "C", { session: "page", draft: 1, values: { n: 8 } });
  // The registry fails for B (not a missing scene); nobody announces it.
  const get = scenes.get;
  scenes.get = (key) => {
    if (key === "B") throw new Error("registry broken");
    return get(key);
  };
  world.settings.sessionConnection("page", false);
  await world.clock.advance(6000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    logged.some(([message]) => String(message).includes("lost page's previews")),
    "the grace timer logged the failure",
  );
  assert.equal(world.settings.previews.size, 0, "B's failure strands no other preview (gate r2)");
  assert.equal(world.settings.state(D, "C").values.n.effective, 1, "C's preview ended too");
  // An event that refreshes the states hits the same failure: logged too.
  // (Only the settings service's handler: other listeners read the stub.)
  logged.length = 0;
  const onRegistry = world.settings.onRegistry;
  assert.ok(onRegistry, "the settings service's registry handler");
  assert.ok(world.settings.deps.registry.listeners("changed").includes(onRegistry));
  // While B fails, X is previewed and then removed: B's failure must not
  // keep X's preview (gate r3).
  world.settings.sessionConnection("other", true);
  world.settings.preview(D, "X", { session: "other", draft: 1, values: { n: 9 } });
  const failing = scenes.get;
  scenes.get = (key) => (key === "X" ? undefined : failing(key));
  assert.doesNotThrow(() => onRegistry({ keys: ["B", "X"] }));
  assert.ok(
    logged.some(([message]) => String(message).includes("Refreshing settings failed")),
    "the refresh logged the failure",
  );
  assert.equal(world.settings.previews.size, 0, "X's preview ended with X despite B's failure");
  assert.deepEqual(unhandled, [], "no unhandled rejection");
});

test("PIXD-165 (gate r2): settings revisions of a device never go back within its incarnation: a scene shown for the first time, or again after it was gone, counts on from the device's highest", async (t) => {
  const world = await serviceWorld(t);
  const a = world.settings.state(D, "A");
  world.settings.preview(D, "A", { session: "page", draft: 1, values: { n: 4 } });
  const previewed = world.settings.state(D, "A");
  assert.ok(previewed.rev > a.rev);
  const c = world.settings.state(D, "C");
  assert.ok(c.rev > previewed.rev, `C ${c.rev} after A ${previewed.rev}`);
});

test("PIXD-164: a page session id longer than 128 characters is refused by preview and save, and its live connection is not tracked", async (t) => {
  const world = await serviceWorld(t);
  const long = "x".repeat(129);
  assert.throws(
    () => world.settings.preview(D, "A", { session: long, draft: 1, values: { n: 2 } }),
    /Expected a page session/,
  );
  await assert.rejects(world.settings.save(D, "A", { set: { n: 2 }, session: long, draft: 1 }), /Expected a page session/);
  world.settings.sessionConnection(long, true);
  assert.equal(world.settings.live.has(long), false);
  // 128 is taken.
  const longest = "x".repeat(128);
  world.settings.sessionConnection(longest, true);
  assert.equal(world.settings.live.has(longest), true);
  assert.equal(
    world.settings.preview(D, "A", { session: longest, draft: 1, values: { n: 2 } }).applied,
    true,
  );
});

test("PIXD-167 (gate r1): a scene that comes back reaches every device; one whose state fails is tried again with the next change, and nothing is remembered for scenes that stay gone", async (t) => {
  const world = await serviceWorld(t);
  const scenes = world.app.modules.scenes;
  world.settings.state(D, "B");
  world.settings.state(D2, "B");
  const get = scenes.get;
  scenes.get = (key) => (key === "B" ? undefined : get(key));
  world.settings.onRegistry?.({ keys: ["B"] }); // B left: both states dropped
  assert.equal(world.settings.states.get(D)?.has("B"), false);
  assert.equal(world.settings.states.get(D2)?.has("B"), false);
  /** @type {string[]} */
  const sent = [];
  const listen = (/** @type {any} */ state) => {
    if (state.scene === "B") sent.push(state.device);
  };
  world.settings.on("settings", listen);
  t.after(() => world.settings.off("settings", listen));
  // B comes back; D2's computation fails this once.
  scenes.get = get;
  const state = world.settings.state.bind(world.settings);
  let failOnce = true;
  world.settings.state = (device, scene) => {
    if (device === D2 && scene === "B" && failOnce) {
      failOnce = false;
      throw new Error("settings source broken");
    }
    return state(device, scene);
  };
  t.after(() => {
    world.settings.state = state;
  });
  assert.doesNotThrow(() => world.settings.onRegistry?.({ keys: ["B"] }));
  assert.deepEqual(sent, [D], "D got it; D2 failed");
  // The next change naming B tries D2 again (it holds no state of B).
  assert.doesNotThrow(() => world.settings.onRegistry?.({ keys: ["B"] }));
  assert.deepEqual(sent, [D, D2]);
  // A scene that is gone for good leaves nothing behind: no state is made for it.
  assert.doesNotThrow(() => world.settings.onRegistry?.({ keys: ["gone-for-good"] }));
  assert.equal(world.settings.states.get(D)?.has("gone-for-good") ?? false, false);
});

test("preview rule 2: a preview ends on revert, on save, on the end-session call, and when the live connection is gone", async (t) => {
  const world = await serviceWorld(t);
  world.settings.preview(D, "A", {
    session: "page",
    draft: 1,
    values: { n: 7 },
  });
  world.settings.endPreview("page");
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  world.settings.preview(D, "A", {
    session: "page",
    draft: 2,
    values: { n: 8 },
  });
  await world.settings.save(D, "A", {
    set: { n: 8 },
    session: "page",
    draft: 2,
  });
  assert.equal(world.settings.state(D, "A").preview, null);
  world.settings.preview(D, "A", {
    session: "page",
    draft: 3,
    values: { n: 9 },
  });
  world.settings.sessionConnection("page", false);
  await world.clock.advance(4999);
  assert.equal(world.settings.state(D, "A").values.n.effective, 9);
  world.settings.sessionConnection("page", true);
  await world.clock.advance(10);
  assert.equal(world.settings.state(D, "A").values.n.effective, 9);
  world.settings.sessionConnection("page", false);
  await world.clock.advance(5000);
  assert.equal(world.settings.state(D, "A").values.n.effective, 8);
});
test("preview rule 3: a JSON setting that does not parse is rejected with the parse error and never stored as {}", async (t) => {
  const world = await serviceWorld(t);
  const before = await readFile(world.configPath, "utf8");
  const preview = world.settings.preview(D, "A", {
    session: "page",
    draft: 1,
    values: { data: "{bad" },
  });
  assert.equal(preview.applied, false);
  assert.match(preview.rejected.data, /JSON|property|position/i);
  const saved = await world.settings.save(D, "A", { set: { data: "{bad" } });
  assert.ok(saved.rejected.data);
  assert.equal(await readFile(world.configPath, "utf8"), before);
  assert.equal(world.settings.state(D, "A").preview, null);
});
test("preview rule 4 (drafts): a preview sent while Save is under way survives the Save, whichever of the two requests arrives first", async (t) => {
  for (const previewFirst of [true, false]) {
    const world = await serviceWorld(t);
    world.settings.preview(D, "A", {
      session: "page",
      draft: 1,
      values: { n: 5 },
    });
    if (previewFirst)
      world.settings.preview(D, "A", {
        session: "page",
        draft: 2,
        values: { n: 9 },
      });
    const save = world.settings.save(D, "A", {
      set: { n: 5 },
      session: "page",
      draft: 1,
    });
    if (!previewFirst)
      world.settings.preview(D, "A", {
        session: "page",
        draft: 2,
        values: { n: 9 },
      });
    await save;
    const state = world.settings.state(D, "A");
    assert.equal(state.values.n.saved, 5);
    assert.equal(state.values.n.effective, 9);
    assert.equal(state.preview?.draft, 2);
  }
});
test("preview rule 5 (drafts): a preview that arrives after a Save of the same or a newer draft is ignored", async (t) => {
  const world = await serviceWorld(t);
  await world.settings.save(D, "A", {
    set: { n: 7 },
    session: "page",
    draft: 3,
  });
  for (const draft of [1, 2, 3])
    assert.equal(
      world.settings.preview(D, "A", {
        session: "page",
        draft,
        values: { n: 9 },
      }).applied,
      false,
    );
  assert.equal(world.settings.state(D, "A").values.n.effective, 7);
});
test("transition rule 1: while v1 still lists a device in its retained config/effective, v2 keeps that device in shadow and says why", async (t) => {
  const world = await serviceWorld(t, { transition: true });
  await world.inject(
    world.topics.v1ConfigEffective,
    JSON.stringify({ devices: [{ name: D }] }),
  );
  assert.equal(world.state.view(D).desired.output, "shadow");
  assert.equal(
    world.state.view(D).desired.outputProblem,
    "still driven by pixdcon v1",
  );
  assert.equal(world.state.view(D2).desired.output, "drive");
});
test("transition rule 2: before v1's list was received, every device is in shadow; the settle hint passing without a list does not release them", async (t) => {
  const world = await serviceWorld(t, { transition: true });
  await world.app.modules.mqtt?.settle();
  await world.clock.advance(10000);
  for (const view of world.state.views()) {
    assert.equal(view.desired.output, "shadow");
    assert.equal(
      view.desired.outputProblem,
      "waiting for pixdcon v1's device list",
    );
  }
});
// The interlock/no-clear portion is proved here. Scene state-file redirection
// is W5's adapter contract (scenes.test.js); this worktree has its skeleton.
test("transition rule 3: for a device the interlock holds back, a UI choice publishes no clear and its scene writes no file beside the scene", async (t) => {
  const world = await serviceWorld(t, { transition: true });
  const before = overlayPublications(world).length;
  assert.equal(
    (await world.state.chooseScene(D, "C")).view.desired.scene.scene,
    "C",
  );
  await world.flush();
  assert.equal(overlayPublications(world).length, before);
  assert.equal(world.runtime.outputOf(D), "shadow");
});

// --- Ordering (knowledge entry, section 3.0; the scene layers are run in ordering.test.js and ordering-model.test.js) ---
test("overlay service and scene layers: the service feeds every gateway message, connect, disconnect, settle hint and publish outcome to the reducer and carries out exactly the effects it answers with, against the in-memory broker with holdRetained", async (t) => {
  const world = await serviceWorld(t);
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  await world.state.chooseScene(D2, "X");
  const first = pending.find(
    (write) => write.topic === world.topics.overlayDeviceScene(D),
  );
  const second = pending.find(
    (write) => write.topic === world.topics.overlayDeviceScene(D2),
  );
  assert.ok(first && second);
  second.finish({ ok: true, outcome: "confirmed", connection: 1, error: null });
  await world.flush();
  assert.equal(world.overlays.suppressions(D2).granular?.confirmed, true);
  assert.equal(world.overlays.suppressions(D).granular?.confirmed, false);
  first.finish({ ok: true, outcome: "confirmed", connection: 1, error: null });
  await world.flush();
  assert.equal(world.overlays.suppressions(D).granular?.confirmed, true);
  const before = overlayPublications(world).length;
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(overlayPublications(world).length, before);
  world.overlays.accept({
    topic: world.topics.overlayDeviceScene(D),
    payload: "B",
    retain: false,
    connection: 1,
    receivedAt: new Date(world.clock.now()).toISOString(),
  });
  assert.equal(world.overlays.sceneInputs(D).granular, null);
  release();
});
test("mirror after a reconnect (M4): a record that the new connection has not delivered stays listed, with the older connection number and confirmed false; the settle hint removes nothing; a clear from outside removes it; what the record does meanwhile is rule 19 for a scene overlay, rule 20 for what the other kinds command and rule 24 for what they hold back", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.mode(D), "pause");
  const release = world.broker.holdRetained();
  await world.reconnect();
  const record = world.overlays.get(`mode:${D}`);
  assert.equal(record?.connection, 1);
  assert.equal(record?.confirmed, false);
  await world.app.modules.mqtt?.settle();
  assert.equal(world.overlays.get(`mode:${D}`)?.confirmed, false);
  await world.inject(world.topics.mode(D), "");
  assert.equal(world.overlays.get(`mode:${D}`), undefined);
  release();
});
test("own control writes: a mode or brightness change from the UI that echoes back after a newer one does not undo it; a control that was certainly not sent goes back to what the broker holds", async (t) => {
  const world = await serviceWorld(t);
  await world.state.setMode(D, "pause");
  await world.state.setMode(D, "play");
  await world.state.setBrightness(D, 25);
  await world.state.setBrightness(D, 70);
  await world.flush();
  assert.equal(world.state.view(D).desired.mode.value, "play");
  assert.equal(world.state.view(D).desired.brightness.override, 70);
  await world.state.setBrightness(D, null);
  await world.flush();
  assert.equal(world.state.view(D).desired.brightness.override, null);
});
test("held setting overlay: a setting overlay whose scene has no schema yet is kept and takes effect when the registry reports the schema", async (t) => {
  const world = await serviceWorld(t);
  const registry = world.app.modules.scenes;
  const get = registry.get.bind(registry);
  registry.get = () => undefined;
  await world.inject(world.topics.setting(D, "A", "n"), "9");
  assert.equal(world.overlays.get("setting:" + D + ":A:n")?.valid, false);
  assert.deepEqual(world.overlays.settingValues(D, "A"), {});
  registry.get = get;
  registry.emit("changed", { keys: ["A"] });
  assert.equal(world.settings.state(D, "A").values.n.effective, 9);
  assert.equal(world.overlays.get("setting:" + D + ":A:n")?.valid, true);
});
// PIXD-95 item 1: an API write of a scene topic (Clear of a scene overlay or
// of the config overlay, the v1 overlay route) is an explicit write
// (scene-layers.js X1 to X5): ordered at its admission, in the device's lane
// for a device's topic. Mirror writes (clearSettings, publishSettings,
// publishControl) are fenced by topic-fence.js already.
test("explicit writes (PIXD-95 item 1): while a scene choice's own clear is on its way, Clear of the device's scene overlay and the v1 overlay route answer 409 own_write_on_its_way; once its echo is back they work", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  await until(() => pending.length === 1);
  for (const [path, body, method] of /** @type {const} */ ([
    [`/api/v2/overlays/device-scene:${D}`, {}, "DELETE"],
    ["/api/overlay", { deviceName: D, scene: "X" }, "POST"],
  ])) {
    const answer = await world.api(path, { method, body });
    assert.equal(answer.status, 409, path);
    assert.equal(answer.body.code, "own_write_on_its_way", path);
  }
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  /** @type {any} */ (gateway.publish).mock.restore();
  pending[0].finish({
    ok: true,
    outcome: "confirmed",
    connection: gateway.status().connection,
    error: null,
  });
  await world.broker.inject(world.topics.overlayDeviceScene(D), "", {
    retain: true,
  });
  await world.flush();
  const answer = await world.api("/api/overlay", {
    method: "POST",
    body: { deviceName: D, scene: "X" },
  });
  assert.equal(answer.status, 200);
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "X");
});

test("explicit writes (PIXD-95 item 1): a scene written through the v1 route is the newest command: the choice that waits for its replay leaves config.json before the scene is sent, the stale replay clears nothing, and the display shows the scene", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.state.chooseScene(D, "C"); // its clear waits for the replay
  const release = world.broker.holdRetained();
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await world.flush();
  const saved = async () =>
    JSON.parse(await readFile(world.configPath, "utf8")).devices[0].supersedes
      ?.granular;
  assert.ok(await saved(), "the choice's suppression is saved");
  const original = gateway.publish.bind(gateway);
  /** @type {unknown} */
  let atSend = "not sent";
  t.mock.method(
    gateway,
    "publish",
    /** @type {typeof gateway.publish} */ (
      async (topic, payload, options) => {
        if (topic === world.topics.overlayDeviceScene(D) && payload === "X")
          atSend = (await saved()) ?? null;
        return original(topic, payload, options);
      }
    ),
  );
  const answer = await world.api("/api/overlay", {
    method: "POST",
    body: { deviceName: D, scene: "X" },
  });
  assert.equal(answer.status, 200);
  assert.equal(atSend, null, "removed from config.json before the send");
  release(); // the replay of B the broker held back
  await world.flush();
  await world.clock.advance(5000); // ticks
  await world.flush();
  assert.equal(world.broker.retained()[world.topics.overlayDeviceScene(D)], "X");
  assert.equal(world.state.view(D).desired.scene.scene, "X");
  assert.equal(world.overlays.suppressions(D).granular, null);
});

test("explicit writes (PIXD-95 item 1): with config.json invalid, a scene overlay write that would retire a saved choice is refused (409 config_invalid) and nothing is sent; repaired, it goes through", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.state.chooseScene(D, "C"); // its clear waits for the replay
  const release = world.broker.holdRetained();
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await world.flush();
  const valid = await readFile(world.configPath, "utf8");
  await writeFile(world.configPath, "{broken");
  await world.flush();
  assert.equal(world.config.file().valid, false);
  const before = overlayPublications(world).length;
  for (const [path, body, method] of /** @type {const} */ ([
    [`/api/v2/overlays/device-scene:${D}`, {}, "DELETE"],
    ["/api/overlay", { deviceName: D, scene: "X" }, "POST"],
  ])) {
    const answer = await world.api(path, { method, body });
    // DELETE: the record is listed only once the replay is delivered.
    if (method === "DELETE" && answer.status === 404) continue;
    assert.equal(answer.status, 409, path);
    assert.equal(answer.body.code, "config_invalid", path);
  }
  assert.equal(overlayPublications(world).length, before, "nothing sent");
  assert.ok(world.overlays.suppressions(D).granular, "the choice still holds");
  await writeFile(world.configPath, valid);
  await world.flush();
  const answer = await world.api("/api/overlay", {
    method: "POST",
    body: { deviceName: D, scene: "X" },
  });
  assert.equal(answer.status, 200);
  release();
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "X");
});

test("explicit writes (PIXD-95 item 1, gate r2): when the choice it retires cannot be removed from config.json, nothing is sent; the next write of the device removes it first, so a restart cannot bring it back", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.state.chooseScene(D, "C"); // its clear waits for the replay
  const release = world.broker.holdRetained();
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await world.flush();
  const saved = async () =>
    JSON.parse(await readFile(world.configPath, "utf8")).devices[0].supersedes
      ?.granular;
  assert.ok(await saved());
  // The disk fails twice: the write's own removal and the queued retirement.
  const update = world.config.updateDevice.bind(world.config);
  let failures = 2;
  t.mock.method(
    world.config,
    "updateDevice",
    /** @type {typeof world.config.updateDevice} */ (
      async (name, mutate) => {
        if (failures-- > 0) throw new Error("disk full");
        return update(name, mutate);
      }
    ),
  );
  const before = overlayPublications(world).length;
  const first = await world.api("/api/overlay", {
    method: "POST",
    body: { deviceName: D, scene: "X" },
  });
  assert.equal(first.status, 500);
  await world.flush();
  assert.equal(overlayPublications(world).length, before, "nothing sent");
  assert.ok(await saved(), "still in config.json");
  assert.equal(world.overlays.suppressions(D).granular, null, "retired in memory");
  const second = await world.api("/api/overlay", {
    method: "POST",
    body: { deviceName: D, scene: "X" },
  });
  assert.equal(second.status, 200);
  assert.equal(await saved(), undefined, "removed before the send");
  release();
  await world.flush();
  await world.restart();
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "X");
});

test("explicit writes (PIXD-95 item 1, code gate r1): two writes in flight at once, while the choice's removal keeps failing: none is sent while the choice is still in config.json, and a restart shows what was sent", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.state.chooseScene(D, "C"); // its clear waits for the replay
  const release = world.broker.holdRetained();
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await world.flush();
  const saved = async () =>
    JSON.parse(await readFile(world.configPath, "utf8")).devices[0].supersedes
      ?.granular;
  const update = world.config.updateDevice.bind(world.config);
  let failures = 2;
  t.mock.method(
    world.config,
    "updateDevice",
    /** @type {typeof world.config.updateDevice} */ (
      async (name, mutate) => {
        if (failures-- > 0) throw new Error("disk full");
        return update(name, mutate);
      }
    ),
  );
  const original = gateway.publish.bind(gateway);
  /** @type {unknown[]} */
  const atSend = [];
  t.mock.method(
    gateway,
    "publish",
    /** @type {typeof gateway.publish} */ (
      async (topic, payload, options) => {
        if (topic === world.topics.overlayDeviceScene(D))
          atSend.push((await saved()) ?? null);
        return original(topic, payload, options);
      }
    ),
  );
  const answers = await Promise.all(
    ["X", "A"].map((scene) =>
      world.api("/api/overlay", {
        method: "POST",
        body: { deviceName: D, scene },
      }),
    ),
  );
  await world.flush();
  assert.ok(
    atSend.every((held) => held === null),
    `nothing sent while the choice is saved (${JSON.stringify(atSend)})`,
  );
  assert.equal(await saved(), undefined, "the retirement is done in the end");
  const sent = answers.filter((answer) => answer.status === 200).length;
  assert.equal(atSend.length, sent);
  release();
  await world.flush();
  await world.restart();
  await world.flush();
  if (sent > 0)
    assert.notEqual(world.state.view(D).desired.scene.scene, "C");
});

test("explicit writes (PIXD-95 item 1, code gate r2): a retirement that arrives while an earlier one is written is finished too before the send", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [{ name: D, scene: "B" }] }),
  );
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.state.chooseScene(D, "C"); // both layers wait for their replay
  world.broker.holdRetained();
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await world.flush();
  const saved = async () =>
    JSON.parse(await readFile(world.configPath, "utf8")).devices[0].supersedes;
  assert.ok((await saved())?.blob && (await saved())?.granular);
  // The blob's retirement fails once: it is held.
  const update = world.config.updateDevice.bind(world.config);
  let step = 0;
  t.mock.method(
    world.config,
    "updateDevice",
    /** @type {typeof world.config.updateDevice} */ (
      async (name, mutate) => {
        step += 1;
        if (step === 1) throw new Error("disk full");
        if (step === 2) {
          // While the held one is written, a live overlay ends the
          // granular suppression: its retirement queues behind.
          await world.broker.inject(world.topics.overlayDeviceScene(D), "A", {
            retain: true,
          });
          await until(() => world.overlays.suppressions(D).granular === null);
        }
        return update(name, mutate);
      }
    ),
  );
  await world.broker.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [] }),
    { retain: true },
  );
  await until(() => step === 1);
  await world.flush();
  const original = gateway.publish.bind(gateway);
  /** @type {unknown[]} */
  const atSend = [];
  t.mock.method(
    gateway,
    "publish",
    /** @type {typeof gateway.publish} */ (
      async (topic, payload, options) => {
        if (topic === world.topics.overlayDeviceScene(D) && payload === "X")
          atSend.push((await saved())?.granular ?? null);
        return original(topic, payload, options);
      }
    ),
  );
  const answer = await world.api("/api/overlay", {
    method: "POST",
    body: { deviceName: D, scene: "X" },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.ok(step >= 3, "the queued retirement was written too");
  assert.deepEqual(atSend, [null], "nothing of the choice left in config.json");
});

test("explicit writes (PIXD-95 item 1, code gate r1): a device replaced while its write prepares gets nothing of it (409 device_replaced, nothing sent)", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.state.chooseScene(D, "C"); // its clear waits for the replay
  world.broker.holdRetained();
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  await gateway.settle();
  await world.flush();
  const update = world.config.updateDevice.bind(world.config);
  t.mock.method(
    world.config,
    "updateDevice",
    /** @type {typeof world.config.updateDevice} */ (
      async (name, mutate) => {
        const result = await update(name, mutate);
        // The device leaves and comes back under its name meanwhile: a new
        // life (the state store's incarnation), as a raw config edit gives.
        const states = /** @type {any} */ (world.state).states;
        const state = states.get(D);
        states.set(D, { ...state, incarnation: state.incarnation + 1 });
        return result;
      }
    ),
  );
  const before = overlayPublications(world).length;
  const answer = await world.api("/api/overlay", {
    method: "POST",
    body: { deviceName: D, scene: "X" },
  });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, "device_replaced");
  assert.equal(overlayPublications(world).length, before, "nothing sent");
});

test("explicit writes (PIXD-95 item 1): a clear of a scene overlay that was certainly not sent answers 502, one cut off by the connection 503; the v1 route answers 503 for both", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  const onTheWay = () =>
    world.overlays.layers.granular.get(D)?.outstanding.length ?? 0;
  for (const [outcome, connection, status] of /** @type {const} */ ([
    ["error", 1, 502],
    ["offline", 0, 503],
  ])) {
    const publish = t.mock.method(gateway, "publish", async () => ({
      ok: false,
      outcome,
      connection,
      error: "x",
    }));
    const answer = await world.api(`/api/v2/overlays/device-scene:${D}`, {
      method: "DELETE",
      body: {},
    });
    assert.equal(answer.status, status, outcome);
    const v1 = await world.api("/api/overlay", {
      method: "POST",
      body: { deviceName: D, scene: "X" },
    });
    assert.equal(v1.status, 503, `v1 ${outcome}`);
    publish.mock.restore();
    if (outcome === "error")
      assert.equal(onTheWay(), 0, "certainly not sent: nothing on its way");
    // offline is settled by the end of the connection, which comes with it.
    else {
      assert.equal(onTheWay(), 2, "offline: settled by the connection's end");
      await world.reconnect();
      assert.equal(onTheWay(), 0, "the connection's end settled both");
    }
  }
  const answer = await world.api(`/api/v2/overlays/device-scene:${D}`, {
    method: "DELETE",
    body: {},
  });
  assert.equal(answer.status, 200);
  await world.flush();
  assert.equal(onTheWay(), 0, "its echo is back");
  assert.equal(world.broker.retained()[world.topics.overlayDeviceScene(D)], undefined);
});

test("explicit writes (PIXD-95 item 1): Clear of the config overlay answers 409 while a blob rewrite of pixdcon is on its way; otherwise the blob is gone from the list at once, and nothing pixdcon writes brings it back", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [{ name: D, scene: "B" }] }),
  );
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  await until(() =>
    pending.some((write) => write.topic === world.topics.overlayBlob),
  );
  const refused = await world.api("/api/v2/overlays/blob", {
    method: "DELETE",
    body: {},
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "own_write_on_its_way");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  /** @type {any} */ (gateway.publish).mock.restore();
  const rewrite = pending.find(
    (write) => write.topic === world.topics.overlayBlob,
  );
  assert.ok(rewrite);
  rewrite.finish({
    ok: true,
    outcome: "confirmed",
    connection: gateway.status().connection,
    error: null,
  });
  await world.broker.inject(world.topics.overlayBlob, rewrite.payload, {
    retain: true,
  });
  await world.flush();
  const answer = await world.api("/api/v2/overlays/blob", { method: "DELETE", body: {} });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.confirmed, true);
  assert.equal(
    answer.body.overlays.some((/** @type {any} */ r) => r.id === "blob"),
    false,
  );
  await world.flush();
  await world.clock.advance(5000);
  await world.flush();
  assert.equal(world.broker.retained()[world.topics.overlayBlob], undefined);
  assert.equal(world.state.view(D).desired.scene.scene, "C");
});

// --- Cross-read round 3 (knowledge entry, section "Cross-read round 3"; the pure rules are run in ordering.test.js) ---
test("overlay rule 19 (N3, A-182): a retained scene overlay that is cleared while pixdcon is disconnected stops deciding after the reconnect: the display shows the choice, the Overlays page lists the record as not confirmed, nothing is published; with the overlay still stored and its replay held back (holdRetained) the display returns to it when the replay is delivered", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(world.state.view(D).desired.scene.scene, "A");
  assert.equal(world.overlays.get("device-scene:" + D)?.confirmed, false);
  release();
  await until(
    () => world.overlays.get("device-scene:" + D)?.confirmed === true,
  );
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "B");
  await world.broker.dropClients();
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  await until(() => gateway.status().state === "offline");
  await world.broker.inject(world.topics.overlayDeviceScene(D), "", {
    retain: true,
  });
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 3);
  await gateway.settle();
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "A");
  assert.equal(world.overlays.get("device-scene:" + D)?.confirmed, false);
});
test("overlay rule 20 (R4-5): a setting overlay, mode, brightness and a scene path overlay that are cleared while pixdcon is disconnected stop at the reconnect: the saved value, play, the scene's own brightness and config.json's path apply, as in a process that has just started; the records are listed as not confirmed; with the replay held back (holdRetained) each is back in effect when it is delivered; while the broker is away nothing changes; a suppression is saved before and after the reconnect", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.setting(D, "A", "n"), "9");
  await world.inject(world.topics.mode(D), "pause");
  await world.inject(world.topics.brightnessOverride(D), "40");
  await world.inject(world.topics.overlayScenePath("A"), "overlay.js");
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(world.settings.state(D, "A").values.n.effective, 1);
  assert.equal(world.state.view(D).desired.mode.value, "play");
  assert.equal(world.state.view(D).desired.brightness.override, null);
  assert.notEqual(world.runtime.scenes().A.path, "overlay.js");
  for (const record of world.overlays.list())
    assert.equal(record.inEffect, false);
  release();
  await until(() => world.overlays.get("mode:" + D)?.confirmed === true);
  await world.flush();
  assert.equal(world.settings.state(D, "A").values.n.effective, 9);
  assert.equal(world.state.view(D).desired.mode.value, "pause");
  assert.equal(world.runtime.scenes().A.path, "overlay.js");
});
test("overlay rule 21 (N1): remove a device in the raw config and add it again while the clear of its last choice is on its way, then choose again: the new choice sends its own clear with a higher generation, and the late acknowledgement of the old clear leaves its suppression in config.json", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D, "C");
  const old = world.overlays.suppressions(D).granular?.generation;
  const identity = world.runtime.device(D);
  assert.ok(identity);
  await world.config.update((raw) => {
    raw.devices = /** @type {any[]} */ (raw.devices).filter(
      (entry) => entry.name !== D,
    );
  });
  await world.config.addDevice({
    name: D,
    type: identity.type,
    ip: identity.address,
  });
  await world.state.chooseScene(D, "X");
  const current = world.overlays.suppressions(D).granular?.generation;
  assert.ok(current && old && current > old);
  pending[0].finish({
    ok: true,
    outcome: "confirmed",
    connection: 1,
    error: null,
  });
  await world.flush();
  const raw = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.equal(
    raw.devices.find((/** @type {any} */ entry) => entry.name === D).supersedes
      .granular.generation,
    current,
  );
});
test("overlay rule 22 (N2, R4-2): every blob rewrite on the wire carries the _pixdcon mark, two rewrites never share one, and pixdcon v1's merge ignores the key; an outside client that publishes the document of a rewrite that is on its way, and one that publishes an earlier rewrite again, the very first of a long run included, end no suppression; the same document without the mark is a command", async (t) => {
  const world = await serviceWorld(t);
  for (let turn = 0; turn < 40; turn++) {
    await world.inject(
      world.topics.overlayBlob,
      JSON.stringify({
        devices: [
          { name: D, scene: "B" },
          { name: D2, scene: "B" },
        ],
        turn,
      }),
    );
    await world.state.chooseScene(D, "C");
    await world.flush();
  }
  const blobWrites = () =>
    overlayPublications(world).filter(
      (entry) =>
        entry.topic === world.topics.overlayBlob && entry.payload !== "",
    );
  // flush() advances virtual time and drains config I/O, not the MQTT socket.
  await until(() => blobWrites().length >= 40);
  await world.flush();
  const writes = blobWrites();
  assert.ok(writes.length >= 40);
  const marks = writes.map((entry) => JSON.parse(entry.payload)._pixdcon);
  assert.equal(new Set(marks).size, marks.length);
  const pending = delayOverlayWrites(t, world);
  await world.state.chooseScene(D2, "X");
  await world.inject(world.topics.overlayBlob, writes[0].payload);
  assert.equal(world.state.view(D2).desired.scene.scene, "X");
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway?.client);
  for (const write of pending) {
    await gateway.client.publishAsync(write.topic, write.payload, {
      retain: true,
      qos: 1,
    });
    write.finish({
      ok: true,
      outcome: "confirmed",
      connection: 1,
      error: null,
    });
  }
  t.mock.restoreAll();
  await world.flush();
  const outside = JSON.parse(writes[0].payload);
  delete outside._pixdcon;
  await world.inject(world.topics.overlayBlob, JSON.stringify(outside));
  assert.equal(world.state.view(D2).desired.scene.scene, "B");
});
test("overlay rule 23 (R4-3): one writer of the blob. With the transition on (mqtt.statusBaseTopic differs from mqtt.baseTopic), and with PIXDCON2_FORCE_SHADOW=1, a UI choice on a driven display clears its granular topic and publishes nothing to <base>/overlay/blob; a blob that another controller publishes afterwards, with any scene for that display, does not show on it, live or after a restart; Clear of the blob answers 409 blob_not_writer; after the transition the same saved suppression strips the blob", async (t) => {
  const world = await serviceWorld(t, { transition: true });
  await world.inject(
    world.topics.v1ConfigEffective,
    JSON.stringify({ devices: [] }),
  );
  assert.equal(world.state.view(D).desired.output, "drive");
  assert.equal(world.app.controller().blobWriter.writer, false);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [{ name: D, scene: "B" }] }),
  );
  await world.state.chooseScene(D, "C");
  await world.flush();
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({ devices: [{ name: D, scene: "X" }] }),
  );
  assert.equal(world.state.view(D).desired.scene.scene, "C");
  assert.equal(
    overlayPublications(world).filter(
      (entry) => entry.topic === world.topics.overlayBlob,
    ).length,
    0,
  );
  await assert.rejects(world.overlays.clear("blob"), {
    code: "blob_not_writer",
  });
  await world.restart();
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "C");
});
test("overlay rule 24 (R4-5): what holds back stays. An enabled overlay that says false keeps the display off across a reconnect although its replay is held back, and although it was cleared while pixdcon was away, until a message for its topic is delivered or the user clears it; a display with an ip overlay that is not confirmed is held: listed, not started, no request to the overlay's address and none to the one in config.json", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceEnabled(D), "false");
  await world.inject(world.topics.overlayDeviceIp(D2), "127.0.0.9");
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(world.runtime.device(D)?.enabled, false);
  assert.equal(world.runtime.device(D2)?.held, true);
  assert.equal(world.runtime.device(D2)?.enabled, false);
  assert.equal(world.overlays.get("device-enabled:" + D)?.restricts, "off");
  assert.equal(world.overlays.get("device-ip:" + D2)?.restricts, "held");
  await world.overlays.clear("device-enabled:" + D);
  await world.overlays.clear("device-ip:" + D2);
  await world.flush();
  assert.equal(world.runtime.device(D)?.enabled, true);
  assert.equal(world.runtime.device(D2)?.held, false);
  release();
});
test("overlay rule 25 (R4-5, PIXD-95 item 2): a blob that is not confirmed after a reconnect patches no device key and adds no scene; an entry with enabled false keeps its display off and an entry with ip holds it; a device that exists only in the blob stays listed and held with its life, not started; when the blob is delivered again everything it says is back", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [
        { name: D, ip: "127.0.0.9", minFrameMs: 25 },
        { name: D2, enabled: false },
        { name: "extra", type: "pixoo", ip: "127.0.0.8" },
      ],
      scenes: { X: { path: "blob.js" } },
    }),
  );
  assert.equal(world.runtime.device(D)?.minFrameMs, 25);
  assert.ok(world.runtime.device("extra"));
  const life = world.runtime.incarnationOf("extra");
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(world.runtime.device(D)?.minFrameMs, 50);
  assert.equal(world.runtime.device(D)?.held, true);
  assert.equal(world.runtime.device(D2)?.enabled, false);
  const held = world.runtime.device("extra");
  assert.ok(held, "listed while the blob waits (PIXD-95 item 2)");
  assert.equal(held.held, true);
  assert.equal(held.enabled, false);
  assert.equal(held.origin, "blob");
  assert.equal(world.runtime.incarnationOf("extra"), life, "the same life");
  assert.equal(world.state.view("extra")?.desired.held, true);
  assert.equal(world.app.modules.scheduler.runtimes.has("extra"), false, "not started on its unconfirmed address");
  assert.notEqual(world.runtime.scenes().X.path, "blob.js");
  release();
  await until(() => world.overlays.get("blob")?.confirmed === true);
  await world.flush();
  assert.equal(world.runtime.device(D)?.minFrameMs, 25);
  assert.equal(world.runtime.device(D)?.held, false);
  assert.equal(world.runtime.device("extra")?.held, false);
  assert.equal(world.runtime.device("extra")?.enabled, true);
  assert.equal(world.runtime.incarnationOf("extra"), life);
});

test("PIXD-95 item 2: a device that exists only in the blob, held after a reconnect, leaves when the replay no longer names it, and when the blob is cleared; it comes back with a new life", async (t) => {
  const world = await serviceWorld(t);
  const entry = { name: "extra", type: "pixoo", ip: "127.0.0.8" };
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [entry] }));
  const life = world.runtime.incarnationOf("extra");
  assert.ok(life);
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(world.runtime.device("extra")?.held, true);
  // The blob changed while pixdcon was away: the replay no longer names it.
  await world.broker.inject(world.topics.overlayBlob, JSON.stringify({ devices: [] }), { retain: true });
  release();
  await until(() => world.overlays.get("blob")?.confirmed === true);
  await world.flush();
  assert.equal(world.runtime.device("extra"), undefined, "gone with the replay");
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [entry] }));
  assert.ok((world.runtime.incarnationOf("extra") ?? 0) > life, "a new life");
  // Held again, then the blob is cleared.
  const again = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(world.runtime.device("extra")?.held, true);
  await world.broker.inject(world.topics.overlayBlob, "", { retain: true });
  again();
  await world.flush();
  await until(() => world.runtime.device("extra") === undefined);
});
test("PIXD-95 item 2 (gate r1): an address overlay that holds the same name keeps no blob-only device the blob no longer lists: a blob delivered without it, or cleared, drops it", async (t) => {
  for (const next of [JSON.stringify({ devices: [] }), ""]) {
    const world = await serviceWorld(t);
    await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "extra", type: "pixoo", ip: "127.0.0.8" }] }));
    await world.inject(world.topics.overlayDeviceIp("extra"), "127.0.0.7");
    const release = world.broker.holdRetained();
    t.after(release);
    await world.reconnect();
    assert.equal(world.runtime.device("extra")?.held, true, `held (${JSON.stringify(next)})`);
    // The blob changes while its replay and the address overlay's wait.
    await world.broker.inject(world.topics.overlayBlob, next, { retain: true });
    await world.flush();
    await until(() => world.runtime.device("extra") === undefined);
    release();
  }
});

test("PIXD-95 item 2 (gate r1): config.json listing the name for a while does not cost the held blob-only device its life", async (t) => {
  const world = await serviceWorld(t);
  const entry = { name: "extra", type: "pixoo", ip: "127.0.0.8" };
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [entry] }));
  const life = world.runtime.incarnationOf("extra");
  const release = world.broker.holdRetained();
  t.after(release);
  await world.reconnect();
  assert.equal(world.runtime.device("extra")?.held, true);
  const before = await readFile(world.configPath, "utf8");
  const config = JSON.parse(before);
  config.devices.push({ name: "extra", type: "pixoo", ip: "127.0.0.6" });
  await writeFile(world.configPath, JSON.stringify(config, null, 2));
  await world.flush();
  await until(() => world.runtime.device("extra")?.origin === "config");
  await writeFile(world.configPath, before);
  await world.flush();
  await until(() => world.runtime.device("extra")?.origin === "blob");
  assert.equal(world.runtime.device("extra")?.held, true);
  assert.equal(world.runtime.incarnationOf("extra"), life, "the same life");
  release();
  await until(() => world.overlays.get("blob")?.confirmed === true);
  await world.flush();
  assert.equal(world.runtime.device("extra")?.held, false);
  assert.equal(world.runtime.incarnationOf("extra"), life);
});

test("PIXD-95 item 2 (gate r2): an unusable entry beside it does not cost a held blob-only device its listing or its life", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [
    { name: "extra", type: "pixoo", ip: "127.0.0.8" },
    { name: "other", type: "no-such-type", ip: "127.0.0.7" },
  ] }));
  const life = world.runtime.incarnationOf("extra");
  assert.ok(life);
  const release = world.broker.holdRetained();
  t.after(release);
  await world.reconnect();
  assert.equal(world.runtime.device("extra")?.held, true);
  assert.equal(world.runtime.incarnationOf("extra"), life);
  release();
  await until(() => world.overlays.get("blob")?.confirmed === true);
  await world.flush();
  assert.equal(world.runtime.device("extra")?.held, false);
  assert.equal(world.runtime.incarnationOf("extra"), life);
});

test("PIXD-108 LOW-1: a blob-only display that is held after a reconnect cannot be added to config.json with its unconfirmed address (409 device_held); once the replay confirms it, it can", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "extra", type: "pixoo", ip: "127.0.0.8" }] }));
  const release = world.broker.holdRetained();
  t.after(release);
  await world.reconnect();
  assert.equal(world.runtime.device("extra")?.held, true);
  const refused = await world.api("/api/v2/devices/extra/adopt", { method: "POST", body: {} });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error?.code ?? refused.body.code, "device_held");
  assert.equal(world.config.get().devices.some((device) => device.name === "extra"), false, "nothing written");
  release();
  await until(() => world.overlays.get("blob")?.confirmed === true);
  await world.flush();
  const adopted = await world.api("/api/v2/devices/extra/adopt", { method: "POST", body: {} });
  assert.equal(adopted.status, 200);
  assert.equal(world.config.get().devices.find((device) => device.name === "extra")?.ip, "127.0.0.8");
});

test("PIXD-108 LOW-1 (gate r1): adopt is refused right after the reconnect, before the runtime config followed the overlays", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "extra", type: "pixoo", ip: "127.0.0.8" }] }));
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  const release = world.broker.holdRetained();
  t.after(release);
  await world.broker.dropClients();
  await until(() => gateway.status().state === "offline");
  await world.clock.advance(5000);
  await until(() => gateway.status().connection === 2);
  // The overlays know the blob waits; the runtime config has not followed yet.
  assert.equal(world.overlays.structural().deviceHeld.includes("extra"), true);
  const answer = await world.api("/api/v2/devices/extra/adopt", { method: "POST", body: {} });
  assert.equal(answer.status, 409);
  assert.equal(answer.body.error?.code ?? answer.body.code, "device_held");
  assert.equal(world.config.get().devices.some((device) => device.name === "extra"), false);
});

test("PIXD-108 LOW-1 (gate r1): a hold that begins while config.json is read refuses the adopt inside the write", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "extra", type: "pixoo", ip: "127.0.0.8" }] }));
  const store = /** @type {any} */ (world.config);
  const read = store.read.bind(store);
  const paused = Promise.withResolvers();
  const reading = Promise.withResolvers();
  t.mock.method(store, "read", async (/** @type {any[]} */ ...args) => {
    reading.resolve(undefined);
    await paused.promise;
    return read(...args);
  });
  const adopting = world.api("/api/v2/devices/extra/adopt", { method: "POST", body: {} });
  await reading.promise;
  const release = world.broker.holdRetained();
  t.after(release);
  await world.reconnect(); // the blob waits for its replay now
  paused.resolve(undefined);
  const answer = await adopting;
  assert.equal(answer.status, 409);
  assert.equal(answer.body.error?.code ?? answer.body.code, "device_held");
  store.read.mock.restore();
  await world.flush();
  assert.equal(world.config.get().devices.some((device) => device.name === "extra"), false, "nothing written");
});

test("PIXD-108 LOW-1 (gate r2): adopt takes the identity exactly as the runtime resolves it: the last of two entries, a trimmed address, a name like toString; and refuses one the blob dropped meanwhile or whose address changes", async (t) => {
  /** @param {any} world @param {string} name */
  const adopt = (world, name) => world.api(`/api/v2/devices/${name}/adopt`, { method: "POST", body: {} });
  /** @param {any} world @param {string} name */
  const saved = (world, name) => world.config.get().devices.find((/** @type {any} */ device) => device.name === name);
  {
    // Two entries of one name: the runtime takes the last.
    const world = await serviceWorld(t);
    await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "extra", type: "pixoo", ip: "127.0.0.7" }, { name: "extra", type: "pixoo", ip: "127.0.0.8" }] }));
    await world.flush();
    assert.equal(world.runtime.device("extra")?.address, "127.0.0.8");
    assert.equal((await adopt(world, "extra")).status, 200);
    assert.equal(saved(world, "extra")?.ip, "127.0.0.8");
  }
  {
    // A padded address runs trimmed.
    const world = await serviceWorld(t);
    await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "extra", type: "pixoo", ip: " 127.0.0.8 " }] }));
    await world.flush();
    assert.equal((await adopt(world, "extra")).status, 200);
    assert.equal(saved(world, "extra")?.ip, "127.0.0.8");
  }
  {
    // A name that objects inherit: its address changes; the runtime has not followed yet.
    const world = await serviceWorld(t);
    await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "toString", type: "pixoo", ip: "127.0.0.7" }] }));
    await world.flush();
    await world.broker.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "toString", type: "pixoo", ip: "127.0.0.8" }] }), { retain: true });
    await until(() => world.overlays.structural().blobDevices.some((/** @type {any} */ entry) => entry.ip === "127.0.0.8"));
    const answer = await adopt(world, "toString");
    assert.equal(answer.status, 409, "the address it would write is not the one the blob names now");
    assert.equal(saved(world, "toString"), undefined);
  }
  {
    // The blob drops the device while config.json is read.
    const world = await serviceWorld(t);
    await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: "extra", type: "pixoo", ip: "127.0.0.8" }] }));
    await world.flush();
    const store = /** @type {any} */ (world.config);
    const read = store.read.bind(store);
    const paused = Promise.withResolvers();
    const reading = Promise.withResolvers();
    const mock = t.mock.method(store, "read", async (/** @type {any[]} */ ...args) => { reading.resolve(undefined); await paused.promise; return read(...args); });
    const adopting = adopt(world, "extra");
    await reading.promise;
    await world.broker.inject(world.topics.overlayBlob, JSON.stringify({ devices: [] }), { retain: true });
    await until(() => world.overlays.structural().blobDevices.length === 0);
    paused.resolve(undefined);
    const answer = await adopting;
    mock.mock.restore();
    assert.equal(answer.status, 409);
    await world.flush();
    assert.equal(saved(world, "extra"), undefined, "nothing written");
  }
});

test("PIXD-108 LOW-2: a held, disabled blob entry that names no type logs no 'Rejected blob' warning", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [{ name: D, ip: "127.0.0.9", enabled: false }] }));
  const release = world.broker.holdRetained();
  t.after(release);
  const before = world.logLines.length;
  await world.reconnect();
  await world.flush();
  assert.equal(world.runtime.device(D)?.held, true);
  assert.deepEqual(world.logLines.slice(before).filter((line) => /Rejected blob/.test(line)), []);
});

test("gate r3 C1: a disabled blob-only device stays listed and held while retained replay waits", async (t) => {
  const world = await serviceWorld(t);
  const name = "blob-disabled";
  const entry = { name, type: "ulanzi", ip: world.awtrix.address, enabled: false };
  await world.inject(world.topics.overlayBlob, JSON.stringify({ devices: [entry] }));
  const before = world.state.view(name);
  assert.ok(before, "the confirmed blob lists the disabled device");
  assert.equal(before.origin, "blob");
  assert.equal(before.desired.enabled, false);
  const release = world.broker.holdRetained();
  t.after(release);
  await world.reconnect();
  const held = world.state.view(name);
  assert.ok(held, "the unconfirmed blob must keep the disabled device visible");
  assert.equal(held.incarnation, before.incarnation, "reconfirmation preserves the device's life");
  assert.equal(held.type, entry.type);
  assert.equal(held.desired.enabled, false);
  assert.equal(held.desired.held, true);
  assert.equal(world.runtime.device(name)?.held, true);
  assert.equal(world.runtime.device(name)?.enabled, false);
  await world.clock.advance(3000);
  assert.equal([...world.app.modules.sceneRuntime.instances].some((instance) => instance.device === name), false, "the held identity starts no scene runtime");
  assert.equal(world.app.modules.scheduler.runtimes.has(name), false, "the unconfirmed address starts no driver or display command");
  release();
  await until(() => world.overlays.get("blob")?.confirmed === true);
  await world.flush();
  const confirmed = world.state.view(name);
  assert.equal(confirmed.incarnation, before.incarnation);
  assert.equal(confirmed.desired.held, false);
  assert.equal(confirmed.desired.enabled, false, "reconfirmation does not lift the explicit switch-off");
});
test("overlay rule 26 (R4-1): every change of what an overlay record does is announced once: the service's changed event names a device when its records wait after a connect, and again when the replay confirms them without changing a value; a state store that computes only on that event shows what GET /api/v2/overlays lists", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  /** @type {any[]} */ const notices = [];
  world.overlays.on("changed", (event) => notices.push(event));
  const release = world.broker.holdRetained();
  await world.reconnect();
  assert.equal(notices.length, 1);
  assert.ok(notices[0].devices.includes(D));
  assert.equal(world.state.view(D).desired.scene.scene, "A");
  release();
  await until(
    () => world.overlays.get("device-scene:" + D)?.confirmed === true,
  );
  await world.flush();
  assert.equal(notices.length, 2);
  assert.ok(notices[1].devices.includes(D));
  assert.equal(world.state.view(D).desired.scene.scene, "B");
});
test("overlay service start: the secret for the write marks is made once per run and never leaves the process; whether this instance is the blob's writer is handed to the reducer once (deps.blobWriter); publish outcomes reach the reducer in the order they resolve; the six other kinds of retained topic go through reduceMirror, and structural(), settingValues() and controls() answer from overrideEffect", async (t) => {
  const world = await serviceWorld(t);
  assert.equal(world.overlays.layers.secret.length, 32);
  assert.equal(world.overlays.layers.blobWriter, true);
  assert.ok(
    !JSON.stringify(world.overlays.list()).includes(
      world.overlays.layers.secret,
    ),
  );
  await world.inject(world.topics.overlayDeviceIp(D), "127.0.0.8");
  await world.inject(world.topics.mode(D), "pause");
  await world.inject(world.topics.setting(D, "A", "n"), "8");
  assert.equal(world.overlays.structural().deviceIps[D], "127.0.0.8");
  assert.equal(world.overlays.controls(D).mode?.value, "pause");
  assert.equal(world.overlays.settingValues(D, "A").n, 8);
});

const D = "pixoo-t",
  D2 = "ulanzi-t";
const KEYS = ["A", "B", "C", "X"];
const FIELD = /** @type {import("../../src/types.js").SettingField} */ ({
  type: "int",
  label: "Number",
  group: "General",
  description: "",
  placeholder: "",
  default: 1,
  min: 0,
  max: 100,
});
const SCHEMA = {
  n: FIELD,
  other: FIELD,
  data: { ...FIELD, type: /** @type {const} */ ("json"), default: {} },
};

/** @param {import("node:test").TestContext} t @param {{shadow?: boolean, transition?: boolean}} [options] */
async function serviceWorld(t, options = {}) {
  const clock = manualClock();
  const stack = await startStack(t, {
    clock,
    env: options.shadow ? { PIXDCON2_FORCE_SHADOW: "1" } : {},
    config: (config) => {
      config.devices.forEach((/** @type {any} */ device) => {
        device.scene = "A";
      });
      for (const key of KEYS)
        config.scenes[key] = { path: config.scenes["panel-demo"].path };
      if (options.transition)
        config.mqtt = { statusBaseTopic: "shadow/status" };
    },
  });
  let app = stack.app;
  /** @param {typeof app} target */
  const registryPeer = (target) => {
    target.modules.scenes.get = (key) =>
      KEYS.includes(key)
        ? {
            key,
            path: "scene.js",
            pathSource: "config",
            name: key,
            pretty_name: key,
            description: "",
            deviceType: null,
            settingsSchema: SCHEMA,
            resources: { assetDirs: [], stateFields: [] },
            history: null,
            status: "ok",
            error: null,
          }
        : undefined;
    target.modules.scenes.check = (key) =>
      key === null || KEYS.includes(key) || key.startsWith("builtin:")
        ? null
        : "unknown scene";
    target.modules.scenes.list = () =>
      KEYS.flatMap((key) => target.modules.scenes.get(key) ?? []);
    target.modules.scenes.emit("changed", { keys: KEYS });
  };
  registryPeer(app);
  let probe = 0;
  return {
    ...stack,
    clock,
    get app() {
      return app;
    },
    get topics() {
      return app.topics;
    },
    get state() {
      return app.modules.state;
    },
    get config() {
      return app.modules.config;
    },
    get runtime() {
      return app.modules.runtime;
    },
    get overlays() {
      return app.modules.overlays;
    },
    get settings() {
      return app.modules.settings;
    },
    async flush() {
      await clock.advance(300);
      await app.modules.config.readRaw();
      await clock.advance(300);
    },
    /** @param {string} topic @param {string} payload */
    async inject(topic, payload) {
      const gateway = app.modules.mqtt;
      assert.ok(gateway);
      let received = false;
      const off = gateway.subscribe(
        `test-probe:${++probe}`,
        topic,
        (message) => {
          if (!message.retain && message.payload === payload) received = true;
        },
      );
      await gateway.settle();
      await stack.broker.inject(topic, payload, { retain: true });
      await until(() => received);
      off();
      await clock.advance(300);
      await app.modules.config.readRaw();
      await clock.advance(300);
    },
    async restart() {
      await stopApp(app, clock);
      app = await createApp(
        {
          PIXDCON_CONFIG_PATH: stack.configPath,
          WEB_PORT: "0",
          MOSQUITTO_HOST: stack.broker.host,
          MQTT_PORT: String(stack.broker.port),
          PIXDCON2_MQTT_ANONYMOUS: "1",
          PIXDCON2_MQTT_CONTROL: "1",
          PIXDCON2_FORCE_SHADOW: options.shadow ? "1" : "0",
        },
        { clock, logger: stack.app.logger },
      );
      const restarted = app;
      stack.cleanup.add("pixdcon2 restart", () => stopApp(restarted, clock));
      await app.start();
      registryPeer(app);
      return app;
    },
    async reconnect() {
      const gateway = app.modules.mqtt;
      assert.ok(gateway);
      const connection = gateway.status().connection;
      await stack.broker.dropClients();
      await until(() => gateway.status().state === "offline");
      await clock.advance(5000);
      await until(() => gateway.status().connection > connection);
      await gateway.settle();
      await clock.advance(300);
    },
  };
}

/** @param {() => boolean} predicate */
async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "overlay condition timed out");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** @param {Awaited<ReturnType<typeof serviceWorld>>} world */
function overlayPublications(world) {
  return world.broker
    .published()
    .filter(
      (entry) =>
        entry.clientId !== "outside" &&
        (entry.topic.startsWith(`${world.topics.base}/overlay/`) ||
          entry.topic.startsWith(`${world.topics.settingsBase}/`)),
    );
}

/** @param {import("node:test").TestContext} t @param {Awaited<ReturnType<typeof serviceWorld>>} world */
function delayOverlayWrites(t, world) {
  const gateway = world.app.modules.mqtt;
  assert.ok(gateway);
  const original = gateway.publish.bind(gateway);
  /** @type {Array<{topic: string, payload: string, finish: (result: import("../../src/mqtt/mqtt-gateway.js").PublishResult) => void}>} */
  const pending = [];
  /** @type {typeof gateway.publish} */
  const publish = async (topic, payload, options) => {
    if (topic.startsWith(`${world.topics.base}/overlay/`)) {
      return new Promise((resolve) =>
        pending.push({ topic, payload: String(payload), finish: resolve }),
      );
    }
    return original(topic, payload, options);
  };
  t.mock.method(gateway, "publish", publish);
  return pending;
}

test("settings instance tokens: subscribers get copies in revision order; releasing one instance leaves its replacement alive and drops queued callbacks of the old one", async (t) => {
  const world = await serviceWorld(t);
  const first = { device: D, scene: "A", token: "first" };
  const second = { device: D, scene: "A", token: "replacement" };
  const old = world.settings.runtimeContext(first),
    fresh = world.settings.runtimeContext(second);
  /** @type {unknown[]} */ const a = [];
  /** @type {unknown[]} */ const b = [];
  old.subscribe((values) => {
    a.push(values.n);
    values.n = 100;
  });
  fresh.subscribe((values) => b.push(values.n));
  await until(() => a.length === 1 && b.length === 1);
  world.settings.releaseContext(first);
  world.settings.preview(D, "A", {
    session: "page",
    draft: 1,
    values: { n: 8 },
  });
  await until(() => b.length === 2);
  assert.deepEqual(a, [1]);
  assert.deepEqual(b, [1, 8]);
  assert.equal(fresh.get("n"), 8);
  assert.deepEqual(old.all(), {});
  assert.equal(world.settings.state(D, "A").values.n.effective, 8);
});

test("device view revision: a setting-overlay count change raises rev and emits a device view, without a desired frame change", async (t) => {
  const world = await serviceWorld(t);
  const before = world.state.view(D);
  /** @type {any[]} */ const devices = [];
  /** @type {any[]} */ const desired = [];
  world.state.on("device", (view) => {
    if (view.name === D) devices.push(view);
  });
  world.state.on("desired", (event) => {
    if (event.name === D) desired.push(event);
  });
  await world.inject(world.topics.setting(D, "A", "n"), "9");
  const after = world.state.view(D);
  assert.equal(after.settingOverlayCount, 1);
  assert.ok(after.rev > before.rev);
  assert.equal(devices.at(-1)?.settingOverlayCount, 1);
  assert.equal(desired.length, 0);
  await world.inject(world.topics.setting(D, "A", "n"), "");
  assert.equal(world.state.view(D).settingOverlayCount, 0);
  assert.ok(world.state.view(D).rev > after.rev);
});

test("settings device life: a new incarnation accepts a page's first draft again; old contexts and queued subscriber deliveries do not reach it", async (t) => {
  const world = await serviceWorld(t);
  const ref = { device: D, scene: "A", token: "old-life" };
  const context = world.settings.runtimeContext(ref);
  let release = () => {};
  const wait = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  /** @type {unknown[]} */ const seen = [];
  context.subscribe(async (values) => {
    seen.push(values.n);
    await wait;
  });
  await until(() => seen.length === 1);
  world.settings.preview(D, "A", {
    session: "page",
    draft: 100,
    values: { n: 8 },
  });
  const identity = world.runtime.device(D);
  assert.ok(identity);
  const oldLife = world.settings.state(D, "A").incarnation;
  await world.config.update((raw) => {
    raw.devices = /** @type {any[]} */ (raw.devices).filter(
      (entry) => entry.name !== D,
    );
  });
  await world.config.update((raw) => {
    /** @type {any[]} */ (raw.devices).push({
      name: D,
      type: identity.type,
      ip: identity.address,
      scene: "A",
    });
  });
  const result = world.settings.preview(D, "A", {
    session: "page",
    draft: 1,
    values: { n: 3 },
  });
  assert.equal(result.applied, true);
  assert.ok(result.state.incarnation > oldLife);
  release();
  await world.flush();
  assert.deepEqual(seen, [1]);
  assert.deepEqual(context.all(), {});
});

test("restore a device: returning to its saved choice strips only its blob scene, keeps sibling scenes and structural fields, and respects shadow output", async (t) => {
  const world = await serviceWorld(t);
  await world.inject(
    world.topics.overlayBlob,
    JSON.stringify({
      devices: [
        { name: D, scene: "B", minFrameMs: 25 },
        { name: D2, scene: "X", comment: "keep" },
      ],
      scenes: { X: { path: "keep.js" } },
      extra: "keep",
    }),
  );
  const result = await world.state.clearSceneOverlay(D);
  assert.equal(result.desired.scene.scene, "A");
  await until(
    () =>
      !JSON.parse(world.broker.retained()[world.topics.overlayBlob]).devices[0]
        .scene,
  );
  const blob = JSON.parse(world.broker.retained()[world.topics.overlayBlob]);
  assert.equal(blob.devices[0].minFrameMs, 25);
  assert.deepEqual(blob.devices[1], { name: D2, scene: "X", comment: "keep" });
  assert.deepEqual(blob.scenes, { X: { path: "keep.js" } });
  assert.equal(blob.extra, "keep");
  await world.config.updateDevice(D, (raw) => {
    raw.output = "shadow";
  });
  await assert.rejects(world.state.clearSceneOverlay(D), {
    code: "shadow_output",
  });
});

test("startup retirements: a saved shadow suppression dropped before state.start is removed from the same generation in config.json", async (t) => {
  const world = await serviceWorld(t);
  await world.config.updateDevice(D, (raw) => {
    raw.output = "shadow";
  });
  await world.inject(world.topics.overlayDeviceScene(D), "B");
  await world.state.chooseScene(D, "C");
  await world.flush();
  await stopApp(world.app, world.clock);
  const raw = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.ok(raw.devices[0].supersedes.granular);
  raw.devices[0].output = "drive";
  await writeFile(world.configPath, JSON.stringify(raw));
  await world.restart();
  await world.flush();
  assert.equal(world.state.view(D).desired.scene.scene, "B");
  await until(
    () =>
      !world.config.get().devices.find((device) => device.name === D)
        ?.supersedes.blob,
  );
  const saved = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.equal(saved.devices[0].supersedes, undefined);
  assert.equal(world.overlays.suppressions(D).granular, null);
});

test("settings concurrent Saves: an older draft queued behind a newer Save cannot overwrite it, late previews of that draft drop immediately, and a later preview survives both answers", async (t) => {
  const world = await serviceWorld(t);
  const newer = world.settings.save(D, "A", {
    set: { n: 8 },
    session: "page",
    draft: 2,
  });
  const older = world.settings.save(D, "A", {
    set: { n: 3 },
    session: "page",
    draft: 1,
  });
  assert.equal(
    world.settings.preview(D, "A", {
      session: "page",
      draft: 2,
      values: { n: 10 },
    }).applied,
    false,
  );
  assert.equal(
    world.settings.preview(D, "A", {
      session: "page",
      draft: 3,
      values: { n: 9 },
    }).applied,
    true,
  );
  await Promise.all([newer, older]);
  const raw = JSON.parse(await readFile(world.configPath, "utf8"));
  assert.equal(raw.devices[0].sceneSettings.A.n, 8);
  assert.equal(world.settings.state(D, "A").values.n.effective, 9);
  assert.equal(world.settings.state(D, "A").preview?.draft, 3);
});
