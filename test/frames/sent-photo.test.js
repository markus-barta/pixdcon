/** PIXD-174: one photo sent to one OpenPaper frame. The real service, routes, store and sharp; doubles only of the
 * album, the panel renderer and the frame. Every picture is synthetic. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { copyFile, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { MIN_RESEARCH_MEMORY } from "../../src/frames/render-guard.js";
import { decodeSent, DELETE_RETRY_MS, DRAFT_MS, MAX_DRAFTS, MAX_SENT_BYTES, MAX_SENT_PIXELS, SENT_POLICY, SENT_SIDE, takenDay } from "../../src/frames/sent-photos.js";
import { renderSpectra } from "../../src/frames/spectra.js";
import { waitFor } from "../helpers/harness.js";
import { stack } from "../helpers/openpaper-stack.js";

const page = "/api/v2/frames/clients/paper";
/** @typedef {Awaited<ReturnType<typeof stack>>} Stack */

/** Left half red, right half blue. @param {number} [width] @param {number} [height] */
const picture = (width = 60, height = 40) =>
  sharp({ create: { width, height, channels: 3, background: "#d02020" } }).composite([
    { input: { create: { width: Math.ceil(width / 2), height, channels: 3, background: "#2040d0" } }, left: Math.floor(width / 2), top: 0 },
  ]);
const jpeg = async () => picture().jpeg().toBuffer();

/** @param {Stack} s @param {Buffer} [bytes] @returns {Promise<string>} the draft's id */
async function draft(s, bytes) {
  const r = await s.upload(bytes ?? (await jpeg()));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.guid;
}
/** @param {Stack} s @param {string|null} photo */
async function choose(s, photo) {
  const r = await s.call("POST", `${page}/next`, { photo });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.next;
}
/** Upload and send. @param {Stack} s */
async function send(s) {
  const guid = await draft(s);
  await choose(s, guid);
  return guid;
}
/** @param {Stack} s */
const files = async (s) => (await readdir(join(s.dir, "sent")).catch(() => [])).sort();
/** @param {Stack} s */
const view = async (s) => (await s.call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "paper");
/** The files settle after the answer. @param {Stack} s @param {string[]} guids */
const keeps = async (s, guids) => {
  const wanted = guids.map((guid) => `${guid}.jpg`).sort();
  await Promise.all(s.frames().sent.deleting);
  assert.deepEqual(await files(s), wanted);
  assert.deepEqual((s.frames().clients.get("paper").sent ?? []).map((p) => p.guid).sort(), [...guids].sort());
};
/** @param {() => Promise<boolean>} check */
async function until(check) {
  for (const end = Date.now() + 2000; !(await check()); await new Promise((resolve) => setImmediate(resolve)))
    assert.ok(Date.now() < end, "in two seconds");
}
/** The frame wakes by its timer when it is due. @param {Stack} s @param {object} [options] */
async function timer(s, options = {}) {
  await s.clock.advance(Math.max(0, Number(s.frames().clients.get("paper").nextFetchAt) - s.clock.now()));
  return s.device.wake(options);
}
/** A frame on photo a, no night. @param {import("node:test").TestContext} t @param {Record<string, unknown>} [settings]
 * @param {Partial<import("../../src/frames/sent-photos.js").SentPolicy>} [policy] */
async function shown(t, settings = {}, policy = {}) {
  const s = await stack(t, undefined, undefined, true, policy);
  await s.patch({ interval_min: 30, night: null, ...settings });
  await s.device.wake();
  return s;
}

// --- the upload ----------------------------------------------------------------------------------------------

for (const [format, encode] of /** @type {const} */ ([
  ["jpeg", () => picture().withMetadata({ orientation: 6 }).jpeg().toBuffer()],
  ["png", () => picture().withMetadata({ orientation: 6 }).png().toBuffer()],
  ["webp", () => picture().withMetadata({ orientation: 6 }).webp({ lossless: true }).toBuffer()],
]))
  test(`sent photo: a ${format} is kept as an upright JPEG of its own, readable by its owner alone`, async (t) => {
    const s = await stack(t);
    const r = await s.upload(await encode());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.guid, /^sent-[0-9a-f]{32}$/);
    assert.deepEqual([r.body.width, r.body.height], [40, 60], "turned as the EXIF orientation says");
    assert.deepEqual(await files(s), [`${r.body.guid}.jpg`]);
    const file = join(s.dir, "sent", `${r.body.guid}.jpg`);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(s.dir, "sent"))).mode & 0o777, 0o700);
    const kept = sharp(await readFile(file));
    const meta = await kept.metadata();
    assert.deepEqual([meta.format, meta.width, meta.height, meta.orientation], ["jpeg", 40, 60, undefined]);
    // Orientation 6: the left side of the stored pixels is the top of the upright picture.
    const { data } = await kept.raw().toBuffer({ resolveWithObject: true });
    const at = (/** @type {number} */ x, /** @type {number} */ y) => [...data.subarray((y * 40 + x) * 3, (y * 40 + x) * 3 + 3)];
    assert.ok(at(20, 10)[0] > 150 && at(20, 10)[2] < 90, `red on top: ${at(20, 10)}`);
    assert.ok(at(20, 50)[2] > 150 && at(20, 50)[0] < 90, `blue below: ${at(20, 50)}`);
  });

test("sent photo: EXIF, GPS, XMP and the colour profile are gone; a Display P3 red stays red, transparency becomes white", async (t) => {
  const s = await stack(t);
  const input = await picture().withExif({
    IFD0: { Copyright: "SECRET-OWNER", ImageDescription: "SECRET-TEXT" },
    IFD3: { GPSLatitudeRef: "N", GPSLatitude: "1/1 2/1 3/1", GPSLongitudeRef: "E", GPSLongitude: "4/1 5/1 6/1" },
  }).withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="SECRET-XMP"/></rdf:RDF></x:xmpmeta>')
    .withIccProfile("p3").jpeg({ quality: 100 }).toBuffer();
  const before = await sharp(input).metadata();
  assert.ok(before.exif && before.xmp && before.icc, "the synthetic picture carries all three");
  assert.ok(input.includes("SECRET-OWNER") && input.includes("SECRET-XMP"));
  const guid = await draft(s, input);
  const bytes = await readFile(join(s.dir, "sent", `${guid}.jpg`));
  const meta = await sharp(bytes).metadata();
  assert.deepEqual([meta.exif, meta.xmp, meta.icc, meta.iptc], [undefined, undefined, undefined, undefined]);
  for (const word of ["SECRET", "Exif", "GPS", "adobe"]) assert.ok(!bytes.includes(word), word);
  // The pixels were converted from the profile, not relabelled.
  const red = await sharp(bytes).extract({ left: 5, top: 5, width: 1, height: 1 }).raw().toBuffer();
  const want = await sharp(input).extract({ left: 5, top: 5, width: 1, height: 1 }).toColourspace("srgb").raw().toBuffer();
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(red[i] - want[i]) <= 6, `${[...red]} for ${[...want]}`);

  const clear = await draft(s, await sharp({ create: { width: 30, height: 30, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer());
  const pixel = await sharp(join(s.dir, "sent", `${clear}.jpg`)).extract({ left: 9, top: 9, width: 1, height: 1 }).raw().toBuffer();
  assert.ok([...pixel].every((v) => v > 250), `white: ${[...pixel]}`);
});

test("sent photo: a large picture is kept at the size a frame can use, a small one as it is", async (t) => {
  const s = await stack(t);
  const large = await s.upload(await picture(5000, 2500).jpeg().toBuffer());
  assert.deepEqual([large.body.width, large.body.height], [SENT_SIDE, SENT_SIDE / 2]);
  const small = await s.upload(await picture(9, 7).png().toBuffer());
  assert.deepEqual([small.body.width, small.body.height], [9, 7]);
});

test("sent photo: broken, disguised and foreign files are refused by what they are, and leave nothing behind", async (t) => {
  const s = await stack(t);
  const good = await picture(400, 300).jpeg({ quality: 90 }).toBuffer();
  const png = await picture(400, 300).png().toBuffer();
  const webp = await picture(400, 300).webp({ quality: 90 }).toBuffer();
  const ftyp = (/** @type {string} */ brand) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), randomBytes(64)]);
  /** @type {Array<[string, Buffer, number, string, RegExp]>} */
  const refused = [
    ["empty", Buffer.alloc(0), 415, "unsupported_photo", /JPEG, PNG or WebP/],
    ["text", Buffer.from("hello, I am holiday.jpg"), 415, "unsupported_photo", /JPEG, PNG or WebP/],
    ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>'), 415, "unsupported_photo", /JPEG, PNG or WebP/],
    ["HTML", Buffer.from("<!doctype html><script>1</script>"), 415, "unsupported_photo", /JPEG, PNG or WebP/],
    ["PDF", Buffer.from("%PDF-1.7\n1 0 obj"), 415, "unsupported_photo", /JPEG, PNG or WebP/],
    ["GIF", await picture().gif().toBuffer(), 415, "unsupported_photo", /JPEG, PNG or WebP/],
    ["TIFF", await picture().tiff().toBuffer(), 415, "unsupported_photo", /JPEG, PNG or WebP/],
    ["HEIC", ftyp("heic"), 415, "unsupported_photo", /HEIC.*JPEG/],
    ["AVIF", await picture().avif().toBuffer(), 415, "unsupported_photo", /JPEG/],
    ["only a JPEG's first bytes", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(500)]), 422, "broken_photo", /damaged/],
    ["an SVG behind a JPEG's first bytes", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("<svg/>")]), 422, "broken_photo", /damaged/],
    ["half a JPEG", good.subarray(0, Math.floor(good.length / 2)), 422, "broken_photo", /damaged/],
    ["half a PNG", png.subarray(0, Math.floor(png.length / 2)), 422, "broken_photo", /damaged/],
    ["half a WebP", webp.subarray(0, Math.floor(webp.length / 2)), 422, "broken_photo", /damaged/],
  ];
  for (const [what, bytes, status, code, message] of refused) {
    const r = await s.upload(bytes);
    assert.deepEqual([r.status, r.body.code], [status, code], what);
    assert.match(r.body.error, message, what);
    assert.ok(!JSON.stringify(r.body).includes(s.dir), `${what}: no path in the answer`);
  }
  assert.deepEqual(await files(s), []);
  assert.equal(s.frames().clients.get("paper").sent, undefined);
  // The type says JPEG, the bytes are a PNG: what they are counts.
  assert.equal((await s.upload(png)).status, 201);
});

test("sent photo: the size limits hold before a pixel is decoded, whatever the length header says", async (t) => {
  const s = await stack(t);
  // A PNG of one colour is a few hundred kB however large it is; the last is under the pixel limit with 16 bit RGBA.
  const wide = await sharp({ create: { width: 10_400, height: 5_001, channels: 3, background: "#fff" }, limitInputPixels: false }).png().toBuffer();
  assert.ok(10_400 * 5_001 > MAX_SENT_PIXELS && wide.length < 2_000_000);
  // The header is enough to refuse it: the rest of the file is not even there.
  for (const bytes of [wide, wide.subarray(0, 20_000)]) {
    const r = await s.upload(bytes);
    assert.deepEqual([r.status, r.body.code], [413, "photo_too_large"]);
    assert.match(r.body.error, /52 megapixels/);
  }
  const deep = await sharp({ create: { width: 7_000, height: 5_000, channels: 4, background: "#ffff" } }).toColourspace("rgb16").png().toBuffer();
  assert.equal((await sharp(deep).metadata()).depth, "ushort");
  const refused = await s.upload(deep);
  assert.deepEqual([refused.status, refused.body.code], [413, "photo_too_large"]);
  assert.match(refused.body.error, /memory.*16 bits per colour/);
  assert.doesNotMatch(refused.body.error, /megapixels/, "35 megapixels are not more than 52");

  const chunk = Buffer.alloc(1024 * 1024);
  let given = 0;
  const streamed = await s.upload(new ReadableStream({
    pull(controller) {
      if (given++ > MAX_SENT_BYTES / chunk.length) controller.close();
      else controller.enqueue(given === 1 ? Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), chunk]) : chunk);
    },
  }));
  assert.deepEqual([streamed.status, streamed.body.code], [413, "photo_too_large"], "no length header at all");
  const declared = await s.upload(Buffer.alloc(MAX_SENT_BYTES + 1));
  assert.deepEqual([declared.status, declared.body.code], [413, "photo_too_large"]);
  assert.match(declared.body.error, /32 MB/);
  assert.deepEqual(await files(s), []);
  await draft(s); // and the next one goes through
});

