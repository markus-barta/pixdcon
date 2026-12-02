/**
 * The frames page (web/frames.html + web/frames/frames.js, PIXD-136): it is
 * served next to the device app, and every API call it makes is a route the
 * frames API declares, with the method the route takes. The page's own
 * listeners (click, submit, input) and its 5 s poll only call these routes
 * and redraw from the answer.
 *
 * Owner: frames worker.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HttpServer } from "../../src/api/http-server.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";

const webRoot = resolve(fileURLToPath(new URL("../../web", import.meta.url)));
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** Routes the frames API declares, without starting it. */
function declared() {
  const server = new HttpServer({ port: 0, webRoot, logger: quiet, position: () => "e-0" });
  registerFrameRoutes(server, /** @type {any} */ ({ clients: {} }));
  return server.routes().map(({ method, path }) => ({
    method,
    regex: new RegExp(`^${path.split("/").map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.]/g, "\\."))).join("/")}$`),
  }));
}

test("frames page: every call(method, path) of the page is a declared frames route with that method", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const calls = [...source.matchAll(/call\("([A-Z]+)",\s*(?:`([^`]+)`|"([^"]+)")/g)].map(([, method, template, plain]) => ({
    method,
    // ${…} parts are names: any one segment
    path: (template ?? plain).replace(/\$\{[^}]+\}/g, "x"),
  }));
  assert.ok(calls.length >= 8, `found ${calls.length} calls`);
  const routes = declared();
  for (const { method, path } of calls)
    assert.ok(
      routes.some((route) => route.method === method && route.regex.test(path)),
      `${method} ${path} is a frames route`,
    );
  // Pictures the page shows.
  for (const path of ["/api/v2/frames/clients/x/preview.png", "/api/v2/frames/clients/x/wedge.png", "/api/v2/frames/photos/x.jpg"])
    assert.ok(routes.some((route) => route.method === "GET" && route.regex.test(path)), path);
});

test("frames page: frames.html and its module are served beside the device app", async (t) => {
  const server = new HttpServer({ port: 0, host: "127.0.0.1", webRoot, logger: quiet, position: () => "e-0" });
  const { port } = await server.start();
  t.after(() => server.stop());
  const html = await fetch(`http://127.0.0.1:${port}/frames.html`);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /<script type="module" src="\/frames\/frames\.js">/);
  const module = await fetch(`http://127.0.0.1:${port}/frames/frames.js`);
  assert.equal(module.status, 200);
  assert.match(module.headers.get("content-type") ?? "", /javascript/);
  const index = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  assert.match(index, /href="\/frames\.html"/, "the main navigation links the frames page");
});
