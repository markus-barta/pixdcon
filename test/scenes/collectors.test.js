/**
 * The ping and RPC collectors in lib/collectors/, which scenes/pixoo/health.js
 * imports. Ported from v1's lifecycle tests (PIXD-135); the telemetry and
 * preview tests of v1's runtime went with v1.
 */

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { start as startPing } from "../../lib/collectors/ping-collector.js";
import { start as startRpc } from "../../lib/collectors/rpc-collector.js";

const logger = { info() {}, debug() {}, warn() {} };
const flush = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("RPC polling has one request per lane and stops without late state updates", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const requests = [];
  t.mock.method(globalThis, "fetch", (_url, options) => {
    const result = deferred();
    requests.push({ ...result, signal: options.signal });
    return result.promise;
  });
  const state = { wifi: { shelly: { online: false } }, services: { web: { alive: false } }, heatChain: {} };
  const collector = startRpc({
    wifi: [{ label: "shelly", type: "shelly-gen2-rpc", rpcUrl: "http://device.invalid", rssiField: "wifi.rssi" }],
    services: [{ label: "web", type: "http", url: "http://service.invalid" }], rpcIntervalMs: 10,
  }, state, logger);
  t.after(() => collector.stop());
  t.mock.timers.tick(100);
  assert.equal(requests.length, 2);
  collector.stop();
  assert.ok(requests.every((request) => request.signal.aborted));
  for (const request of requests) request.resolve({ ok: true, async json() { return { wifi: { rssi: -47 } }; } });
  await flush();
  assert.deepEqual(state.wifi.shelly, { online: false });
  assert.deepEqual(state.services.web, { alive: false });
});

test("RPC timeout remains active during JSON decoding", async (t) => {
  const timeout = new AbortController();
  const reading = deferred();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  t.mock.method(globalThis, "fetch", async (_url, options) => ({
    ok: true,
    json() {
      reading.resolve();
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    },
  }));
  const state = { wifi: { shelly: { online: true } }, services: {}, heatChain: {} };
  const collector = startRpc({
    wifi: [{ label: "shelly", type: "shelly-gen2-rpc", rpcUrl: "http://device.invalid", rssiField: "wifi.rssi" }],
    services: [], rpcIntervalMs: 60_000,
  }, state, logger);
  t.after(() => collector.stop());
  await reading.promise;
  timeout.abort(new Error("body deadline"));
  await flush();
  assert.equal(state.wifi.shelly.online, false);
});

test("RPC liveness probes release response bodies", async (t) => {
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => ({
    ok: false, status: 401, body: { async cancel() { cancelled = true; } },
  }));
  const state = { wifi: {}, services: { web: {} }, heatChain: {} };
  const collector = startRpc({ wifi: [], services: [{ label: "web", type: "http", url: "http://service.invalid" }], rpcIntervalMs: 60_000 }, state, logger);
  t.after(() => collector.stop());
  await flush();
  assert.equal(cancelled, true);
  assert.equal(state.services.web.alive, true);
});

test("ping uses literal argv, skips overlapping sweeps, and aborts on stop", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const calls = [];
  const execMock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls.push({ command, args, options, callback });
  });
  syncBuiltinESMExports();
  t.after(() => { execMock.mock.restore(); syncBuiltinESMExports(); });
  const ip = "device.invalid; echo SHOULD_NOT_EXECUTE";
  const state = { wifi: { host: { online: false } } };
  const collector = startPing({ wifi: [{ type: "ping", label: "host", ip }], pingIntervalMs: 10 }, state, logger);
  t.after(() => collector.stop());
  t.mock.timers.tick(100);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "ping");
  assert.equal(calls[0].args.at(-1), ip);
  collector.stop();
  assert.equal(calls[0].options.signal.aborted, true);
  calls[0].callback(null, "time=1.2 ms");
  await flush();
  assert.deepEqual(state.wifi.host, { online: false });
});

test("collector configuration errors are logged, not unhandled rejections", async (t) => {
  const warnings = [];
  const log = { ...logger, warn(message) { warnings.push(message); } };
  const ping = startPing({ pingIntervalMs: 60_000 }, {}, log);
  const rpc = startRpc({ services: [], rpcIntervalMs: 60_000 }, {}, log);
  t.after(() => { ping.stop(); rpc.stop(); });
  await flush();
  assert.equal(warnings.length, 2);
});