test("sent photo: the route takes octets alone (what a form or a plain cross-site request can send is refused), for an OpenPaper that exists", async (t) => {
  const s = await stack(t);
  const bytes = await jpeg();
  for (const type of ["image/jpeg", "text/plain", "multipart/form-data; boundary=x", "application/x-www-form-urlencoded", "application/json", ""]) {
    const r = await s.upload(bytes, { "Content-Type": type });
    assert.deepEqual([r.status, r.body.code], [415, "unsupported_media_type"], type);
  }
  // Every other write still needs JSON.
  const other = await fetch(`${s.base()}${page}/next`, { method: "POST", body: "{}", headers: { "Content-Type": "application/octet-stream" } });
  assert.equal(other.status, 415);
  assert.equal((await s.upload(bytes, {}, "nobody")).status, 404);
  assert.equal((await s.upload(bytes, {}, "..%2Fx")).status, 404);
  const { clients } = s.frames();
  clients.requestPairing("wall", "t".repeat(24), { type: "inkplate", code: "123456" });
  clients.acceptPairing("wall", "123456");
  const wrong = await s.upload(bytes, {}, "wall");
  assert.deepEqual([wrong.status, wrong.body.code], [409, "wrong_type"]);
  assert.deepEqual(await files(s), []);
});

test("sent photo: one upload at a time; too little memory and an upload that stops say so, and free the place", async (t) => {
  const s = await stack(t);
  const { sent } = s.frames();
  const decode = s.render.sentPhoto;
  let asked = 0;
  s.render.sentPhoto = async (...args) => (asked++, decode(...args));
  sent.memory = async () => MIN_RESEARCH_MEMORY - 1;
  // Asked before the body is taken: what it would be is not even looked at.
  for (const bytes of [await jpeg(), Buffer.from("no photo at all")]) {
    const low = await s.upload(bytes);
    assert.deepEqual([low.status, low.body.code], [503, "upload_busy"]);
    assert.match(low.body.error, /memory.*Try again shortly/);
  }
  assert.equal(asked, 0);
  // And again when the renderer gets to it.
  const left = [MIN_RESEARCH_MEMORY, MIN_RESEARCH_MEMORY - 1];
  sent.memory = async () => left.shift() ?? 0;
  const late = await s.upload(await jpeg());
  assert.deepEqual([late.status, late.body.code, asked], [503, "upload_busy", 1]);
  sent.memory = async () => MIN_RESEARCH_MEMORY;
  // A renderer without room, or one that died, says nothing about the photo.
  for (const code of ["POOL_UNAVAILABLE", "RENDER_WORKER_FAILED", "RENDER_TIMEOUT"]) {
    s.render.sentPhoto = async () => { throw Object.assign(new Error("synthetic"), { code }); };
    const full = await s.upload(await jpeg());
    assert.deepEqual([full.status, full.body.code], [503, "upload_busy"], code);
    assert.match(full.body.error, /Try again shortly/);
  }
  s.render.sentPhoto = decode;
  assert.deepEqual(await files(s), []);
  s.logs.length = 0;

  const url = new URL(s.base());
  const socket = connect(Number(url.port), url.hostname);
  socket.on("error", () => {});
  socket.write(`POST ${page}/photos HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\nabc`);
  await waitFor(() => sent.receiving);
  // What comes goes to a file of its owner alone, not into memory.
  await until(async () => {
    const [name] = await files(s);
    return !!name && (await stat(join(s.dir, "sent", name))).size === 3;
  });
  const [part] = await files(s);
  assert.match(part, /^sent-[0-9a-f]{32}\.upload$/);
  assert.equal((await stat(join(s.dir, "sent", part))).mode & 0o777, 0o600);
  const busy = await s.upload(await jpeg());
  assert.deepEqual([busy.status, busy.body.code], [503, "upload_busy"]);
  socket.destroy();
  await until(async () => !sent.receiving && !(await files(s)).length);
  await draft(s);
  assert.ok(!s.logs.some((line) => /failed/.test(line)), "an upload that stops is no server error");
});

test("sent photo: a disk that refuses the file is said, nothing half-written stays and nothing is recorded", async (t) => {
  const s = await stack(t);
  await writeFile(join(s.dir, "sent"), "in the way");
  const r = await s.upload(await jpeg());
  assert.deepEqual([r.status, r.body.code], [500, "storage_failed"]);
  assert.ok(!JSON.stringify(r.body).includes(s.dir));
  assert.equal(s.frames().clients.get("paper").sent, undefined);
  assert.equal(s.frames().sent.receiving, false);
});

// --- on the frame --------------------------------------------------------------------------------------------

for (const order of ["date", "random"])
  test(`sent photo: shown at the next fetch, for one interval; then the album goes on where it was (${order})`, async (t) => {
    // The same frame without a sent photo says what the album would have shown.
    const plain = await shown(t, { order });
    const s = await shown(t, { order });
    s.frames().clients.get("paper").playlist = structuredClone(plain.frames().clients.get("paper").playlist);
    /** @type {string[]} */
    const wanted = [];
    for (let i = 0; i < 9; i++) {
      await timer(plain);
      wanted.push(String(plain.current()?.guid));
    }
    const rounds = () => {
      const { seed, seeds, order, rounds, handed, at } = s.frames().clients.get("paper").playlist;
      return structuredClone({ seed, seeds, order, rounds, handed, at });
    };
    /** @type {string[]} */
    const seen = [];
    for (let i = 0; i < 9; i++) {
      if (i === 1 || i === 4 || i === 5) {
        const before = rounds();
        const guid = await send(s);
        assert.equal((await timer(s)).status, 200);
        assert.equal(s.current()?.guid, guid, "at the next fetch");
        assert.deepEqual(rounds(), before, "the rounds stand still");
      }
      assert.equal((await timer(s)).status, 200);
      seen.push(String(s.current()?.guid));
    }
    assert.deepEqual(seen, wanted);
  });

test("sent photo: the action goes from waiting to sent to confirmed, once, as any chosen photo", async (t) => {
  const s = await shown(t);
  const guid = await draft(s);
  const next = await choose(s, guid);
  assert.deepEqual([next.guid, next.sent, next.index, next.taken], [guid, true, 0, ""]);
  const last = async () => {
    const { kind, status } = (await view(s)).pictureActions.at(-1);
    return [kind, status];
  };
  assert.deepEqual(await last(), ["Sent photo", "pending"]);
  assert.equal((await view(s)).sent[0].state, "waiting");
  await timer(s);
  assert.deepEqual(await last(), ["Sent photo", "sent"]);
  assert.equal((await view(s)).sent[0].state, "showing");
  const draws = s.device.draws;
  await s.device.wake({ wake: "motion" });
  assert.deepEqual(await last(), ["Sent photo", "delivered"]);
  assert.equal(s.device.draws, draws, "one draw for one photo");
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  assert.equal((await view(s)).sent[0].state, "past");
});

test("sent photo: nothing changes for the frame until it is sent, whatever the page does with the draft", async (t) => {
  const s = await shown(t, { fit: "smart" });
  await s.call("POST", `${page}/test-mode`, { enabled: true });
  await s.device.wake();
  const before = await view(s);
  const until = s.frames().clients.get("paper").testMode?.until;
  await s.clock.advance(60_000);
  const guid = await draft(s);
  const crop = await s.call("GET", `${page}/crops/${guid}`);
  assert.equal(crop.status, 200, JSON.stringify(crop.body));
  const { source, aspect, image } = crop.body;
  assert.deepEqual(image, { width: 60, height: 40 });
  const rect = { left: 10, top: 0, width: 30, height: 40 };
  assert.equal((await s.call("PUT", `${page}/crops/${guid}`, { source, aspect, crop: rect })).status, 200);
  assert.equal((await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "vivid" })).status, 200);
  assert.equal((await s.call("GET", `${page}/preview.png?photo=${guid}`)).status, 200);
  const after = await view(s);
  assert.deepEqual(after.pictureActions, before.pictureActions);
  assert.equal(s.frames().clients.get("paper").testMode?.until, until, "test mode is not extended");
  assert.equal(after.sent[0].state, "draft");
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.current()?.guid, "a");

  // Sent, it comes with its own crop and look, and from then on an edit is a change of the picture.
  /** @type {Array<{file: string, options: Record<string, any>}>} */
  const asked = [];
  const { renderSpectra: render } = s.render;
  s.render.renderSpectra = async (file, options) => (asked.push({ file, options }), render(file, options));
  await s.frames().openpaper.jobs.clear();
  await choose(s, guid);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, guid);
  const mine = asked.findLast((one) => one.file.endsWith(`${guid}.jpg`));
  assert.deepEqual([mine?.options.look, mine?.options.crop, mine?.options.number, mine?.options.taken], ["vivid", rect, "", ""]);
  await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "natural" });
  assert.equal((await view(s)).pictureActions.at(-1).kind, "Settings: look");
});

test("sent photo: in no list, no number, no other frame and no Inkplate; its preview, crop and look are its frame's alone", async (t) => {
  const s = await shown(t);
  const { clients } = s.frames();
  await s.call("POST", "/api/v2/frames/openpaper", { name: "other", room: "" });
  clients.requestPairing("wall", "t".repeat(24), { type: "inkplate", code: "123456" });
  clients.acceptPairing("wall", "123456");
  const guid = await send(s);
  await timer(s);
  assert.equal(s.current()?.guid, guid);
  const overview = (await s.call("GET", "/api/v2/frames")).body;
  assert.equal(overview.album.photos, 4);
  assert.ok(!overview.album.recent.some((/** @type {any} */ p) => p.guid === guid));
  assert.ok(!(await s.frames().availablePhotos("paper")).some((p) => p.guid === guid));
  assert.ok(!s.frames().openpaper.numbering().some((p) => p.guid === guid));
  for (const name of ["other", "wall"]) {
    const other = `/api/v2/frames/clients/${name}`;
    assert.equal((await s.call("POST", `${other}/next`, { photo: guid })).status, 404, name);
    assert.equal((await s.call("GET", `${other}/preview.png?photo=${guid}`)).status, 404, name);
    assert.equal((await s.call("GET", `${other}/crops/${guid}`)).status, 404, name);
    assert.equal((await s.call("DELETE", `${other}/photos/${guid}`)).status, 404, name);
  }
  assert.equal((await s.call("PATCH", `/api/v2/frames/clients/other/photos/${guid}/look`, { look: "vivid" })).status, 404);
  assert.equal(overview.clients.find((/** @type {any} */ c) => c.name === "other").sent.length, 0);
  // "#n" and "n/m" count the album; a comparison and the test card keep the number they had.
  await s.patch({ number: "x/y", date: "month" });
  const number = (/** @type {string} */ id) => /** @type {any} */ (s.frames().openpaper.options("paper", id)).number;
  assert.deepEqual([number(guid), number("a"), number("test-card")], ["", "1/4", "0/4"]);
});

test("sent photo: Next and Previous step off it into the album, before and after it is shown", async (t) => {
  const s = await shown(t);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  const step = async (/** @type {1|-1} */ n) => (await s.call("POST", `${page}/next`, { step: n })).body.next.guid;
  const guid = await send(s);
  assert.equal(await step(1), "c", "waiting: on from the album photo that is up");
  await choose(s, guid);
  assert.equal(await step(-1), "b", "waiting: back to it");
  await choose(s, guid);
  await timer(s);
  assert.equal(s.current()?.guid, guid);
  assert.equal(await step(1), "c", "shown: the next of the album");
  await choose(s, null);
  assert.equal(await step(-1), "b", "shown: the album photo before it");
  assert.equal(await step(-1), "a", "and on from there");
  await timer(s);
  assert.equal(s.current()?.guid, "a");
  // The frame's own button steps on too.
  await send(s);
  await timer(s);
  await s.clock.advance(60_000);
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "b");
});

