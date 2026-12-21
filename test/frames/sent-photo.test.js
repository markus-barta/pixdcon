/** PIXD-174: one photo sent to one OpenPaper frame. The real service, routes, store and sharp; doubles only of the
 * album, the panel renderer and the frame. Every picture is synthetic. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { MIN_RESEARCH_MEMORY } from "../../src/frames/render-guard.js";
import { DRAFT_MS, MAX_SENT_BYTES, MAX_SENT_PIXELS, SENT_SIDE } from "../../src/frames/sent-photos.js";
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
/** The frame wakes by its timer when it is due. @param {Stack} s @param {object} [options] */
async function timer(s, options = {}) {
  await s.clock.advance(Math.max(0, Number(s.frames().clients.get("paper").nextFetchAt) - s.clock.now()));
  return s.device.wake(options);
}
/** A frame on photo a, no night. @param {import("node:test").TestContext} t @param {Record<string, unknown>} [settings] */
async function shown(t, settings = {}) {
  const s = await stack(t);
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
  assert.equal((await s.upload(deep)).body.code, "photo_too_large");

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
  sent.memory = async () => MIN_RESEARCH_MEMORY - 1;
  const low = await s.upload(await jpeg());
  assert.deepEqual([low.status, low.body.code], [503, "upload_busy"]);
  assert.match(low.body.error, /memory/);
  sent.memory = async () => MIN_RESEARCH_MEMORY;

  const url = new URL(s.base());
  const socket = connect(Number(url.port), url.hostname);
  socket.on("error", () => {});
  socket.write(`POST ${page}/photos HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\nabc`);
  await waitFor(() => sent.receiving);
  const busy = await s.upload(await jpeg());
  assert.deepEqual([busy.status, busy.body.code], [503, "upload_busy"]);
  socket.destroy();
  await waitFor(() => !sent.receiving);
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
  const s = await shown(t);
  const guid = await draft(s);
  await s.call("PATCH", `${page}/photos/${guid}/look`, { look: "vivid" });
  await s.restart();
  assert.equal((await view(s)).sent[0].state, "draft");
  await choose(s, guid);
  await s.restart();
  assert.equal((await view(s)).sent[0].state, "waiting");
  assert.equal((await timer(s)).status, 200);
  await s.restart();
  assert.equal(s.current()?.guid, guid);
  assert.deepEqual(s.current()?.place, { guid: "a", taken: "2026-01-01" });
  assert.equal(s.frames().clients.get("paper").photoLooks?.[guid], "vivid");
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
});

// --- the files -----------------------------------------------------------------------------------------------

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