test("sent photo: paused it stays, also across a restart; after Resume the album goes on", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  const draws = s.device.draws;
  await s.call("POST", `${page}/commands`, { name: "pause" });
  for (let i = 0; i < 3; i++) assert.equal((await timer(s)).status, 304);
  await s.restart();
  for (let i = 0; i < 2; i++) assert.equal((await timer(s)).status, 304);
  assert.equal(s.current()?.guid, guid);
  assert.equal(s.device.draws, draws, "no flash while paused");
  await s.call("POST", `${page}/commands`, { name: "resume" });
  assert.equal((await timer(s)).status, 200);
  assert.equal(s.current()?.guid, "b");
  // Sent while paused, it comes and stays.
  await s.call("POST", `${page}/commands`, { name: "pause" });
  const second = await send(s);
  await timer(s);
  await timer(s);
  assert.equal(s.current()?.guid, second);
});

test("sent photo: a restart keeps a draft, a waiting one and a shown one, with crop, look and place in the album", async (t) => {
  const s = await shown(t, { fit: "smart" });
  const guid = await draft(s);
  await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "vivid" });
  const opened = (await s.call("GET", `${page}/crops/${guid}`)).body;
  const rect = { left: 7, top: 4, width: 27, height: 36 };
  assert.notDeepEqual(opened.crop, rect);
  const put = await s.call("PUT", `${page}/crops/${guid}`, { source: opened.source, aspect: opened.aspect, crop: rect });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const crop = async () => {
    const { crop, rule } = (await s.call("GET", `${page}/crops/${guid}`)).body;
    return { crop, rule };
  };
  const saved = await crop();
  assert.deepEqual(saved.crop, rect);
  await s.restart();
  assert.deepEqual(await crop(), saved);
  assert.equal((await view(s)).sent[0].state, "draft");
  await choose(s, guid);
  await s.restart();
  assert.equal((await view(s)).sent[0].state, "waiting");
  assert.equal((await timer(s)).status, 200);
  await s.restart();
  assert.equal(s.current()?.guid, guid);
  assert.deepEqual(s.current()?.place, { guid: "a", taken: "2026-01-01" });
  assert.equal(s.frames().clients.get("paper").photoLooks?.[guid], "vivid");
  assert.deepEqual(await crop(), saved);
  assert.equal((await s.device.wake({ wake: "motion" })).status, 304);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  await keeps(s, [guid]);
});

test("sent photo: a new one replaces one that waits, also between a wake's two requests; the older file goes when nothing names it", async (t) => {
  const s = await shown(t);
  const first = await send(s);
  const second = await draft(s);
  await keeps(s, [first, second]);
  await choose(s, second);
  await keeps(s, [second]);
  const actions = (await view(s)).pictureActions.slice(-2);
  assert.deepEqual(actions.map((/** @type {any} */ a) => a.status), ["cancelled", "pending"]);
  // The probe was offered the second; before the real request a third is sent.
  let third = "";
  await timer(s, { between: async () => {
    third = await send(s);
  } });
  assert.equal(s.current()?.guid, third);
  await keeps(s, [second, third]); // the wake began with the second: its file stays for as long as the wake is the last
  await s.clock.advance(120_000);
  await s.device.wake({ wake: "motion" });
  await keeps(s, [third]);

  // Offered but not confirmed: the body was lost. The file stays while the wake can ask for it again.
  const fourth = await send(s);
  await timer(s, { failDownload: true });
  assert.equal(s.current()?.guid, fourth);
  const fifth = await send(s);
  await keeps(s, [third, fourth, fifth]); // the panel's before the wake, the wake's offer, the one to come
  await s.clock.advance(60_000);
  await s.device.wake({ wake: "reset" });
  assert.equal(s.current()?.guid, fifth);
  await s.clock.advance(120_000);
  await s.device.wake({ wake: "motion" });
  await keeps(s, [fifth]);
  await timer(s);
  await timer(s);
  assert.equal(s.current()?.guid, "c", "a and then b, c: five photos did not move the album");
  await keeps(s, [fifth]);
});

test("sent photo: Remove takes a waiting one back; a shown one leaves at the next fetch and the album goes on", async (t) => {
  const s = await shown(t);
  const waiting = await send(s);
  const gone = await s.call("DELETE", `${page}/photos/${waiting}`);
  assert.deepEqual([gone.status, gone.body], [200, { ok: true }]);
  await keeps(s, []);
  const { clients } = s.frames();
  assert.equal(clients.get("paper").playlist.next, null);
  assert.equal((await view(s)).pictureActions.at(-1).status, "cancelled");
  assert.equal((await s.call("DELETE", `${page}/photos/${waiting}`)).status, 404);
  assert.equal((await s.call("GET", `/api/v2/frames/photos/${waiting}.jpg`)).status, 404);
  await s.device.wake({ wake: "motion" });
  assert.equal(s.current()?.guid, "a", "nothing came of it");

  await s.patch({ fit: "smart" });
  const guid = await send(s);
  const { source, aspect } = (await s.call("GET", `${page}/crops/${guid}`)).body;
  await s.call("PUT", `${page}/crops/${guid}`, { source, aspect, crop: { left: 0, top: 0, width: 30, height: 40 } });
  await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "vivid" });
  await timer(s);
  assert.equal(s.current()?.guid, guid);
  await s.call("POST", `${page}/commands`, { name: "pause" });
  assert.equal((await s.call("DELETE", `${page}/photos/${guid}`)).status, 200);
  await keeps(s, []);
  const c = clients.get("paper");
  assert.ok(!JSON.stringify([c.photoLooks, c.crops, c.decodeFailures, s.frames().faces]).includes(guid), "nothing set for it stays");
  await waitFor(() => ![...s.frames().openpaper.cache.entries.values()].some((row) => row.guid === guid));
  assert.equal((await timer(s)).status, 200, "also while paused, as for a hidden photo");
  assert.equal(s.current()?.guid, "b");
});

test("sent photo: Remove while its delivery is being saved never sends its bytes", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  const store = s.frames().clients;
  const save = store.save.bind(store);
  store.save = async () => {
    await save();
    if (store.get("paper").current?.guid !== guid) return;
    store.save = save;
    s.frames().sent.remove("paper", guid);
  };
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  await keeps(s, []);
});

test("sent photo: Remove during a comparison of it ends the comparison", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  assert.equal((await s.call("POST", `${page}/comparison-card`)).status, 200);
  assert.equal(s.frames().clients.get("paper").comparisonPhoto, guid);
  await s.call("DELETE", `${page}/photos/${guid}`);
  assert.equal(s.frames().clients.get("paper").testCard, false);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
});

test("sent photo: the album photo before it may be hidden or leave the album meanwhile; the next one still follows", async (t) => {
  const s = await shown(t);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  await send(s);
  await timer(s);
  s.photos.splice(1, 1);
  await timer(s);
  assert.equal(s.current()?.guid, "c");
  await send(s);
  await timer(s);
  s.frames().clients.hide("paper", "C", "device");
  await timer(s);
  assert.equal(s.current()?.guid, "d");
});

test("sent photo: a frame without an album shows it, keeps it, and never loses its picture", async (t) => {
  const s = await stack(t);
  s.album.setSource(null);
  await s.patch({ interval_min: 30, night: null });
  const guid = await send(s);
  assert.equal((await s.device.wake()).status, 200);
  assert.equal(s.current()?.guid, guid);
  const { draws } = s.device;
  for (const wake of ["motion", "button", "timer", "timer"]) {
    assert.equal((await timer(s, { wake })).status, 304, wake);
    assert.equal(s.current()?.guid, guid);
  }
  assert.equal(s.device.draws, draws);
  assert.equal(s.device.sleep, 1800, "no short retry for what will not come");
  // Even a frame that lost its picture gets the photo again.
  s.device.error();
  assert.equal((await timer(s, { wake: "reset" })).status, 200);
  assert.equal(s.current()?.guid, guid);
  await s.call("DELETE", `${page}/photos/${guid}`);
  assert.equal((await timer(s)).status, 304, "removed: the panel keeps what it has");
  s.album.setSource("x");
  assert.equal((await timer(s)).status, 200);
  assert.equal(s.current()?.guid, "a");
});

test("sent photo: match orientation and a full decode-failure list do not hold back a photo that was asked for; three failed decodes of it do", async (t) => {
  const s = await shown(t, { match_orientation: true });
  const guid = await draft(s, await picture(80, 20).jpeg().toBuffer());
  await choose(s, guid);
  await timer(s);
  assert.equal(s.current()?.guid, guid, "a landscape photo on a portrait frame");
  // Broken before it is chosen: the choice starts its render at once.
  const second = await draft(s);
  s.render.bad.add(join(s.dir, "sent", `${second}.jpg`));
  await choose(s, second);
  for (let i = 0; i < 6 && s.current()?.guid === guid; i++) await timer(s);
  assert.equal(s.current()?.guid, "b", "the frame goes on");
  // It says so, nothing waits for it any more, and it cannot be chosen again.
  const after = await view(s);
  assert.equal(after.sent.find((/** @type {any} */ p) => p.guid === second).state, "broken");
  const { kind, status } = after.pictureActions.at(-1);
  assert.deepEqual([kind, status], ["Sent photo", "cancelled"]);
  assert.equal(s.frames().clients.get("paper").playlist.next, null);
  const again = await s.call("POST", `${page}/next`, { photo: second });
  assert.deepEqual([again.status, again.body.code], [422, "broken_photo"]);
  assert.match(again.body.error, /cannot read this photo.*Send it again/);
  const line = s.logs.find((one) => one.includes("3 failed decodes")) ?? "";
  assert.match(line, /sent again/);
  assert.doesNotMatch(line, /album sync/);
  // A photo that is gone is no photo "of the album" either.
  const gone = await s.call("POST", `${page}/next`, { photo: `sent-${"0".repeat(32)}` });
  assert.deepEqual([gone.status, gone.body.code], [404, "unknown_photo"]);
  assert.doesNotMatch(gone.body.error, /album/);
});

/** An album sync ends, and what the service does about it is done. @param {Stack} s */
async function synced(s) {
  const op = s.frames().openpaper;
  const after = op.synced.bind(op);
  /** @type {Promise<void>|undefined} */
  let work;
  op.synced = () => (work = after());
  s.album.mirrored();
  op.synced = after;
  assert.ok(work, "the service passes the sync on");
  await work;
  await waitFor(() => !op.jobs.pending.size);
}
/** Its file cannot be read from here on: not by the renderer, and with `gone` by nobody.
 * @param {Stack} s @param {string} guid @param {boolean} [gone] @returns {Promise<string>} the file */
async function unreadable(s, guid, gone = false) {
  const file = join(s.dir, "sent", `${guid}.jpg`);
  if (gone) {
    await unlink(file);
    await mkdir(file);
  }
  s.render.unread.add(file);
  return file;
}

test("sent photo: three wakes that cannot decode it take it back, counted once per wake; looking ahead, previews and syncs count nothing (PIXD-178)", async (t) => {
  const s = await shown(t);
  const guid = await draft(s);
  s.render.bad.add(join(s.dir, "sent", `${guid}.jpg`));
  await choose(s, guid);
  const count = () => s.frames().clients.get("paper").decodeFailures?.[guid]?.count ?? 0;
  for (let i = 0; i < 4; i++) {
    assert.notEqual((await s.call("GET", `${page}/preview.png?photo=${guid}`)).status, 200);
    await synced(s);
  }
  assert.equal(count(), 0);
  for (const wakes of [1, 2]) {
    assert.equal((await timer(s)).status, 304);
    assert.deepEqual([s.current()?.guid, count()], ["a", wakes]);
    assert.equal((await view(s)).sent[0].state, "waiting");
    await synced(s);
  }
  assert.equal((await timer(s)).status, 200);
  assert.deepEqual([s.current()?.guid, count()], ["b", 3]);
  assert.equal((await view(s)).sent[0].state, "broken");
  assert.equal(s.frames().clients.get("paper").playlist.next, null);
});

test("sent photo: one whose file cannot be read is passed by after three wakes and never taken back; no sync downloads anything for it, and one that can read it brings it (PIXD-178)", async (t) => {
  const s = await shown(t);
  const guid = await draft(s);
  await unreadable(s, guid, true);
  await choose(s, guid);
  const op = s.frames().openpaper;
  const client = () => s.frames().clients.get("paper");
  for (let i = 0; i < 2; i++) {
    assert.equal((await timer(s)).status, 304);
    assert.equal(s.current()?.guid, "a");
    await synced(s);
  }
  assert.equal((await timer(s)).status, 200, "the third passes it by");
  assert.equal(s.current()?.guid, "b", "the album goes on where it was");
  assert.deepEqual([client().playlist.next, client().decodeFailures?.[guid], (await view(s)).sent[0].state], [guid, undefined, "waiting"]);
  // A sync reads it again itself: still not there, so no wake is spent on it, and it is not the album's to repair.
  await synced(s);
  assert.equal(op.passedBy("paper").has(guid), true);
  assert.equal((await timer(s)).status, 200);
  assert.equal(s.current()?.guid, "c");
  await s.call("GET", `${page}/crops/${guid}`);
  assert.deepEqual(s.album.rechecks, [], "nobody asks the album's sync to replace it");
  assert.equal((await s.call("POST", `${page}/next`, { photo: guid })).body.code, "photo_unreadable");

  // On the disk it is fine and only the renderer could not read it: the next sync finds that out.
  const second = await draft(s);
  const file = await unreadable(s, second);
  await choose(s, second);
  for (let i = 0; i < 3; i++) await timer(s);
  assert.deepEqual([s.current()?.guid, client().playlist.next], ["d", second]);
  s.render.unread.delete(file);
  await timer(s);
  assert.equal(s.current()?.guid, "a", "nothing tells before a sync");
  await synced(s);
  assert.equal((await timer(s)).status, 200);
  assert.deepEqual([s.current()?.guid, client().playlist.next], [second, null]);
  await timer(s);
  assert.equal(s.current()?.guid, "b", "and the album goes on again");
});

test("sent photo: on the frame and unreadable it gives way after three wakes; paused it stays; with nothing readable at all it stays in the running (PIXD-178)", async (t) => {
  const s = await shown(t, { interval_min: 60 });
  const guid = await send(s);
  await timer(s);
  assert.equal(s.current()?.guid, guid);
  const file = await unreadable(s, guid);
  // Paused, a new setting needs a render that cannot be had: the picture stays, however often it wakes.
  await s.call("POST", `${page}/commands`, { name: "pause" });
  await s.patch({ saturation: 1.3 });
  for (let i = 0; i < 5; i++) assert.equal((await timer(s)).status, 304);
  assert.equal(s.current()?.guid, guid);
  assert.equal(s.frames().openpaper.passedBy("paper").has(guid), true);
  await s.call("POST", `${page}/commands`, { name: "resume" });
  assert.equal((await timer(s)).status, 200);
  assert.equal(s.current()?.guid, "b");

  // Nothing can be read, neither its file nor the album's: no wake ends in an error, and it is still what comes next.
  s.render.unread.delete(file);
  const next = await draft(s);
  const nextFile = await unreadable(s, next);
  for (const photo of s.photos) s.render.unread.add(photo.file);
  await s.frames().openpaper.jobs.clear();
  await s.patch({ saturation: 1.2 }); // the one on the panel needs its file again too
  await choose(s, next);
  const passed = () => s.frames().openpaper.passedBy("paper").size;
  for (let i = 0; i < 40 && passed() < 5; i++) {
    assert.equal((await timer(s)).status, 304);
    assert.ok(s.device.sleep >= 60 && s.device.sleep <= 3600);
  }
  assert.deepEqual([passed(), s.current()?.guid], [5, "b"]);
  s.render.unread.delete(nextFile);
  for (let i = 0; i < 2 && s.current()?.guid !== next; i++) await timer(s);
  assert.equal(s.current()?.guid, next, "no sync needed: it is in the running again");

  // Without an album there is nothing to pass it by for, and no sync that would bring it back.
  s.album.setSource(null);
  const last = await draft(s);
  const lastFile = await unreadable(s, last);
  await choose(s, last);
  for (let i = 0; i < 5; i++) assert.equal((await timer(s)).status, 304);
  assert.equal(s.current()?.guid, next);
  s.render.unread.delete(lastFile);
  assert.equal((await timer(s)).status, 200);
  assert.equal(s.current()?.guid, last);
});

test("sent photo: a comparison of it is shown, and ends when its file cannot be read in three wakes (PIXD-178)", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  assert.equal((await s.call("POST", `${page}/comparison-card`)).status, 200);
  assert.equal((await s.device.wake()).status, 200, "the comparison is another picture");
  const client = () => s.frames().clients.get("paper");
  assert.deepEqual([client().testCard, client().comparisonPhoto, s.current()?.guid], [true, guid, guid]);
  await unreadable(s, guid);
  await s.patch({ saturation: 1.3 });
  for (let i = 0; i < 2; i++) {
    assert.equal((await timer(s)).status, 304);
    assert.equal(client().testCard, true);
  }
  assert.equal((await timer(s)).status, 200);
  assert.deepEqual([client().testCard, client().comparisonPhoto, s.current()?.guid], [false, null, "b"]);
});

test("sent photo: a file pixdcon cannot read is not called a damaged photo, neither of an upload nor of a copy (PIXD-178)", async (t) => {
  const s = await shown(t);
  await assert.rejects(decodeSent(join(s.dir, "nowhere")), { code: "PHOTO_READ_FAILED" });
  const whole = await picture(400, 300).jpeg().toBuffer();
  const half = join(s.dir, "half.jpg");
  await writeFile(half, whole.subarray(0, whole.length / 2));
  await assert.rejects(decodeSent(half), { code: "PHOTO_DECODE_FAILED" });
  const decode = s.render.sentPhoto;
  for (const code of ["PHOTO_READ_FAILED", "PHOTO_PREPARE_FAILED"]) {
    s.render.sentPhoto = async () => { throw Object.assign(new Error("synthetic"), { code }); };
    const r = await s.upload(whole);
    assert.deepEqual([r.status, r.body.code], [503, "upload_busy"], code);
  }
  s.render.sentPhoto = decode;
  const guid = await send(s);
  await unreadable(s, guid, true);
  const copy = await s.call("POST", `${page}/photos/${guid}/copy`);
  assert.deepEqual([copy.status, copy.body.code], [503, "photo_unreadable"]);
  assert.match(copy.body.error, /cannot be read right now/);
});

test("sent photo: it has no caption, so a caption setting is no part of its picture and no change of it", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  await s.device.wake({ wake: "motion" });
  await s.call("POST", `${page}/commands`, { name: "pause" });
  await s.call("POST", `${page}/test-mode`, { enabled: true });
  assert.equal((await s.device.wake()).status, 304);
  const op = s.frames().openpaper;
  const client = s.frames().clients.get("paper");
  const before = { key: op.key("paper", guid), actions: structuredClone(client.pictureActions), until: client.testMode?.until, draws: s.device.draws };
  await s.clock.advance(60_000);
  for (const settings of [
    { caption_font: "classic" }, { caption_font: "small" }, { caption_edge: "none" }, { caption_inset: 80 },
    { date: "off" }, { date: "day" }, { number: "x/y" }, { number: "off", date: "month", caption_edge: "ring" },
  ]) {
    const album = op.key("paper", "a");
    const r = await s.patch(settings);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const what = JSON.stringify(settings);
    assert.notEqual(op.key("paper", "a"), album, `${what}: an album photo has a caption`);
    assert.equal(op.key("paper", guid), before.key, what);
    assert.deepEqual(client.pictureActions, before.actions, what);
    assert.equal(client.testMode?.until, before.until, `${what}: test mode is not extended`);
  }
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.draws, before.draws, "no flash for a caption nobody sees");
  // A setting that does change it still counts.
  await s.patch({ saturation: 1.3, date: "off" });
  assert.notEqual(op.key("paper", guid), before.key);
  assert.equal(client.pictureActions?.at(-1)?.kind, "Settings: saturation, date");
  // A comparison of it has labels, in the caption's letters.
  assert.equal((await s.call("POST", `${page}/comparison-card`)).status, 200);
  assert.equal(client.comparisonPhoto, guid);
  const labels = op.request("paper", guid, true).key;
  await s.patch({ caption_edge: "none" });
  assert.notEqual(op.request("paper", guid, true).key, labels);
  assert.equal(client.pictureActions?.at(-1)?.kind, "Settings: caption_edge");
});

test("sent photo: a caption setting stays a change while an album photo is what comes next", async (t) => {
  const s = await shown(t);
  await send(s);
  await timer(s);
  await choose(s, "c");
  await s.patch({ caption_edge: "none" });
  assert.equal(s.frames().clients.get("paper").pictureActions?.at(-1)?.kind, "Settings: caption_edge");
});

test("sent photo: Use again is a new draft with the look and the crop; what is changed on it leaves the frame's photo alone", async (t) => {
  const s = await shown(t, { fit: "smart" });
  const guid = await draft(s);
  const { source, aspect } = (await s.call("GET", `${page}/crops/${guid}`)).body;
  const rect = { left: 7, top: 4, width: 27, height: 36 };
  await s.call("PUT", `${page}/crops/${guid}`, { source, aspect, crop: rect });
  await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "vivid" });
  await choose(s, guid);
  await timer(s);
  await s.device.wake({ wake: "motion" });
  const { draws } = s.device;
  const op = s.frames().openpaper;
  const before = { key: op.key("paper", guid), actions: (await view(s)).pictureActions };

  const copy = await s.call("POST", `${page}/photos/${guid}/copy`);
  assert.equal(copy.status, 201, JSON.stringify(copy.body));
  assert.match(copy.body.guid, /^sent-[0-9a-f]{32}$/);
  assert.notEqual(copy.body.guid, guid);
  assert.deepEqual([copy.body.width, copy.body.height], [60, 40]);
  assert.deepEqual([copy.body.look, copy.body.cropped], ["vivid", true], "what it starts with is in the answer");
  await keeps(s, [guid, copy.body.guid]);
  assert.deepEqual(await readFile(join(s.dir, "sent", `${copy.body.guid}.jpg`)), await readFile(join(s.dir, "sent", `${guid}.jpg`)));
  assert.equal((await stat(join(s.dir, "sent", `${copy.body.guid}.jpg`))).mode & 0o777, 0o600);
  const opened = (await s.call("GET", `${page}/crops/${copy.body.guid}`)).body;
  assert.deepEqual(opened.crop, rect);
  assert.equal((await view(s)).photoLooks[copy.body.guid], "vivid");

  // Edited, closed again: the frame's photo has its own look and crop, and nothing was changed for the frame.
  await s.call("PATCH", `${page}/photos/${copy.body.guid}/look`, { look: "natural" });
  await s.call("PUT", `${page}/crops/${copy.body.guid}`, { source: opened.source, aspect: opened.aspect, crop: null });
  assert.equal((await view(s)).photoLooks[guid], "vivid");
  assert.deepEqual((await s.call("GET", `${page}/crops/${guid}`)).body.crop, rect);
  assert.equal(op.key("paper", guid), before.key);
  assert.deepEqual((await view(s)).pictureActions, before.actions);
  assert.deepEqual((await s.call("DELETE", `${page}/photos/${copy.body.guid}/draft`)).body, { ok: true, discarded: true });
  await keeps(s, [guid]);
  assert.equal((await s.device.wake({ wake: "motion" })).status, 304);
  assert.equal(s.device.draws, draws);

  // Removed while it is copied: there is no copy of it either.
  assert.equal((await s.call("POST", `${page}/photos/sent-${"0".repeat(32)}/copy`)).status, 404);
  const { clients, sent } = s.frames();
  const copying = sent.again("paper", guid);
  const removed = sent.remove("paper", guid);
  await assert.rejects(copying, { code: "unknown_photo" });
  await removed;
  await keeps(s, []);
  assert.deepEqual(clients.get("paper").crops, {});
});

test("sent photo: what was chosen last is the newest, whenever it was uploaded", async (t) => {
  const s = await shown(t);
  const older = await draft(s);
  await s.clock.advance(1000);
  const newer = await draft(s);
  await choose(s, newer);
  await timer(s);
  await choose(s, older);
  assert.deepEqual((await view(s)).sent.map((/** @type {any} */ p) => [p.guid, p.state]), [[older, "waiting"], [newer, "showing"]]);
  await timer(s);
  for (let i = 0; i < 3; i++) await timer(s);
  await keeps(s, [older]);
});

// --- what a page lets go of ----------------------------------------------------------------------------------

test("sent photo: closing the page discards a photo that was never chosen, and only that, whatever the page believes", async (t) => {
  const s = await shown(t);
  const discard = async (/** @type {string} */ guid) => (await s.call("DELETE", `${page}/photos/${guid}/draft`)).body;
  const guid = await draft(s);
  assert.deepEqual(await discard(guid), { ok: true, discarded: true });
  await keeps(s, []);
  assert.deepEqual(await discard(guid), { ok: true, discarded: false }, "gone already is no error");

  // Chosen by another page, or by this one when the answer got lost: it waits, is shown and is past, and stays.
  const kept = await send(s);
  const { pictureActions } = await view(s);
  assert.deepEqual(await discard(kept), { ok: true, discarded: false });
  assert.deepEqual((await view(s)).pictureActions, pictureActions);
  await timer(s);
  assert.equal(s.current()?.guid, kept);
  assert.deepEqual(await discard(kept), { ok: true, discarded: false });
  await timer(s);
  assert.deepEqual(await discard(kept), { ok: true, discarded: false });
  await keeps(s, [kept]);
  // Another frame's is not this one's to discard.
  await s.call("POST", "/api/v2/frames/openpaper", { name: "other", room: "" });
  const theirs = (await s.upload(await jpeg(), {}, "other")).body.guid;
  assert.deepEqual(await discard(theirs), { ok: true, discarded: false });
  assert.equal(s.frames().clients.get("other").sent?.length, 1);
});

test("sent photo: an upload whose page is gone when it is ready is let go of", async (t) => {
  const s = await shown(t);
  const decode = s.render.sentPhoto;
  /** @type {() => void} */
  let go = () => {};
  const held = new Promise((resolve) => { go = () => resolve(undefined); });
  let decoding = false;
  s.render.sentPhoto = async (...args) => {
    decoding = true;
    await held;
    return decode(...args);
  };
  const body = await jpeg();
  const url = new URL(s.base());
  const socket = connect(Number(url.port), url.hostname);
  socket.on("error", () => {});
  socket.write(`POST ${page}/photos HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n`);
  socket.write(body);
  await waitFor(() => decoding);
  const { sent, clients } = s.frames();
  let added = 0;
  const add = clients.addSent.bind(clients);
  clients.addSent = (...args) => (added++, add(...args));
  socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  go();
  await waitFor(() => added === 1 && !sent.receiving && !clients.get("paper").sent?.length);
  await keeps(s, []);
});

test("sent photo: a few pages may each have a draft open; the oldest gives way", async (t) => {
  const s = await shown(t);
  const kept = await send(s);
  const drafts = [];
  for (let i = 0; i <= MAX_DRAFTS; i++) {
    drafts.push(await draft(s));
    await s.clock.advance(1000);
  }
  await keeps(s, [kept, ...drafts.slice(1)]);
});

test("sent photo: a draft goes after a day although no frame ever fetches, also when pixdcon started in between", async (t) => {
  const s = await stack(t);
  await draft(s);
  await s.clock.advance(DRAFT_MS / 2);
  const second = await draft(s);
  await s.restart();
  await s.clock.advance(DRAFT_MS / 2);
  await keeps(s, [second]);
  await s.clock.advance(DRAFT_MS / 2);
  await keeps(s, []);
  assert.deepEqual((await s.disk()).clients.paper.sent, []);
});

test("sent photo: once removed it is seen no more, from no cache and by nobody who still waits for its preview", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  const { openpaper, renders } = s.frames();
  const small = (/** @type {string} */ key) => `/api/v2/frames/renders/${key}.webp`;
  const mine = openpaper.key("paper", guid);
  const first = await s.call("GET", small(mine));
  assert.deepEqual([first.status, first.headers.get("cache-control")], [200, "private, no-store"]);
  assert.equal((await s.call("GET", small(mine))).headers.get("cache-control"), "private, no-store", "from memory too");
  assert.match(String((await s.call("GET", small(openpaper.key("paper", "a")))).headers.get("cache-control")), /immutable/);
  for (const path of [`${page}/preview.png`, `${page}/preview.png?photo=${guid}`])
    assert.equal((await s.call("GET", path)).headers.get("cache-control"), "private, no-store", path);
  assert.equal((await s.call("GET", `${page}/preview.png?photo=a`)).headers.get("cache-control"), "no-cache");

  // Two previews and a thumbnail on their way while it is removed.
  const { spectraPreview, thumbnail } = s.render;
  let held = 0;
  /** @type {() => void} */
  let go = () => {};
  const gate = new Promise((resolve) => { go = () => resolve(undefined); });
  s.render.spectraPreview = async (...args) => (held++, await gate, spectraPreview(...args));
  s.render.thumbnail = async () => (held++, await gate, thumbnail());
  const waiting = [
    s.call("GET", `${small(mine)}?turn=90`),
    s.call("GET", `${page}/preview.png?photo=${guid}`),
    s.call("GET", `/api/v2/frames/photos/${guid}.jpg`),
  ];
  await waitFor(() => held === 3);
  assert.equal((await s.call("DELETE", `${page}/photos/${guid}`)).status, 200);
  go();
  assert.deepEqual((await Promise.all(waiting)).map((r) => r.status), [404, 404, 404]);
  assert.equal((await s.call("GET", small(mine))).status, 404);
  // (A small picture is kept under its render's key, its turn and the crop the cache holds that render in: PIXD-219 round 3.)
  assert.deepEqual([...renders.derived.keys()], [`${openpaper.key("paper", "a")}/0/${openpaper.cache.entries.get(openpaper.key("paper", "a"))?.geometry}`]);
});

test("sent photo: its render cleared while its small picture is being made: the picture is answered, and no browser may keep it (PIXD-219 round 4, 2)", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  const { openpaper } = s.frames();
  const handed = openpaper.handed("paper");
  assert.deepEqual([handed?.guid, handed?.sent], [guid, true]);
  // As the page asks for the frame's drawing: the render it was handed, in its crop.
  const drawing = `/api/v2/frames/renders/${handed?.key}.webp?turn=0&g=${handed?.geometry}`;
  // The picture is on its way (its decode waits) when the render cache is cleared.
  const { spectraPreview } = s.render;
  let held = 0;
  /** @type {() => void} */
  let go = () => {};
  const gate = new Promise((resolve) => { go = () => resolve(undefined); });
  s.render.spectraPreview = async (...args) => (held++, await gate, spectraPreview(...args));
  t.after(() => { go(); s.render.spectraPreview = spectraPreview; });
  const waiting = s.call("GET", drawing);
  await waitFor(() => held === 1);
  // (Clearing warms the frames' renders again at once: those wait too, so that the render stays gone for now.)
  const { renderSpectra } = s.render;
  /** @type {() => void} */
  let render = () => {};
  const renders = new Promise((resolve) => { render = () => resolve(undefined); });
  s.render.renderSpectra = async (...args) => (await renders, renderSpectra(...args));
  t.after(() => { render(); s.render.renderSpectra = renderSpectra; });
  assert.equal((await s.call("DELETE", "/api/v2/frames/render-cache")).status, 200);
  assert.equal(openpaper.cache.entries.has(String(handed?.key)), false, "its render is gone from the cache");
  go();
  const answered = await waiting;
  assert.equal(openpaper.cache.entries.has(String(handed?.key)), false, "and still is when the picture is answered");
  // It was made from the bytes that were read: answered. Nothing says any more whose picture it is: not kept.
  assert.deepEqual([answered.status, answered.headers.get("content-type"), answered.headers.get("cache-control")], [200, "image/webp", "private, no-store"]);
  // (An album photo's small picture, known as one, is kept as before: the test above.)
  render();
});

// --- the files -----------------------------------------------------------------------------------------------

test("sent photo: a file goes only after a clients.json that does not name it is on disk; until then Remove says so and tries again", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  const file = `${guid}.jpg`;
  const store = s.frames().clients;
  const save = store.save.bind(store);
  store.save = async () => { throw new Error("synthetic full disk"); };
  const r = await s.call("DELETE", `${page}/photos/${guid}`);
  assert.equal(r.status, 200);
  assert.match(r.body.warning, /could not write it to disk yet/);
  assert.equal(s.frames().clients.get("paper").sent?.length, 0, "to the frame it is gone at once");
  assert.equal((await s.disk()).clients.paper.sent[0].guid, guid);
  assert.deepEqual(await files(s), [file], "a restart now finds the photo its record names");
  /** @type {string[][]} */
  const during = [];
  store.save = async () => {
    during.push(await files(s));
    await save();
    during.push(await files(s));
  };
  await s.clock.advance(DELETE_RETRY_MS);
  await keeps(s, []);
  assert.deepEqual(during.slice(0, 2), [[file], [file]], "still there when the record is written");
  assert.deepEqual((await s.disk()).clients.paper.sent, []);
});

test("sent photo: a write that is skipped because the disk has it already is no reason to delete a file that the disk still names (PIXD-177)", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  const store = s.frames().clients;
  await store.save();
  const file = join(s.dir, "clients.json");
  const old = await readFile(file);
  const photo = join(s.dir, "sent", `${guid}.jpg`);
  // unlink refuses a folder: the record is written, the file is left for later.
  await unlink(photo);
  await mkdir(photo);
  assert.match((await s.call("DELETE", `${page}/photos/${guid}`)).body.warning, /could not delete/);
  await rmdir(photo);
  await writeFile(photo, "x");
  // Meanwhile somebody put the file of before back. pixdcon wrote what it holds already, and has to see that.
  await writeFile(file, old);
  await s.clock.advance(DELETE_RETRY_MS);
  await keeps(s, []);
  assert.deepEqual((await s.disk()).clients.paper.sent, []);
  // Nothing new to write at all: the file still goes.
  const second = await draft(s);
  const { ino } = await stat(file);
  store.dropSent("paper", second);
  await store.save();
  assert.notEqual((await stat(file)).ino, ino);
  const written = (await stat(file)).ino;
  s.frames().sent.unwanted.add(second);
  await s.frames().sent.clean();
  assert.deepEqual([await files(s), (await stat(file)).ino], [[], written]);
});

test("sent photo: a file that cannot be deleted is said and tried again", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  const file = join(s.dir, "sent", `${guid}.jpg`);
  // unlink refuses a folder.
  await unlink(file);
  await mkdir(file);
  const r = await s.call("DELETE", `${page}/photos/${guid}`);
  assert.equal(r.status, 200);
  assert.match(r.body.warning, /no longer shown.*could not delete its file yet/);
  assert.equal(s.frames().clients.get("paper").playlist.next, null);
  assert.deepEqual(await files(s), [`${guid}.jpg`]);
  await rmdir(file);
  await writeFile(file, "x");
  await s.clock.advance(DELETE_RETRY_MS);
  await keeps(s, []);
  // The frame removed as a whole says it too, and it is tried again with no frame left.
  const last = join(s.dir, "sent", `${await send(s)}.jpg`);
  await unlink(last);
  await mkdir(last);
  assert.match((await s.call("DELETE", page)).body.warning, /could not delete its file yet/);
  assert.equal(s.frames().clients.clients.size, 0);
  await rmdir(last);
  await writeFile(last, "x");
  await s.clock.advance(DELETE_RETRY_MS);
  await Promise.all(s.frames().sent.deleting);
  assert.deepEqual(await files(s), []);
});

for (const [what, damage] of /** @type {const} */ ([
  ["damaged", (/** @type {string} */ file) => writeFile(file, '{"clients": {')],
  ["missing", (/** @type {string} */ file) => unlink(file)],
  ["empty of frames", (/** @type {string} */ file) => writeFile(file, "null")],
]))
  test(`sent photo: a clients.json that is ${what} deletes no photo, however often pixdcon starts, and its backup brings them back`, async (t) => {
    const s = await shown(t);
    const guid = await send(s);
    await timer(s);
    await s.frames().stop();
    const file = join(s.dir, "clients.json");
    const backup = join(s.dir, "backup.json");
    await copyFile(file, backup);
    await damage(file);
    await writeFile(join(s.dir, "sent", `sent-${"1".repeat(32)}.upload`), "x");
    for (let i = 0; i < 3; i++) {
      await s.restart();
      assert.deepEqual(await files(s), [`${guid}.jpg`], `start ${i + 1}`);
      assert.equal(s.frames().clients.clients.size, 0);
      assert.ok(s.logs.some((line) => line.includes("belong to no frame")));
      await s.frames().clients.save();
      assert.deepEqual((await s.disk()).unclaimed, [guid]);
    }
    await s.frames().stop();
    await copyFile(backup, file);
    await s.restart();
    await keeps(s, [guid]);
    assert.equal(s.current()?.guid, guid);
    await s.frames().clients.save();
    assert.ok(!("unclaimed" in (await s.disk())));
  });

test("sent photo: a draft nobody sent goes after a day; the last one sent stays to be sent again", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  await timer(s);
  await timer(s);
  const forgotten = await draft(s);
  await keeps(s, [guid, forgotten]);
  await s.clock.advance(DRAFT_MS - 3_600_000);
  await s.device.wake();
  await keeps(s, [guid, forgotten]);
  await s.clock.advance(3_600_000);
  await s.device.wake();
  await keeps(s, [guid]);
  await choose(s, guid);
  await timer(s);
  assert.equal(s.current()?.guid, guid);
});

test("sent photo: at start the files and the records agree again; what is not a sent photo's file is left alone", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  const dir = join(s.dir, "sent");
  const orphan = `sent-${"0".repeat(32)}.jpg`;
  await writeFile(join(dir, orphan), "x");
  await writeFile(join(dir, `${orphan}.tmp`), "x");
  await writeFile(join(dir, "notes.txt"), "x");
  await mkdir(join(dir, "sent-folder"));
  await s.restart();
  assert.deepEqual(await files(s), ["notes.txt", "sent-folder", `${guid}.jpg`].sort());
  // The file is gone, however that came: the frame goes on.
  await unlink(join(dir, `${guid}.jpg`));
  await s.restart();
  assert.deepEqual(s.frames().clients.get("paper").sent, []);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
});

test("sent photo: removing the frame removes its photos and nobody else's", async (t) => {
  const s = await shown(t);
  await s.call("POST", "/api/v2/frames/openpaper", { name: "other", room: "" });
  await send(s);
  const theirs = await s.upload(await jpeg(), {}, "other");
  assert.equal((await s.call("DELETE", page)).status, 200);
  await Promise.all(s.frames().sent.deleting);
  assert.deepEqual(await files(s), [`${theirs.body.guid}.jpg`]);
});

test("sent photo: a clients.json without them loads and is written back without the field; entries that are no sent photo's are dropped", async (t) => {
  const s = await shown(t);
  await s.frames().clients.save();
  const file = join(s.dir, "clients.json");
  const before = await s.disk();
  assert.ok(!("sent" in before.clients.paper) && !("place" in before.clients.paper.current));
  await s.restart();
  await s.frames().clients.save();
  const { playlist: was, ...rest } = before.clients.paper;
  const { playlist: is, ...now } = (await s.disk()).clients.paper;
  assert.deepEqual(now, rest);
  assert.deepEqual([is.rounds, is.handed, is.at, is.next], [was.rounds, was.handed, was.at, was.next]);
  const guid = await send(s);
  await s.frames().clients.save();
  const data = await s.disk();
  const [entry] = data.clients.paper.sent;
  data.clients.paper.sent = [null, { ...entry, guid: "../../x" }, { ...entry, guid: "sent-1" }, { ...entry, width: -1 }, entry];
  await s.frames().stop();
  await writeFile(file, JSON.stringify(data));
  await s.restart();
  assert.deepEqual(s.frames().clients.get("paper").sent?.map((p) => p.guid), [guid]);
});

test("sent photo: the real renderer draws one with captions switched on as the photo alone", async (t) => {
  const s = await stack(t);
  const guid = await draft(s, await picture(300, 400).jpeg().toBuffer());
  const file = join(s.dir, "sent", `${guid}.jpg`);
  const options = /** @type {any} */ ({ ...s.frames().openpaper.options("paper", guid), dither: "floyd-steinberg", prepare: "calibrated" });
  const none = await renderSpectra(file, { ...options, date: "off", number: "" });
  assert.ok((await renderSpectra(file, { ...options, date: "month" })).equals(none), "no date: no caption and no space for one");
  assert.ok(!(await renderSpectra(file, { ...options, date: "month", taken: "2026-05-01" })).equals(none), "a date would be drawn");
});

// --- PIXD-197: what the final gate found ---------------------------------------------------------------------------

test("sent photo: a damaged record in a clients.json that can be read does not delete the photo's file, and the backup brings it back (PIXD-197)", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  await s.frames().stop();
  const file = join(s.dir, "clients.json");
  const backup = await readFile(file, "utf8");
  const nobody = `sent-${"2".repeat(32)}`;
  /** @type {Array<[string, (paper: any, all: any) => void, boolean]>} what is damaged; whether every record still says whose it was */
  const cases = [
    ["its width", (paper) => { paper.sent[0].width = -1; }, true],
    ["its size in bytes", (paper) => { delete paper.sent[0].bytes; }, true],
    ["when it was sent", (paper) => { paper.sent[0].sentAt = "yesterday"; }, true],
    ["the list", (paper) => { paper.sent = { 0: paper.sent[0] }; }, true],
    ["the frame's type", (paper) => { paper.type = "openpape"; }, true],
    ["its id", (paper) => { paper.sent[0].guid = guid.slice(0, 20); }, false],
    ["one digit of its id", (paper) => { paper.sent[0].guid = guid.slice(0, -1) + (guid.endsWith("0") ? "1" : "0"); }, false],
    ["the list, now empty", (paper) => { paper.sent = []; }, false],
    ["the whole list", (paper) => { paper.sent = null; }, false],
    ["the whole frame", (_, all) => { all.paper = null; }, false],
  ];
  for (const [what, damage, named] of cases) {
    const data = JSON.parse(backup);
    damage(data.clients.paper, data.clients);
    await writeFile(file, JSON.stringify(data));
    await writeFile(join(s.dir, "sent", `${nobody}.jpg`), "x");
    // One nobody names goes as ever, unless nothing says any more which one the damaged record named.
    const kept = named ? [guid] : [guid, nobody].sort();
    for (let i = 0; i < 2; i++) {
      await s.restart();
      assert.deepEqual(await files(s), kept.map((one) => `${one}.jpg`), `${what}, start ${i + 1}`);
      await s.frames().clients.save();
      assert.deepEqual((await s.disk()).unclaimed, kept, what);
    }
    await s.frames().stop();
    await writeFile(file, backup);
    await s.restart();
    await keeps(s, [guid]);
    assert.equal(s.current()?.guid, guid, what);
    await s.frames().stop();
  }
});

test("sent photo: a wake that names no photo where one belongs does not stop the other frames from loading (PIXD-197)", async (t) => {
  const s = await shown(t);
  const guid = await send(s);
  await timer(s);
  assert.equal(s.current()?.guid, guid);
  assert.equal((await s.call("POST", "/api/v2/frames/openpaper", { name: "second" })).status, 201);
  await s.frames().stop();
  const file = join(s.dir, "clients.json");
  const backup = await readFile(file, "utf8");
  for (const next of [5, true, { guid: "b" }, ["b"]]) {
    const data = JSON.parse(backup);
    assert.ok(data.clients.paper.wake?.base?.playlist, "a wake is on record");
    data.clients.paper.wake.base.playlist.next = next;
    await writeFile(file, JSON.stringify(data));
    await s.restart();
    assert.deepEqual([...s.frames().clients.clients.keys()].sort(), ["paper", "second"], JSON.stringify(next));
    assert.equal(s.frames().clients.get("paper").wake, null, "that wake is not gone back to");
    assert.equal(s.current()?.guid, guid);
    await keeps(s, [guid]);
    await s.frames().stop();
  }
  await s.restart();
});

test("sent photo: an upload's original that cannot be deleted is tried again until it is gone, also with no frame left (PIXD-197)", async (t) => {
  const s = await shown(t);
  const decode = s.render.sentPhoto;
  let original = "";
  s.render.sentPhoto = async (file, control) => {
    const data = await decode(file, control);
    // unlink refuses a folder.
    original = file;
    await unlink(file);
    await mkdir(file);
    return data;
  };
  const left = () => original.slice(original.lastIndexOf("/") + 1);
  const guid = await draft(s);
  assert.match(left(), /^sent-[0-9a-f]{32}\.upload$/);
  assert.deepEqual(await files(s), [`${guid}.jpg`, left()].sort());
  // Not yet at the next try either.
  await s.clock.advance(DELETE_RETRY_MS);
  await Promise.all(s.frames().sent.deleting);
  assert.deepEqual(await files(s), [`${guid}.jpg`, left()].sort());
  await rmdir(original);
  await writeFile(original, "GPS");
  await s.clock.advance(DELETE_RETRY_MS);
  await keeps(s, [guid]);
  // The last frame is removed meanwhile: nothing but this file is left to do.
  await draft(s);
  assert.equal((await s.call("DELETE", page)).status, 200);
  assert.deepEqual(await files(s), [left()]);
  await rmdir(original);
  await writeFile(original, "GPS");
  await s.clock.advance(DELETE_RETRY_MS);
  await Promise.all(s.frames().sent.deleting);
  assert.deepEqual(await files(s), []);
  // Left by a stop, it goes at the start, or as soon after it as it can.
  await mkdir(original);
  await s.restart();
  assert.deepEqual(await files(s), [left()]);
  await rmdir(original);
  await writeFile(original, "GPS");
  await s.clock.advance(DELETE_RETRY_MS);
  await Promise.all(s.frames().sent.deleting);
  assert.deepEqual(await files(s), []);
});

for (const [type, again] of /** @type {const} */ ([
  ["OpenPaper", async (/** @type {Stack} */ s) => { assert.equal((await s.call("POST", "/api/v2/frames/openpaper", { name: "paper", room: "Room" })).status, 201); }],
  ["Inkplate", async (/** @type {Stack} */ s) => {
    s.frames().clients.requestPairing("paper", "t".repeat(24), { type: "inkplate", code: "123456" });
    s.frames().clients.acceptPairing("paper", "123456");
  }],
]))
  test(`sent photo: an upload is for the frame that was there when it began, not for an ${type} given its name meanwhile (PIXD-197)`, async (t) => {
    const s = await shown(t);
    const decode = s.render.sentPhoto;
    s.render.sentPhoto = async (file, control) => {
      assert.equal((await s.call("DELETE", page)).status, 200);
      await again(s);
      return decode(file, control);
    };
    const r = await s.upload(await jpeg());
    assert.deepEqual([r.status, r.body.code], [404, "unknown_client"], JSON.stringify(r.body));
    assert.equal(r.body.error, "The frame paper was removed meanwhile");
    assert.equal(s.frames().clients.get("paper").sent, undefined, "the new frame has nothing of it");
    await Promise.all(s.frames().sent.deleting);
    assert.deepEqual(await files(s), []);
  });

test("sent photo: Previous goes to the album photo before it also when it was removed and the frame has not fetched since (PIXD-197)", async (t) => {
  const s = await shown(t);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  const guid = await send(s);
  await timer(s);
  assert.equal(s.current()?.guid, guid);
  assert.equal((await s.call("DELETE", `${page}/photos/${guid}`)).status, 200);
  for (const [step, wanted] of /** @type {const} */ ([[-1, "b"], [1, "c"]])) {
    await choose(s, null);
    assert.equal((await s.call("POST", `${page}/next`, { step })).body.next.guid, wanted, `step ${step}`);
  }
});

// --- PIXD-197: what the owner decides (SENT_POLICY) ------------------------------------------------------------------

test("sent photo: the policy is one object, its first values hold unless they are changed, and the page is told (PIXD-197)", async (t) => {
  assert.deepEqual(SENT_POLICY, { stay: "interval", caption: "none", keepLast: true });
  const s = await stack(t);
  assert.deepEqual((await s.call("GET", "/api/v2/frames")).body.types.openpaper.sent, SENT_POLICY);
  await s.restart({ keepLast: false, stay: "until-removed" });
  assert.deepEqual((await s.call("GET", "/api/v2/frames")).body.types.openpaper.sent, { stay: "until-removed", caption: "none", keepLast: false });
});

test("sent photo: stay until-removed keeps it up, wake for wake as a paused frame does, without a pause (PIXD-197)", async (t) => {
  const settings = { interval_min: 180, night: { start: "23:00", end: "07:00" } };
  /** @param {Stack} s @param {boolean} paused */
  const days = async (s, paused) => {
    const guid = await send(s);
    await timer(s);
    if (paused) await s.call("POST", `${page}/commands`, { name: "pause" });
    /** @type {unknown[]} */
    const log = [];
    const wake = async (/** @type {string} */ reason) => {
      const r = await timer(s, { wake: reason });
      log.push([reason, r.status, s.device.sleep, new Date(s.clock.now()).toISOString(), s.current()?.guid === guid, s.device.draws]);
    };
    for (let day = 0; day < 2; day++) for (const reason of ["timer", "timer", "motion", "timer", "reset", "timer", "timer"]) await wake(reason);
    await s.restart();
    // Its look changes: drawn again, and it stays. Then again, while its file cannot be read: what is up stays up.
    assert.equal((await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "vivid" })).status, 200);
    await wake("timer");
    const file = await unreadable(s, guid);
    assert.equal((await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "poster" })).status, 200);
    for (let i = 0; i < 5; i++) await wake("timer");
    assert.equal(s.frames().openpaper.passedBy("paper").has(guid), true);
    s.render.unread.delete(file);
    await synced(s);
    await wake("timer");
    assert.equal(s.current()?.guid, guid);
    return { log, guid };
  };
  const paused = await shown(t, settings);
  const { log: wanted } = await days(paused, true);
  const s = await shown(t, settings, { stay: "until-removed" });
  const { log, guid } = await days(s, false);
  assert.deepEqual(log, wanted);
  assert.equal(log.length, 21);
  // Nothing says that the frame is paused, and the photo is what says that no change is due.
  const { clients, render } = (await s.call("GET", "/api/v2/frames")).body;
  assert.equal(clients[0].paused, false);
  assert.deepEqual([render.frames.paper.showing.guid, render.frames.paper.showing.nextChangeAt, render.frames.paper.showing.stays], [guid, null, true]);
  const other = (await paused.call("GET", "/api/v2/frames")).body.render.frames.paper.showing;
  assert.deepEqual([other.nextChangeAt, "stays" in other], [null, false], "of a pause the frame says it");
});

test("sent photo: stay until-removed ends with Remove, another choice or a button, and the album is on time again (PIXD-197)", async (t) => {
  const s = await shown(t, {}, { stay: "until-removed" });
  const showing = async () => (await s.call("GET", "/api/v2/frames")).body.render.frames.paper.showing;
  /** Up, and there for a good while. */
  const up = async () => {
    const guid = await send(s);
    await timer(s);
    for (let i = 0; i < 4; i++) assert.equal((await timer(s)).status, 304);
    assert.equal(s.current()?.guid, guid);
    return guid;
  };
  const next = async (/** @type {string} */ guid) => {
    const now = await showing();
    assert.deepEqual([now.guid, now.nextChangeAt, "stays" in now], [guid, Number(s.current()?.since) + 30 * 60_000, false]);
  };
  const first = await up();
  assert.equal((await s.call("DELETE", `${page}/photos/${first}`)).status, 200);
  await timer(s);
  await next("b");
  await timer(s);
  assert.equal(s.current()?.guid, "c", "due after its interval");
  await up();
  await s.device.wake({ wake: "button" });
  await next("d");
  await timer(s);
  assert.equal(s.current()?.guid, "a");
  await up();
  await choose(s, "c");
  await timer(s);
  await next("c");
  // By default it leaves after its interval.
  await s.restart({ stay: "interval" });
  await send(s);
  await timer(s);
  await timer(s);
  assert.equal(s.current()?.guid, "d");
});

/** A synthetic picture with all a camera may write into it. */
const dated = (/** @type {string} */ taken = "2024:05:17 10:11:12") => picture().withExif({
  IFD0: { Copyright: "SECRET-OWNER", DateTime: "2025:12:01 08:00:00" }, IFD2: { DateTimeOriginal: taken },
  IFD3: { GPSLatitudeRef: "N", GPSLatitude: "1/1 2/1 3/1" },
});

test("sent photo: the day it was taken is read from the EXIF alone and checked; whatever is damaged is no date (PIXD-197)", async () => {
  /** A TIFF whose first directory leads to the one with DateTimeOriginal. @param {string} text @param {"II"|"MM"} [order] */
  const tiff = (text, order = "II") => {
    const b = Buffer.alloc(64);
    const u16 = (/** @type {number} */ v, /** @type {number} */ at) => (order === "II" ? b.writeUInt16LE(v, at) : b.writeUInt16BE(v, at));
    const u32 = (/** @type {number} */ v, /** @type {number} */ at) => (order === "II" ? b.writeUInt32LE(v, at) : b.writeUInt32BE(v, at));
    b.write(order);
    u16(42, 2), u32(8, 4);
    u16(1, 8), u16(0x8769, 10), u16(4, 12), u32(1, 14), u32(26, 18);
    u16(1, 26), u16(0x9003, 28), u16(2, 30), u32(20, 32), u32(44, 36);
    b.write(text, 44);
    return b;
  };
  const now = Date.parse("2026-12-10T09:00:00Z");
  const day = (/** @type {string} */ text) => takenDay(tiff(text), now);
  assert.equal(day("2024:05:17 10:11:12"), "2024-05-17");
  assert.equal(takenDay(tiff("2024:05:17 10:11:12", "MM"), now), "2024-05-17");
  assert.equal(takenDay(Buffer.concat([Buffer.from("Exif\0\0"), tiff("2024:02:29 00:00:00")]), now), "2024-02-29");
  assert.equal(day("2026:12:11 01:00:00"), "2026-12-11", "already tomorrow where it was taken");
  for (const text of ["2026:12:12 00:00:00", "0000:00:00 00:00:00", "2023:02:29 10:00:00", "2024:13:01 10:00:00", "2024:00:10 10:00:00", "1826:01:01 10:00:00",
    "    :  :     :  :  ", "2024-05-17 10:11:12", "2024:05:17", "<b>2024:05:17 10:1", ""]) assert.equal(day(text), "", JSON.stringify(text));
  const whole = tiff("2024:05:17 10:11:12");
  for (let end = 0; end < whole.length - 1; end++) assert.equal(takenDay(whole.subarray(0, end), now), "", `cut after ${end}`);
  assert.equal(takenDay(undefined, now), "");
  assert.equal(takenDay(randomBytes(64), now), "");
  // An offset far away, and a directory that says it is endless.
  const far = tiff("2024:05:17 10:11:12");
  far.writeUInt32LE(0xfffffff0, 4);
  assert.equal(takenDay(far, now), "");
  const endless = tiff("2024:05:17 10:11:12");
  endless.writeUInt16LE(0xffff, 8);
  endless.writeUInt16LE(0, 10);
  assert.equal(takenDay(endless, now), "");
});

test("sent photo: caption taken draws the day it was taken as the frame writes dates, and keeps nothing else of the EXIF (PIXD-197)", async (t) => {
  const s = await shown(t, { date: "day", number: "x/y", caption_font: "small" }, { caption: "taken" });
  const op = s.frames().openpaper;
  const record = (/** @type {string} */ guid) => s.frames().clients.get("paper").sent?.find((photo) => photo.guid === guid);
  const drawn = (/** @type {string} */ guid) => {
    const { date, taken, number } = /** @type {Record<string, unknown>} */ (op.options("paper", guid));
    return [date, taken, number];
  };
  for (const bytes of [await dated().png().toBuffer(), await dated().webp().toBuffer(), await dated().jpeg().toBuffer()]) {
    const guid = await draft(s, bytes);
    assert.deepEqual(Object.keys(record(guid) ?? {}).sort(), ["at", "bytes", "guid", "height", "sentAt", "taken", "width"]);
    assert.deepEqual(drawn(guid), ["day", "2024-05-17", ""], "never a number: it has no place in the album");
    const kept = await readFile(join(s.dir, "sent", `${guid}.jpg`));
    for (const word of ["Exif", "2024", "SECRET", "GPS"]) assert.ok(!kept.includes(word), word);
  }
  // Without a date of its own (only when the file was changed), or with one that cannot be: none is drawn.
  for (const bytes of [await jpeg(), await picture().withExif({ IFD0: { DateTime: "2024:05:17 10:11:12" } }).jpeg().toBuffer(), await dated("2124:05:17 10:11:12").jpeg().toBuffer()]) {
    const guid = await draft(s, bytes);
    assert.ok(!("taken" in (record(guid) ?? {})));
    assert.deepEqual(drawn(guid), ["off", "", ""]);
  }
  const guid = await draft(s, await dated().jpeg().toBuffer());
  await choose(s, guid);
  await timer(s);
  await s.device.wake({ wake: "motion" });
  await s.frames().clients.save();
  const disk = await readFile(join(s.dir, "clients.json"), "utf8");
  assert.ok(disk.includes('"taken": "2024-05-17"'));
  for (const word of ["10:11", "SECRET", "2025", "GPS"]) assert.ok(!disk.includes(word), word);
  // What it shows is a change of its picture, what it does not show is none.
  const client = () => s.frames().clients.get("paper");
  for (const [settings, seen] of /** @type {Array<[Record<string, unknown>, boolean]>} */ ([
    [{ number: "x" }, false], [{ date: "month" }, true], [{ caption_edge: "none" }, true], [{ caption_inset: 80 }, true], [{ caption_font: "classic", number: "off" }, true],
    [{ caption_edge: "ring" }, false], [{ date: "off" }, true], [{ caption_inset: 60 }, false], [{ caption_font: "small" }, false], [{ date: "year" }, true],
  ])) {
    const [key, actions] = [op.key("paper", guid), client().pictureActions?.at(-1)?.id];
    assert.equal((await s.patch(settings)).status, 200);
    const what = JSON.stringify(settings);
    assert.deepEqual([op.key("paper", guid) !== key, client().pictureActions?.at(-1)?.id !== actions], [seen, seen], what);
  }
  // Used again it has its day; the page still calls it a sent photo.
  const copy = (await s.call("POST", `${page}/photos/${guid}/copy`)).body.guid;
  assert.deepEqual(drawn(copy), ["year", "2024-05-17", ""]);
  assert.equal((await s.call("GET", "/api/v2/frames")).body.render.frames.paper.showing.sent, true);
  // Damaged in clients.json it is no date, and the photo is still there. Decided otherwise, none is kept.
  await timer(s);
  await choose(s, guid);
  await timer(s);
  await s.frames().stop();
  const data = await s.disk();
  for (const photo of data.clients.paper.sent) if (photo.guid === copy) photo.taken = { day: 1 };
  await writeFile(join(s.dir, "clients.json"), JSON.stringify(data));
  await s.restart();
  assert.deepEqual([record(copy)?.taken, record(guid)?.taken], [undefined, "2024-05-17"]);
  await s.restart({ caption: "none" });
  assert.equal(record(guid)?.taken, undefined);
  await s.frames().clients.save();
  assert.ok((await s.disk()).clients.paper.sent.every((/** @type {any} */ photo) => !("taken" in photo)));
  assert.equal(/** @type {Record<string, unknown>} */ (s.frames().openpaper.options("paper", guid)).date, "off");
});

test("sent photo: by default nothing of the EXIF is kept, the day neither (PIXD-197)", async (t) => {
  const s = await shown(t, { date: "day" });
  const guid = await draft(s, await dated().jpeg().toBuffer());
  const { date, taken } = /** @type {Record<string, unknown>} */ (s.frames().openpaper.options("paper", guid));
  assert.deepEqual([date, taken], ["off", ""]);
  await s.frames().clients.save();
  assert.ok(!(await readFile(join(s.dir, "clients.json"), "utf8")).includes("2024"));
});

test("sent photo: keepLast false deletes it once the frame has moved on and no wake can ask for it any more (PIXD-197)", async (t) => {
  const s = await shown(t, {}, { keepLast: false });
  const guid = await send(s);
  await keeps(s, [guid]);
  await timer(s);
  await keeps(s, [guid]);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  await keeps(s, [guid]); // this wake may still ask again from where it started
  await timer(s);
  await keeps(s, []);
  assert.equal((await s.call("POST", `${page}/photos/${guid}/copy`)).status, 404);
  assert.deepEqual((await view(s)).sent, []);
  // Never fetched and given up: nothing refers to it at once. A draft stays while its page has it.
  const given = await send(s);
  const open = await draft(s);
  await choose(s, "a");
  await keeps(s, [open]);
  assert.notEqual(given, open);
  await timer(s);
  // One that cannot be decoded is said until it is removed or another is sent.
  const bad = await send(s);
  s.render.bad.add(join(s.dir, "sent", `${bad}.jpg`));
  await s.frames().openpaper.jobs.clear();
  for (let i = 0; i < 6; i++) await timer(s);
  assert.deepEqual((await view(s)).sent.map((/** @type {any} */ photo) => [photo.guid, photo.state]), [[bad, "broken"], [open, "draft"]]);
  const good = await send(s);
  await keeps(s, [open, good]);
});

// --- PIXD-197, round 2 -----------------------------------------------------------------------------------------------

test("sent photo: the day it was taken is in its record alone; decided otherwise, no file has it any more, and a manual crop stays either way (PIXD-197 round 2)", async (t) => {
  const s = await shown(t, { fit: "smart", date: "day" }, { caption: "taken" });
  const day = "2024-05-17";
  const rect = { left: 7, top: 4, width: 27, height: 36 };
  const client = () => s.frames().clients.get("paper");
  const manual = (/** @type {string} */ guid) => /** @type {any} */ (s.frames().openpaper.options("paper", guid)).smart.manual;
  const drawn = (/** @type {string} */ guid, card = false) => /** @type {any} */ (s.frames().openpaper.options("paper", guid, card)).taken;
  const crop = async (/** @type {string} */ guid) => {
    const { source, aspect } = (await s.call("GET", `${page}/crops/${guid}`)).body;
    assert.equal((await s.call("PUT", `${page}/crops/${guid}`, { source, aspect, crop: rect })).status, 200);
  };
  /** Every file pixdcon wrote, as text. @returns {Promise<Array<[string, string]>>} */
  const written = async () => {
    await s.frames().clients.save();
    const names = (await readdir(s.dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    return Promise.all(names.map(async (entry) => /** @type {[string, string]} */ ([entry.name, await readFile(join(entry.parentPath, entry.name), "latin1")])));
  };
  const guid = await draft(s, await dated().jpeg().toBuffer());
  await crop(guid);
  await choose(s, guid);
  await timer(s);
  assert.deepEqual([s.current()?.guid, client().wake?.offered?.guid], [guid, guid], "two pointers name it");
  assert.deepEqual([drawn(guid), drawn(guid, true)], [day, ""], "a comparison draws no date");
  const told = JSON.stringify(client());
  assert.equal(told.split(day).length, 2, "once, in its record");
  assert.ok(!("taken" in (s.current() ?? {})));
  assert.equal(s.current()?.place?.taken, "2026-01-01", "the album photo's place has its own");
  const renders = () => [...s.frames().openpaper.cache.entries.values()].filter((row) => row.guid === guid).map((row) => row.key);
  const shownKey = String(s.current()?.renderKey);
  assert.ok(renders().includes(shownKey), "the render with the date on it is kept");
  // Not drawn, it is no part of the picture either.
  await s.patch({ date: "off" });
  assert.equal(drawn(guid), "");
  const without = s.frames().openpaper.key("paper", guid);
  await s.patch({ date: "day" });
  assert.notEqual(s.frames().openpaper.key("paper", guid), without);

  await s.restart({ caption: "none" });
  await waitFor(() => s.frames().openpaper.jobs.pending.size === 0, "what is rendered ahead is there");
  assert.deepEqual((await written()).filter(([, text]) => text.includes(day)).map(([name]) => name), []);
  assert.ok(!renders().includes(shownKey), "no picture with the date on it is left");
  assert.ok(!(await written()).some(([name]) => name.startsWith(shownKey)));
  assert.equal(s.frames().openpaper.key("paper", guid), without, "the photo it is without a date");
  assert.deepEqual(manual(guid), rect);
  // The album's sync prunes crops of other files: this is the same one. A copy takes the crop with it.
  s.album.mirrored();
  assert.deepEqual(manual(guid), rect);
  const copy = (await s.call("POST", `${page}/photos/${guid}/copy`)).body;
  assert.deepEqual([copy.cropped, manual(copy.guid)], [true, rect]);
  // It is still up, drawn once more without the date, and then left alone.
  assert.equal((await s.device.wake({ wake: "motion" })).status, 200);
  const { draws } = s.device;
  assert.equal((await s.device.wake({ wake: "motion" })).status, 304);
  assert.deepEqual([s.current()?.guid, s.device.draws], [guid, draws]);

  // The other way: a photo from before has no day, keeps its crop and its picture.
  await s.restart({ caption: "taken" });
  assert.deepEqual([drawn(guid), manual(guid), manual(copy.guid)], ["", rect, rect]);
  s.album.mirrored();
  assert.deepEqual(manual(guid), rect);
  assert.equal((await s.device.wake({ wake: "motion" })).status, 304);
  assert.equal(s.device.draws, draws);
});

test("sent photo: a choice that waits, or the wake alone, that names a photo without a record keeps every file; one that was removed does not (PIXD-197 round 2)", async (t) => {
  const s = await shown(t);
  const file = join(s.dir, "clients.json");
  const orphan = `sent-${"3".repeat(32)}`;
  /** Start with a changed clients.json and a file nobody names. @param {(paper: any) => void} change */
  const start = async (change) => {
    await s.frames().stop();
    const data = await s.disk();
    change(data.clients.paper);
    await writeFile(file, JSON.stringify(data));
    await writeFile(join(s.dir, "sent", `${orphan}.jpg`), "x");
    await s.restart();
  };
  const guid = await send(s);
  await s.frames().stop();
  const waiting = await readFile(file, "utf8");
  await start((paper) => { assert.equal(paper.playlist.next, guid); paper.sent = []; });
  assert.deepEqual(await files(s), [`${guid}.jpg`, `${orphan}.jpg`].sort(), "a choice names it");
  await s.frames().stop();
  await writeFile(file, waiting);
  await s.restart();
  await timer(s);
  await timer(s);
  assert.equal(s.current()?.guid, "b");
  await s.frames().stop();
  const moved = await readFile(file, "utf8");
  await start((paper) => { assert.equal(paper.wake.base.current.guid, guid); paper.sent = []; });
  assert.deepEqual(await files(s), [`${guid}.jpg`, `${orphan}.jpg`].sort(), "the wake names it");
  await s.frames().stop();
  await writeFile(file, moved);
  await start(() => {});
  assert.deepEqual(await files(s), [`${guid}.jpg`], "with its record there, a file nobody names goes");

  // Removed while the frame shows it, and its file could not be deleted before pixdcon stopped: that is no damage.
  await choose(s, guid);
  await timer(s);
  assert.equal(s.current()?.guid, guid);
  const photo = join(s.dir, "sent", `${guid}.jpg`);
  await unlink(photo);
  await mkdir(photo);
  assert.match((await s.call("DELETE", `${page}/photos/${guid}`)).body.warning, /could not delete its file yet/);
  await rmdir(photo);
  await writeFile(photo, "x");
  await start((paper) => assert.equal(paper.current.guid, guid));
  assert.deepEqual(await files(s), []);
  await s.frames().clients.save();
  assert.ok(!("unclaimed" in (await s.disk())));
  // Named no more, it is not remembered either: the next one that is removed takes its place.
  await timer(s);
  await timer(s);
  await s.call("DELETE", `${page}/photos/${await send(s)}`);
  assert.equal(s.frames().clients.get("paper").gone, undefined);
});

test("sent photo: used again after its file was damaged it is called damaged, and no draft is made of it (PIXD-197 round 2)", async (t) => {
  const s = await shown(t);
  const guid = await draft(s, await picture(400, 300).jpeg().toBuffer());
  await choose(s, guid);
  const file = join(s.dir, "sent", `${guid}.jpg`);
  const whole = await readFile(file);
  // Swapped as pixdcon does it, never written in place: the photo's render may still have the file mapped, and Linux
  // ends a process whose mapped file is cut (SIGBUS).
  const put = async (/** @type {Buffer} */ bytes) => {
    await writeFile(`${file}.new`, bytes);
    await rename(`${file}.new`, file);
  };
  for (const [what, bytes] of /** @type {Array<[string, Buffer]>} */ ([
    ["cut in its header", whole.subarray(0, 100)],
    ["cut in its pixels, the header whole", whole.subarray(0, whole.length / 2)],
    ["empty", Buffer.alloc(0)],
    ["something else", randomBytes(whole.length)],
  ])) {
    await put(bytes);
    const r = await s.call("POST", `${page}/photos/${guid}/copy`);
    assert.deepEqual([r.status, r.body.code], [422, "broken_photo"], what);
    assert.match(r.body.error, /damaged/);
    await keeps(s, [guid]);
  }
  // Whole again it can be used, byte for byte; a renderer without room says nothing about it.
  await put(whole);
  const decode = s.render.sentPhoto;
  s.render.sentPhoto = async () => { throw Object.assign(new Error("synthetic"), { code: "POOL_UNAVAILABLE" }); };
  const busy = await s.call("POST", `${page}/photos/${guid}/copy`);
  assert.deepEqual([busy.status, busy.body.code], [503, "upload_busy"]);
  s.render.sentPhoto = decode;
  const copy = await s.call("POST", `${page}/photos/${guid}/copy`);
  assert.deepEqual([copy.status, copy.body.look, copy.body.cropped], [201, null, false]);
  assert.deepEqual(await readFile(join(s.dir, "sent", `${copy.body.guid}.jpg`)), whole);
});

// --- PIXD-197, round 3 -----------------------------------------------------------------------------------------------

for (const moment of /** @type {const} */ (["while the one before is on the frame", "before the wake after it", "after the wake after it", "after a restart"]))
  test(`sent photo: removing the last one makes the one before it neither the last one nor kept: ${moment} (PIXD-197)`, async (t) => {
    const s = await shown(t);
    const before = await send(s);
    await timer(s);
    assert.equal(s.current()?.guid, before);
    const last = await send(s);
    if (moment !== "while the one before is on the frame") {
      await timer(s);
      assert.equal(s.current()?.guid, last);
      await keeps(s, [before, last]); // this wake may still ask again from where it started
    }
    if (moment === "after the wake after it") {
      await timer(s);
      await keeps(s, [last]);
    }
    if (moment === "after a restart") await s.restart();
    assert.equal((await s.call("DELETE", `${page}/photos/${last}`)).status, 200);
    assert.deepEqual((await view(s)).sent.map((/** @type {any} */ photo) => [photo.guid, photo.state]),
      moment === "while the one before is on the frame" ? [[before, "showing"]] : [], "no older one is offered");
    for (let i = 0; i < 3; i++) await timer(s);
    await keeps(s, []);
  });

test("sent photo: one that was replaced and is sent again is the last one again (PIXD-197)", async (t) => {
  const s = await shown(t);
  const first = await send(s);
  await timer(s);
  const second = await send(s);
  await choose(s, first);
  assert.deepEqual((await view(s)).sent.map((/** @type {any} */ photo) => [photo.guid, photo.state]), [[first, "waiting"]]);
  await keeps(s, [first]);
  assert.notEqual(first, second);
  for (let i = 0; i < 4; i++) await timer(s);
  await keeps(s, [first]);
  assert.deepEqual((await view(s)).sent.map((/** @type {any} */ photo) => photo.state), ["past"]);
});

test("sent photo: without an album a comparison of one that is passed by stays ended, also when it is asked for again (PIXD-197)", async (t) => {
  const s = await stack(t);
  s.album.setSource(null);
  await s.patch({ interval_min: 30, night: null });
  const guid = await send(s);
  await s.device.wake();
  assert.equal(s.current()?.guid, guid);
  const op = s.frames().openpaper;
  const card = () => op.playback("paper").card;
  await s.call("POST", `${page}/comparison-card`);
  assert.equal(card(), guid);
  await unreadable(s, guid);
  await op.jobs.clear();
  await s.patch({ saturation: 1.3 });
  for (let i = 0; i < 6 && !op.passedBy("paper").has(guid); i++) await timer(s);
  assert.equal(op.passedBy("paper").has(guid), true);
  const again = await s.call("POST", `${page}/comparison-card`);
  assert.deepEqual([again.status, again.body.code], [503, "photo_unreadable"]);
  const client = s.frames().clients.get("paper");
  assert.equal(client.testCard, false);
  assert.equal(op.playback("paper", { ...client, testCard: true, comparisonPhoto: guid }).card, null);
  assert.equal(card(), null);
  assert.equal(s.current()?.guid, guid, "the photo itself stays");
});
