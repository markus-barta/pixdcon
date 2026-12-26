/**
 * HTTP routes of the photo frames (PIXD-136; contract: PAIMOS knowledge
 * `guideline photo-frame-client-api`).
 *
 *   /api/v2/clients/:name/…  Bearer for Inkplate/iPad; Basic for OpenPaper current.bmp
 *   /api/v2/frames…          what the pixdcon page calls (no login, like the rest of the page)
 *
 * Errors use the server's envelope {error, code}. Pictures are written
 * directly (PNG/JPEG with ETag); the command long poll holds the request up
 * to `wait` seconds and ends early when the frame hangs up.
 *
 * Owner: frames worker.
 */

import { createHash } from "node:crypto";
import { HttpError } from "../core/errors.js";
import { HANDLED } from "../api/http-server.js";
import { NAME, bearerOf, OPENPAPER_TEST_SLEEP_SECONDS } from "./clients.js";
import { isKind } from "./power.js";
import { CACHE_PAGE_MAX, CONSUMER } from "./openpaper-admin.js";
import { isSent, MAX_SENT_BYTES, MAX_SENT_PIXELS } from "./sent-photos.js";
import { MAX_HIDDEN_PHOTOS, MAX_HIDDEN_STEPS } from "./service.js";

/** @typedef {import("../api/http-server.js").HttpServer} HttpServer */
/** @typedef {import("../api/http-server.js").RequestContext} RequestContext */
/** @typedef {import("./service.js").FramesService} FramesService */

/** @param {string} name */
function checkName(name) {
  if (!NAME.test(name))
    throw new HttpError(404, "unknown_client", "No frame with that name");
}

/** @param {RequestContext} ctx */
function reviewShape(ctx) {
  const shape = ctx.query.get("shape");
  if (shape === null) return undefined;
  if (shape === "portrait" || shape === "landscape") return shape;
  throw new HttpError(400, "invalid_shape", "Choose portrait or landscape");
}

/**
 * Write a picture with ETag and caching.
 *
 * @param {RequestContext} ctx
 * @param {Buffer} bytes
 * @param {string} type
 * @param {string} cache Cache-Control
 * @param {string} [identity] Include smart image id even on flat photos with identical bytes
 */
function sendBinary(ctx, bytes, type, cache, identity = "") {
  const etag = `"${createHash("sha1").update(bytes).update(identity).digest("hex").slice(0, 20)}"`;
  if (ctx.req.headers["if-none-match"] === etag) {
    ctx.res.writeHead(304, { ETag: etag, "Cache-Control": cache });
    ctx.res.end();
    return HANDLED;
  }
  ctx.res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": bytes.length,
    ETag: etag,
    "Cache-Control": cache,
  });
  ctx.res.end(ctx.req.method === "HEAD" ? undefined : bytes);
  return HANDLED;
}

/**
 * @param {HttpServer} server
 * @param {FramesService} frames
 */
export function registerFrameRoutes(server, frames) {
  const clients = frames.clients;
  /** @param {string} name */
  const frameView = (name) => {
    const view=clients.view(name);
    return view.type==="openpaper" ? {...view,render:frames.openpaper.renderStatus(name),comparison:frames.renders.comparison(name),handed:frames.openpaper.handed(name),upcoming:frames.openpaper.upcoming(name)} : view;
  };

  /**
   * Write clients.json before an admin change is answered (PIXD-158). The
   * change is in effect already and stays so: when the write fails, the
   * debounced save writes it again, and the answer says so in `warning`
   * instead of claiming it is on disk.
   *
   * @returns {Promise<{warning?: string}>}
   */
  const persisted = async () => {
    try {
      await clients.save();
      return {};
    } catch (error) {
      frames.deps.logger.error(`[Frames] writing clients.json failed: ${error instanceof Error ? error.message : String(error)}`);
      return { warning: "Done, but pixdcon could not write it to disk yet; it tries again shortly." };
    }
  };

  /** The answer to a new draft. Whoever asked and is gone will never send it nor let go of it.
   * @param {RequestContext} ctx @param {{guid: string}} photo */
  const drafted = async (ctx, photo) => {
    const saved = await persisted();
    if (ctx.res.destroyed) await frames.sent.discardDraft(ctx.params.name, photo.guid);
    return server.answer({ ...photo, ...saved }, 201);
  };

  /** @param {RequestContext} ctx */
  const auth = (ctx) => {
    checkName(ctx.params.name);
    const client = clients.authenticate(ctx.params.name, bearerOf(ctx.req));
    if (client.type === "openpaper") throw new HttpError(409, "wrong_type", "OpenPaper uses current.bmp");
    return client;
  };

  server.route("GET", "/api/v2/clients/:name/current.bmp", async (ctx) => {
    try { clients.authenticateBasic(ctx.params.name, ctx.req.headers.authorization); }
    catch (error) { ctx.res.setHeader("WWW-Authenticate", 'Basic realm="OpenPaper"'); throw error; }
    let result;
    try { result = await frames.openpaper.current(ctx.params.name, ctx.req.headers, ctx.req.method === "HEAD"); }
    catch (error) {
      try {
        const mode = clients.get(ctx.params.name).testMode;
        if (mode && mode.until > frames.deps.clock.now())
          ctx.res.setHeader("X-OpenPaper-Sleep-Seconds", OPENPAPER_TEST_SLEEP_SECONDS);
      } catch { /* A removed frame must not mask the original picture error. */ }
      throw error;
    }
    const unchanged = result.pending || (!result.repeat && ctx.req.headers["if-none-match"] === result.etag);
    ctx.res.writeHead(unchanged ? 304 : 200, {
      ETag: result.etag, "Last-Modified": result.modified, "Cache-Control": "private, no-cache", "Content-Type": "image/bmp",
      ...(unchanged ? {} : { "Content-Length": result.bmp.length }),
      "X-OpenPaper-Sleep-Seconds": result.sleep,
    });
    ctx.res.end(unchanged || ctx.req.method === "HEAD" ? undefined : result.bmp);
    // The frame has its answer: a sent photo it moved on from may go now.
    frames.sent.sweep(ctx.params.name);
    return HANDLED;
  }, {
    summary: "OpenPaper L fixed picture URL; Basic auth, epd13 only. Auto chooses landscape (sensor 0/2, legacy buffer 90) or portrait (1/3, buffer 0), retaining the latest valid reading; numeric overrides retain deployed buffer turns without sensor compensation. EXIF-aware fill/white-border fit or Smart fill with protected faces and per-photo overrides; optional aspect-matching selection (near-square matches both, empty match falls back). Effective orientation changes picture key/ETag, never wake identity. Persisted 10 s probe/real GET pair uses arrival before the lock and wake-fixed headers (reason, battery, USB, charging, firmware, display), ignoring changing RSSI/orientation. Same-signature real retries with the same If-None-Match or absence keep one decision for 38 s from preparation of an answer with a body, 30 s after a 304, refreshed per retry across restart. Firmware retries only transport failures/incomplete bodies; HTTP errors end the wake. Probe preserves pointer, schedule, choices and cards. Real due timer acknowledges current ETag even after settings changes; overdue retry gets a full interval; button or page choice steps once. HEAD never steps.",
    ok: "200 top-down 1200×1600 4 bpp BMP (six legal ink indices), or 304; ETag, stable Last-Modified per ETag and X-OpenPaper-Sleep-Seconds (60…86400) on both",
    errors: "401 unauthorized (WWW-Authenticate Basic), 404 no_images, 409 wrong_display, 503 render_pending",
  });

  server.route("POST", "/api/v2/frames/openpaper", async (ctx) => {
    const body = await ctx.body();
    const credentials = clients.createOpenPaper(body.name, body.room);
    try { await clients.save(); }
    catch (error) { clients.remove(credentials.user); throw error; }
    frames.openpaper.prewarm(credentials.user);
    ctx.res.setHeader("Cache-Control", "no-store");
    return server.answer(credentials, 201);
  }, { summary: "Add offline OpenPaper with Smart fill by name and room; password answered once, only SHA-256 stored", body: "{name, room?}", ok: "201 {path, user, password}", errors: "400 invalid_request, 409 name_taken" });

  server.route("POST", "/api/v2/frames/clients/:name/password", async (ctx) => {
    const client = clients.get(ctx.params.name);
    const previous = client.tokenSha256;
    const credentials = clients.newOpenPaperPassword(ctx.params.name);
    const replacement = client.tokenSha256;
    try { await clients.save(); }
    catch (error) { if (client.tokenSha256 === replacement) client.tokenSha256 = previous; throw error; }
    ctx.res.setHeader("Cache-Control", "no-store");
    return server.answer(credentials);
  }, { summary: "New OpenPaper password, voiding the old immediately; answered once", ok: "{path, user, password}", errors: "409 wrong_type" });

  server.route("GET", "/api/v2/frames/clients/:name/photos", async (ctx) => {
    checkName(ctx.params.name);
    const photos = await frames.availablePhotos(ctx.params.name, reviewShape(ctx));
    // OpenPaper: which of them have renders, so the chooser says what comes without waiting (PIXD-190).
    const renders = clients.get(ctx.params.name).type === "openpaper" ? { renders: frames.renders.photoRenders(ctx.params.name) } : {};
    return server.answer({ photos: photos.map(({ guid, taken }) => ({ guid, taken })), excluded: frames.excludedPhotos(ctx.params.name, reviewShape(ctx)), ...renders });
  }, { summary: "Available album photos for any frame, excluding hidden photos and honouring OpenPaper matching and fallback for the current shape or ?shape=portrait|landscape. excluded: why another photo that is not hidden is not among them. OpenPaper adds the cached renders of those photos by guid; fits: the render this frame would show now", ok: "{photos: [{guid, taken}], excluded: {<guid>: \"unreadable\" | \"format\"}, renders?: {<guid>: [{look, mixing, kind, fits}]}}", errors: "400 invalid_shape" });

  server.route("POST", "/api/v2/frames/clients/:name/test-card", async (ctx) => {
    clients.openPaperCard(ctx.params.name, true);
    await clients.save();
    frames.openpaper.prewarm(ctx.params.name, true);
    return server.answer({ ok: true });
  }, { summary: "OpenPaper test card with this-way-up arrow and effective orientation, without an album on its next fetch; full sleep interval or night end; stays until Next, Choose or button", ok: "{ok: true}", errors: "409 wrong_type" });

  server.route("POST", "/api/v2/frames/clients/:name/comparison-card", async (ctx) => {
    const name = ctx.params.name;
    await frames.openpaper.refreshAspects(name);
    const guid = frames.openpaper.previewPhoto(name);
    if (!guid) throw new HttpError(404, "no_images", "Choose an album photo for the comparison card");
    // Playback can try its only photo again, but a comparison cannot use a passed-by file.
    if (frames.openpaper.passedBy(name).has(guid))
      throw new HttpError(503, "photo_unreadable", "This photo's file cannot be read right now. Try again later.");
    clients.openPaperCard(name, true, guid);
    await clients.save();
    frames.openpaper.prewarm(name, true);
    return server.answer({ok:true});
  }, {summary:"OpenPaper comparison card: same album crop in four labelled quarters, Feedback, Balance, Print and Current (the method until now, by name, when the photo's own is one of the three); full sleep interval or night end, until Next, Choose, button or DELETE",ok:"{ok:true}",errors:"404 no_images, 409 wrong_type, 503 photo_unreadable"});

  // --- the frame's side ------------------------------------------------------

  server.route(
    "POST",
    "/api/v2/clients/:name/pair",
    async (ctx) => {
      const status = clients.requestPairing(ctx.params.name, bearerOf(ctx.req), await ctx.body(), ctx.req.socket.remoteAddress ?? "");
      return status === "paired"
        ? { status: 200, body: { status } }
        : { status: 202, body: { status } };
    },
    {
      summary: "A frame asks to be paired; Bearer = the token it made up",
      body: '{type: "inkplate"|"ipad", code: "6 digits", release?}',
      ok: '202 {status: "pending"} until accepted in the page, then 200 {status: "paired"}',
      errors: "400 invalid_request, 401 unauthorized (no token), 409 pairing_closed",
    },
  );

  server.route(
    "GET",
    "/api/v2/clients/:name/sync",
    (ctx) => {
      auth(ctx);
      return server.answer(frames.sync(ctx.params.name, ctx.query));
    },
    {
      summary: "Settings, timing and (inkplate) the playlist. Query: battery, pct, release (or fw), photo (the id shown now; the playlist continues after it)",
      ok: "{api, now, tz, tz_name, settings, settings_rev, next_sync_in, next_sync_at, images?}",
      errors: "401 unauthorized | pairing_pending",
    },
  );

  server.route(
    "GET",
    "/api/v2/clients/:name/images/:file",
    async (ctx) => {
      const smart = auth(ctx).settings.fit === "smart";
      const png = await frames.image(ctx.params.name, ctx.params.file);
      return sendBinary(ctx, png, "image/png", "private, max-age=604800", smart && ctx.params.file !== "wedge.png" ? ctx.params.file : "");
    },
    {
      summary: "A rendered picture (<id>.png) or the calibration wedge (wedge.png), 800×600, 8 grey levels",
      ok: "image/png",
      errors: "404 unknown_image | no_images, 503 photo_unreadable",
    },
  );

  server.route(
    "GET",
    "/api/v2/clients/:name/commands",
    async (ctx) => {
      auth(ctx);
      const wait = Math.max(0, Math.min(30, Number(ctx.query.get("wait") ?? 0) || 0));
      const gone = new AbortController();
      const onClose = () => gone.abort();
      ctx.req.on("close", onClose);
      try {
        const commands = await clients.waitForCommands(ctx.params.name, wait * 1000, gone.signal);
        // The iPad's left-out lists ride along (2.3.0): a change wakes the wait, so they arrive at once.
        return server.answer({ commands, ...(clients.clients.has(ctx.params.name) ? frames.hiddenAnswer(ctx.params.name) : {}) });
      } finally {
        ctx.req.off("close", onClose);
      }
    },
    {
      summary: "Long poll for commands (iPad): held up to wait (≤30) s",
      ok: '{commands: [{id, name}]}; [] when the time is up or a newer poll took over',
    },
  );

  server.route(
    "POST",
    "/api/v2/clients/:name/state",
    async (ctx) => {
      auth(ctx);
      clients.report(ctx.params.name, await ctx.body());
      clients.stated(ctx.params.name);
      await clients.saveIfNeeded(); // carried-out commands are on disk before we confirm
      return server.answer(frames.answer(ctx.params.name));
    },
    {
      summary: "How the frame stands, what was changed at it, which commands it carried out",
      body: "{release|fw, playing, photo, position, battery, album_source (iPad: sharedstreams or photos-shared-album), settings (frame-owned types: the truth), capabilities (iPad: viewport {width,height} after rotation, settings.fit includes smart only if supported), done, ignored (keys of the last set not taken), …}",
      ok: "like sync, without images",
    },
  );

  // --- the page's side -------------------------------------------------------

  server.route("GET", "/api/v2/frames", async () => server.answer(await frames.overview()), {
    summary: "Album status and sync progress, newest photos, face and render progress, frames with their settings schema and state, open pairing requests, left-out photos",
    ok: "{album: {set, url, source, sourceLabel, transitioning, lastSyncAt, lastOkAt, lastError, photos, syncing, progress, recent}, render: {faces, frames}, zone, types, clients (each with commands: what POST …/commands takes for it; an Inkplate and an OpenPaper also paused and pauseTaken; an OpenPaper also handed: what it was handed last, {kind: photo|card|comparison|null, guid, taken?, sent?, key, geometry, look, mixing, confirmedAt} with the render's key and crop (GET …/renders/<key>.webp?g=<geometry>; null when it is cached no more as the frame got it, or its photo is gone, as guid is then) and when the frame confirmed it at a later fetch (null: handed, not confirmed), null before its first picture; upcoming: what its next timer wake brings, by the decision that wake makes, {kind: photo|card|comparison|null, guid, taken?, sent?, key, job, standIn, geometry, chosen, change, why} (key: the render it gets; job: the render made for it, render.id when that job is its own; standIn: the render it gets first while key's is not made, at a first fetch; geometry: that render's crop; chosen: the playlist's own choice, also of the photo it has; change false: that wake is answered with 304; why none|same|paused|stays|test without a change, card|choice|first|step|gone|anew with one; kind null: no picture it may show); an iPad also photoGuid: the album photo it reports, null when the album has none of that id), pairing, hidden: [{guid, scope, at, taken}]}",
  });

  server.route(
    "PUT",
    "/api/v2/frames/album",
    async (ctx) => {
      const body = await ctx.body();
      await frames.setAlbum(body.url, body.source);
      return server.answer((await frames.overview()).album);
    },
    {
      summary: "Set a public iCloud album link and source, or clear with url null",
      body: '{url: string | null, source?: "sharedstreams" | "photos-shared-album"}',
      ok: "album status",
    },
  );

  server.route(
    "POST",
    "/api/v2/frames/album/sync",
    async () => server.answer(await frames.deps.album.syncNow()),
    { summary: "Sync the album now", ok: "{ok, photos, added, removed, error?}" },
  );

  server.route(
    "POST",
    "/api/v2/frames/pairing/:name/accept",
    async (ctx) => {
      checkName(ctx.params.name);
      const body = await ctx.body();
      clients.acceptPairing(ctx.params.name, String(body.code ?? ""), ctx.req.socket.remoteAddress ?? "");
      // This change's view, a copy taken before the write: a change that comes in meanwhile is its own request's (PIXD-158).
      const view = structuredClone(frameView(ctx.params.name));
      return server.answer({ ...view, ...(await persisted()) });
    },
    {
      summary: "Accept a frame's pairing request; the code must match the one the frame shows",
      body: "{code}",
      ok: "the frame's view, answered once clients.json holds it; `warning` when it could not be written yet (in effect anyway, written again shortly; PIXD-158)",
      errors: "404 unknown_pairing, 409 type_mismatch",
    },
  );

  server.route(
    "POST",
    "/api/v2/frames/pairing/:name/reject",
    async (ctx) => {
      checkName(ctx.params.name);
      clients.rejectPairing(ctx.params.name);
      return server.answer({ ok: true, ...(await persisted()) });
    },
    { summary: "Reject a frame's pairing request", ok: "{ok: true, warning?} (warning: see accept)" },
  );

  server.route(
    "PATCH",
    "/api/v2/frames/clients/:name",
    async (ctx) => {
      checkName(ctx.params.name);
      const body = await ctx.body();
      clients.update(ctx.params.name, { displayName: body.displayName, room: body.room, settings: /** @type {any} */ (body.settings) });
      // New render settings make new pictures: render them now, before the
      // frame's next sync asks for them (its download pass is short).
      frames.prewarm(ctx.params.name);
      const view = structuredClone(frameView(ctx.params.name)); // a copy, before the write (PIXD-158)
      return server.answer({ ...view, ...(await persisted()) });
    },
    {
      summary: "Change a frame's name, room or settings: stored for e-paper frames (fit: fill, fit or smart), sent as one set command to a frame that owns its settings (iPad)",
      body: "{displayName?, room?, settings?: {key: value}}",
      ok: "the frame's view, answered once clients.json holds it; `warning` when it could not be written yet (in effect anyway, written again shortly; PIXD-158)",
      errors: "400 invalid_setting",
    },
  );

  server.route(
    "POST",
    "/api/v2/frames/clients/:name/commands",
    async (ctx) => {
      checkName(ctx.params.name);
      const body = await ctx.body();
      // An e-paper frame's slideshow is pixdcon's (PIXD-193): pause and resume are carried out here, at once, and
      // answered once clients.json holds them, like every change the page makes to a frame. Nothing is queued.
      if ((body.name === "pause" || body.name === "resume") && clients.pausable(clients.get(ctx.params.name))) {
        const paused = clients.pause(ctx.params.name, body.name === "pause");
        const view = clients.view(ctx.params.name);
        return server.answer({ name: body.name, paused, pauseTaken: view.pauseTaken === true, ...(await persisted()) });
      }
      return { status: 201, body: clients.enqueue(ctx.params.name, body.name, body.args) };
    },
    {
      summary: "Send a command to a frame. iPad (next, prev, pause, resume, set, …): queued for its poll, dropped after 30 s. Inkplate and OpenPaper take pause and resume alone, and pixdcon carries them out itself: while paused nothing advances on its own (OpenPaper: a timer wake keeps its picture and its validator, and sleeps a full interval; Inkplate: from its next sync the list is the one picture it shows), while Next, Previous, a chosen photo, a look, a setting and a button on the frame still change the picture as ever. Resume goes on where the show stood. Kept across a restart; saying the same again changes nothing",
      body: "{name, args?} (set: args = {setting: value, …})",
      ok: "201 {id, name, args?, at} queued (iPad) | 200 {name, paused, pauseTaken, warning?} carried out (Inkplate, OpenPaper; pauseTaken false: an Inkplate takes it at its next sync; warning: see PATCH)",
      errors: "400 invalid_command, 409 no_commands (an e-paper frame takes pause and resume alone) | no_set",
    },
  );

  server.route(
    "DELETE",
    "/api/v2/frames/clients/:name",
    async (ctx) => {
      checkName(ctx.params.name);
      const sent = clients.get(ctx.params.name).sent ?? [];
      clients.remove(ctx.params.name);
      // Renders only this frame or a page of it needed stop (render-jobs.js: claims).
      frames.renders.forget(ctx.params.name);
      const files = await frames.sent.discard(sent); // the photos sent to it alone go with it
      return server.answer({ ok: true, ...files, ...(await persisted()) });
    },
    { summary: "Remove a frame; its token stops working, and renders only it or a page of it needed stop. The photos sent to it are deleted", ok: "{ok: true, warning?} (warning: see accept; or a sent photo's file could not be deleted yet)" },
  );

  server.route(
    "POST",
    "/api/v2/frames/clients/:name/next",
    async (ctx) => {
      checkName(ctx.params.name);
      const body = await ctx.body();
      if (clients.get(ctx.params.name).type === "openpaper") await frames.openpaper.refreshAspects(ctx.params.name);
      const next = frames.chooseNext(ctx.params.name, body);
      if (clients.get(ctx.params.name).type === "openpaper") await clients.save();
      return server.answer({ next });
    },
    {
      summary: "Choose an e-paper frame's next photo: step or guid (null: its own order); Inkplate takes it at sync, OpenPaper at its next fetch",
      body: "{step: 1 | -1} | {photo: guid | null}",
      ok: "{next: {guid, id, previewKey, taken, index, handed, sent?} | null} (sent: true for a photo sent to this frame alone)",
      errors: "400 invalid_choice, 404 no_images, 404 unknown_photo",
    },
  );

  server.route(
    "GET",
    "/api/v2/frames/clients/:name/preview.png",
    async (ctx) => {
      checkName(ctx.params.name);
      const photo = ctx.query.get("photo");
      if (photo !== null && !/^[A-Za-z0-9-]{1,64}$/.test(photo)) throw new HttpError(404, "unknown_photo", "No such photo");
      // A sent photo that was removed is not to stay in the browser's cache.
      const shown = photo ?? (clients.get(ctx.params.name).type === "openpaper" ? frames.openpaper.previewPhoto(ctx.params.name) : null);
      // ?h= is the way the page will turn this picture: it gets one made for that way, or none.
      return sendBinary(ctx, await frames.preview(ctx.params.name, photo, ctx.query.get("h")), "image/png", isSent(shown ?? "") ? "private, no-store" : "no-cache");
    },
    {
      summary: "An e-paper frame's current picture (or ?photo=<guid>), rendered with its settings; OpenPaper PNG uses the panel's measured colours. ?h=<0|90|180|270>: only a picture made for that way of hanging",
      ok: "image/png",
      errors: "404 unknown_photo or no_images, 409 turned, 503 not_ready or photo_unreadable",
    },
  );

  server.route(
    "GET",
    "/api/v2/frames/clients/:name/wedge.png",
    async (ctx) => {
      checkName(ctx.params.name);
      return sendBinary(ctx, await frames.image(ctx.params.name, "wedge.png"), "image/png", "no-cache");
    },
    { summary: "The calibration wedge of an inkplate with its current gamma", ok: "image/png" },
  );

  server.route(
    "GET",
    "/api/v2/frames/photos/:file",
    async (ctx) => {
      const guid = ctx.params.file.replace(/\.jpg$/, "");
      if (!/^[A-Za-z0-9-]{1,64}$/.test(guid))
        throw new HttpError(404, "unknown_photo", "No such photo");
      return sendBinary(ctx, await frames.thumbnail(guid, ctx.query.get("source"), ctx.query.get("size") === "large"), "image/jpeg", isSent(guid) ? "private, no-store" : "private, max-age=86400");
    },
    {
      summary: "A small JPEG of an album photo (<photoGuid>.jpg), for the page (320 px; ?size=large: 1280 px). ?source=<smartPreview.source>: only of that version of the photo, the one its crop is for",
      ok: "image/jpeg",
      errors: "404 unknown_photo, 409 photo_changed",
    },
  );

  // --- left-out photos (PIXD-139, contract 2.3.0): the frame's routes, then the page's ---

  for (const [path, show] of /** @type {const} */ ([["hide", false], ["unhide", true]]))
    server.route(
      "POST",
      `/api/v2/clients/:name/${path}`,
      async (ctx) => {
        auth(ctx);
        const answer = frames.hideAt(ctx.params.name, await ctx.body(), show);
        await clients.save();
        return server.answer(answer);
      },
      {
        summary: show
          ? "The frame shows a left-out photo again, in the scope it names (contract 2.3.0)"
          : "The frame leaves a photo out: of itself (device) or of every frame (all); its playlist leaves it out from the next sync on (contract 2.3.0)",
        body: '{photo: <photoGuid or image id>, scope: "device"|"all"}',
        ok: '{ok: true, photo: <photoGuid>, scope}; idempotent, also for a photo no longer in the album',
        errors: "400 invalid_request, 401 unauthorized",
      },
    );

  const cropAnswer = "{guid, version, source, aspect, shape, image, mode: crop|fit, crop: {left, top, width, height}, share, rule, eyesOnThird, fallback, faces, confidence, largest, exceptions}";
  server.route("GET", "/api/v2/clients/:name/crops/:guid", async (ctx) => {
    if (auth(ctx).type !== "ipad") throw new HttpError(409, "wrong_type", "Only the iPad renders locally");
    return server.answer(await frames.crop(ctx.params.name, ctx.params.guid));
  }, { summary: "Bearer iPad smart decision for this photo and reported viewport, in EXIF-upright source pixels. Fit keeps the complete photo.", ok: cropAnswer, errors: "401 unauthorized, 404 unknown_photo, 409 wrong_type | photo_changed, 503 photo_unreadable (ask again later)" });

  server.route("GET", "/api/v2/frames/clients/:name/crops/:guid", async (ctx) => {
    checkName(ctx.params.name);
    return server.answer(await frames.crop(ctx.params.name, ctx.params.guid, undefined, reviewShape(ctx)));
  }, { summary: "Inspect Smart fill for the current shape or ?shape=portrait|landscape, including kept and ignored faces, detection turns, protected zones, eyes, crop and exceptions", ok: cropAnswer, errors: "400 invalid_shape, 404 unknown_photo, 409 photo_changed, 503 photo_unreadable" });

  server.route("PUT", "/api/v2/frames/clients/:name/crops/:guid", async (ctx) => {
    checkName(ctx.params.name);
    const result = await frames.crop(ctx.params.name, ctx.params.guid, await ctx.body(), reviewShape(ctx));
    const client = clients.get(ctx.params.name);
    if (client.type === "openpaper" && client.settings.fit === "smart") frames.prewarm(ctx.params.name);
    return server.answer({ ...result, ...(await persisted()) });
  }, { summary: "Save a manual Smart fill rectangle for this photo and current shape or ?shape=portrait|landscape, or reset to automatic with null",
    body: "{source, aspect, crop: {left, top, width, height} | null} from the inspection response, integer upright pixels",
    ok: cropAnswer + " with optional persistence warning", errors: "400 invalid_shape | invalid_crop, 404 unknown_photo, 409 photo_changed, 503 photo_unreadable" });

  server.route("POST", "/api/v2/frames/clients/:name/test-mode", async (ctx) => {
    checkName(ctx.params.name);
    const body = await ctx.body();
    clients.openPaperTestMode(ctx.params.name, body.enabled);
    const view = structuredClone(frameView(ctx.params.name));
    return server.answer({ ...view, ...(await persisted()) });
  }, {
    summary: "OpenPaper test/normal operation. Test mode sleeps 60 s, ignores night hours and never advances on a timer. Ends after 15 min without a page picture action, on low battery without USB, or manually. First normal wake holds its picture only if the frame fetched in test mode; otherwise its existing schedule stays due. Mode/deadline persist across restart.",
    body: "{enabled: boolean}",
    ok: "frame view with testMode: {startedAt, until}|null, nextFetchAt: epoch ms|null, pictureActions: [{id, kind, at, sentAt, deliveredAt, status: pending|sent|delivered|cancelled}], warning?",
    errors: "400 invalid_request, 409 wrong_type (OpenPaper only)",
  });

  server.route("GET", "/api/v2/frames/clients/:name/power", (ctx) => {
    checkName(ctx.params.name);
    const client = clients.get(ctx.params.name);
    // ?intervals=30,60,180: when it would be empty with each of them (PIXD-219). The page shows these beside the choices
    // of the interval and reckons none itself. (An empty list asks about none: a frame's page without such choices.)
    const asked = ctx.query.get("intervals");
    const list = asked === null ? null : asked === "" ? [] : asked.split(",").map((one) => (/^\d{1,4}$/.test(one) ? Number(one) : NaN));
    if (list && (list.length > 12 || list.some((minutes) => !(minutes >= 5 && minutes <= 1440))))
      throw new HttpError(400, "invalid_request", "intervals is a list of at most 12 whole minutes from 5 to 1440, separated by commas");
    return server.answer({
      power: clients.power.of(ctx.params.name, client), points: clients.power.curve(ctx.params.name, client.type),
      ...(list ? { intervals: clients.power.intervals(ctx.params.name, client, list) } : {}),
    });
  }, {
    summary: "A frame's battery: what is left, what a wake-up and a picture cost, when it is likely empty, and the record it rests on (PIXD-218). ?intervals=<minutes,…> (at most 12, each 5 to 1440; none: an empty list): also when it would be empty with each of these intervals, the frame otherwise as it is set",
    ok: "{power: as in the frame view, points: [{at, volts, percent, usb, drew}], oldest first, at most 400, intervals?: [{interval_min, empty: {likely, from, to}|null}] in the order asked; empty null where it is not reckoned (a frame that tells its own percentage, no kind of batteries, on USB)}",
    errors: "400 invalid_request, 404 unknown_client",
  });

  server.route("POST", "/api/v2/frames/clients/:name/power", async (ctx) => {
    checkName(ctx.params.name);
    const { kind, fresh } = /** @type {any} */ ((await ctx.body()).batteries ?? {});
    const client = clients.get(ctx.params.name);
    if (client.type !== "openpaper") throw new HttpError(409, "wrong_type", "This frame tells its own battery");
    if ((kind === undefined && fresh === undefined) || (kind !== undefined && !isKind(kind)) || (fresh !== undefined && fresh !== true))
      throw new HttpError(400, "invalid_request", "batteries must name a kind (alkaline, lithium or nimh), or fresh: true, or both");
    try {
      await clients.power.batteries(ctx.params.name, { ...(kind ? { kind } : {}), ...(fresh ? { fresh: true } : {}) });
    } catch {
      throw new HttpError(503, "not_saved", "That could not be saved; try again");
    }
    return server.answer({ power: clients.power.of(ctx.params.name, client) });
  }, {
    summary: "Say which batteries are in an OpenPaper, or that new ones were put in: its record starts anew then",
    body: '{batteries: {kind?: "alkaline"|"lithium"|"nimh", fresh?: true}}',
    ok: "{power}: its figures come with the frame's next wake-up", errors: "400 invalid_request, 404 unknown_client, 409 wrong_type (OpenPaper only), 503 not_saved",
  });

  server.route("GET", "/api/v2/frames/render-cache", () =>
    server.answer(frames.renders.stats()), {
    summary: "OpenPaper BMP cache, render queue, last 32 render outcomes and what failed (retry delay or fallback in force)",
    ok: "{bytes,limitBytes,entries,photos,queue,recent,failures}",
  });
  server.route("DELETE", "/api/v2/frames/render-cache", async () =>
    server.answer(await frames.openpaper.clearCache()), {
    summary: "Clear the OpenPaper render cache and re-warm active frames without changing playback", ok: "{deleted}",
  });
  server.route("GET", "/api/v2/frames/photos/:guid/renders", (ctx) =>
    server.answer(frames.openpaper.variants(ctx.params.guid)), {
    summary: "Cached variants and frames matching this photo's current settings",
    ok: "[{key,look,mixing,kind,bytes,at,frames}]",
  });
  server.route("DELETE", "/api/v2/frames/photos/:guid/renders", async (ctx) =>
    server.answer(await frames.openpaper.clearCache(ctx.params.guid)), {
    summary: "Clear one photo's OpenPaper renders across frames and re-warm active frames", ok: "{deleted}",
  });
  server.route("PATCH", "/api/v2/frames/clients/:name/photos/:guid/look", async (ctx) => {
    const {look}=await ctx.body();
    const result=frames.openpaper.setLook(ctx.params.name,ctx.params.guid,look);
    return server.answer({...result,...await persisted()});
  }, {
    summary: "Override one OpenPaper photo's look or restore the frame default",
    body: "{look: string|null}", ok: "{guid,look,warning?}", errors: "400 invalid_setting, 404 unknown_photo, 409 wrong_type",
  });

  // --- PIXD-190, what the page asks of the OpenPaper renders (openpaper-admin.js). Registered last: the async-site
  // inventory counts the routes from the top, and the rows of the ones above keep their numbers. ---

  server.route("DELETE", "/api/v2/frames/clients/:name/comparison-card", async (ctx) => {
    checkName(ctx.params.name);
    frames.openpaper.client(ctx.params.name);
    const answer = frames.renders.endComparison(ctx.params.name);
    if (answer.ended) {
      await clients.save();
      frames.openpaper.prewarm(ctx.params.name);
    }
    return server.answer(answer);
  }, { summary: "Back to the photos: end an OpenPaper comparison. The frame gets its photo again at its next fetch; pointer, order and a chosen next photo stay. A comparison render that still waits or runs stops, unless another frame needs the same picture. Idempotent", ok: "{ok: true, ended: boolean}", errors: "404 unknown_client, 409 wrong_type" });

  server.route("GET", "/api/v2/frames/clients/:name/samples", async (ctx) => {
    checkName(ctx.params.name);
    const methods = ctx.query.get("methods");
    if (methods !== null && methods !== "1") throw new HttpError(400, "invalid_request", "methods is 1 or absent");
    const consumer = ctx.query.get("consumer");
    if (consumer !== null && !CONSUMER.test(consumer)) throw new HttpError(400, "invalid_request", "consumer is 8 to 64 letters, digits, dashes or underscores");
    for (const key of ctx.query.keys()) if (key !== "methods" && key !== "consumer") throw new HttpError(400, "invalid_request", "Unknown query parameter");
    return server.answer(await frames.renders.samples(ctx.params.name, methods === "1", consumer ?? ""));
  }, { summary: "The OpenPaper frame's photo in every look, with ?methods=1 in every mixing method too: the key and state of each render. Starts the missing renders at background priority (memory guard, failure backoff; the research methods not in the first two minutes after a start) and holds them for the asking page (?consumer=<what the page calls itself>) for 15 s, renewed by asking again; a sample render that no page and no frame needs any more stops. Changes nothing for the frame", ok: "{guid, taken, turn, looks: {<look>: {id, geometry, state, progress, etaMs, error}}, methods?: {<dither>: {…}}} (geometry: the crop the cache holds that render in, null while it has none; GET …/renders/<id>.webp?g=<geometry> is that picture alone)", errors: "400 invalid_request, 404 no_images | unknown_client, 409 wrong_type" });

  server.route("GET", "/api/v2/frames/renders/:file", async (ctx) => {
    const match = /^([a-f0-9]{64})\.(webp|png)$/.exec(ctx.params.file);
    if (!match) throw new HttpError(404, "unknown_render", "No such render in the cache");
    const turn = ctx.query.get("turn") ?? "0";
    if (!["0", "90", "180", "270"].includes(turn)) throw new HttpError(400, "invalid_request", "turn is 0, 90, 180 or 270");
    // ?g=<crop>: that render in that crop alone (a frame view's handed.geometry). The cache can hold another render
    // under the same key by now; that one is not the picture asked for.
    const crop = ctx.query.get("g");
    if (crop !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(crop)) throw new HttpError(400, "invalid_request", "g is a render's crop as a frame view names it");
    const bytes = await frames.renders.picture(match[1], match[2] === "png", /** @type {0|90|180|270} */ (Number(turn)), crop);
    return sendBinary(ctx, bytes, match[2] === "png" ? "image/png" : "image/webp",
      frames.renders.keepable(match[1], Number(turn)) ? "private, max-age=31536000, immutable" : "private, no-store");
  }, { summary: "A small picture of a cached OpenPaper render, upright by ?turn (the frame's buffer turn): <key>.webp the panel from a distance (long side 640 px), <key>.png 28 × 28 of its ink dots, taken where the picture has dots to show. With ?g=<crop> (a frame view's handed.geometry) only that render in that crop: 404 once the cache holds another one under the key (a refreshed focus). The address says all of it: cacheable for good, unless it is of a sent photo, which can be removed (no-store). Made a few at a time behind every frame's fetch: 503 while too many wait or the renderer is busy (ask again)", ok: "image/webp | image/png", errors: "400 invalid_request, 404 unknown_render, 503 render_pending" });

  server.route("POST", "/api/v2/frames/renders/:key/retry", async (ctx) => {
    if (!/^[a-f0-9]{64}$/.test(ctx.params.key)) throw new HttpError(404, "unknown_render", "No failed render with that key");
    return server.answer(await frames.renders.retry(ctx.params.key));
  }, { summary: "Try a failed OpenPaper render again now: forgets its failure history (retry delay, fallback after three failures), re-warms the OpenPaper frames and starts it again when a page still holds it as a sample", ok: "{ok: true}", errors: "404 unknown_render" });
  server.route("GET", "/api/v2/frames/render-cache/photos", (ctx) => {
    const number = (/** @type {string} */ key, /** @type {number} */ fallback, /** @type {number} */ min, /** @type {number} */ max) => {
      const raw = ctx.query.get(key);
      if (raw === null) return fallback;
      const value = Number(raw);
      if (!/^\d{1,6}$/.test(raw) || value < min || value > max) throw new HttpError(400, "invalid_request", `${key} is a whole number from ${min} to ${max}`);
      return value;
    };
    return server.answer(frames.renders.cachePhotos(number("offset", 0, 0, 999_999), number("limit", 20, 1, CACHE_PAGE_MAX)));
  }, {
    summary: "The OpenPaper render cache by photo, the largest first, a page at a time; a test card's renders are the group \"test-card\"",
    ok: "{total, offset, limit, photos: [{guid, taken, bytes, renders: [{key,look,mixing,kind,bytes,at,frames}]}]}",
    errors: "400 invalid_request",
  });

  // --- PIXD-174, a photo sent to one OpenPaper frame (sent-photos.js). Uploading it changes nothing for the frame:
  // its crop, its look and its preview are asked for by its guid, as an album photo's, and POST …/next {photo: guid}
  // sends it. ---

  server.route("POST", "/api/v2/frames/clients/:name/photos", async (ctx) => {
    checkName(ctx.params.name);
    const photo = await frames.sent.take(ctx.params.name, ctx.req);
    return drafted(ctx, photo);
  }, {
    summary: "Upload one photo for this OpenPaper frame alone; it never joins the album and no other frame shows it. The answer's guid works like an album photo's in …/crops/:guid, …/photos/:guid/look, …/preview.png?photo= and …/next, which sends it: the frame shows it at its next fetch and until its next regular change, then the album goes on where it was. Kept upright, in sRGB and at most 3200 px, without any metadata. pixdcon keeps the one sent last (how long it stays, whether its date is drawn and whether the last one is kept: types.openpaper.sent of GET /api/v2/frames, the values of SENT_POLICY); one that was never sent goes after a day, or when newer ones take its place (four are kept)",
    takes: "application/octet-stream",
    body: `the file's bytes: JPEG, PNG or WebP (no HEIC), at most ${MAX_SENT_BYTES / 1024 ** 2} MB and ${MAX_SENT_PIXELS / 1e6} megapixels; its name and type are not asked for`,
    ok: "201 {guid, width, height, bytes, look: null, cropped: false, warning?}",
    errors: "400 upload_incomplete, 404 unknown_client, 409 wrong_type, 413 photo_too_large, 415 unsupported_photo | unsupported_media_type, 422 broken_photo, 500 storage_failed, 503 upload_busy",
  });
  server.route("DELETE", "/api/v2/frames/clients/:name/photos/:guid", async (ctx) => {
    checkName(ctx.params.name);
    // The frame's playback is without it at once; what is awaited is its file.
    const removed = frames.sent.remove(ctx.params.name, ctx.params.guid);
    frames.openpaper.prewarm(ctx.params.name);
    return server.answer({ ok: true, ...(await removed), ...(await persisted()) });
  }, {
    summary: "Remove a sent photo: its file, its renders, its crop and its look. If it is still to come, the frame's own order goes on; if the frame shows it, its next fetch brings the album's next photo (without an album it keeps the picture it has)",
    ok: "{ok: true, warning?} (warning: it is no longer shown, but its file or clients.json could not be changed yet; tried again shortly)", errors: "404 unknown_client | unknown_photo",
  });
  server.route("DELETE", "/api/v2/frames/clients/:name/photos/:guid/draft", async (ctx) => {
    checkName(ctx.params.name);
    return server.answer({ ok: true, ...(await frames.sent.discardDraft(ctx.params.name, ctx.params.guid)) });
  }, {
    summary: "The page closes a photo it opened: deleted when it was never chosen for the frame, kept when it was, whatever the page knows of it. Idempotent",
    ok: "{ok: true, discarded: boolean, warning?} (warning: see …/photos/:guid)", errors: "404 unknown_client",
  });
  server.route("POST", "/api/v2/frames/clients/:name/photos/:guid/copy", async (ctx) => {
    checkName(ctx.params.name);
    return drafted(ctx, await frames.sent.again(ctx.params.name, ctx.params.guid));
  }, {
    summary: "Use a sent photo again: a new draft from its file, with its look and its crops. What is changed on it does not touch the photo on the frame",
    ok: "201 {guid, width, height, bytes, look: a look or null (the frame's), cropped: whether it has a crop made by hand, warning?}", errors: "404 unknown_client | unknown_photo, 422 broken_photo (its file was damaged since), 500 storage_failed, 503 photo_unreadable | upload_busy",
  });
  // --- left-out photos from the page (PIXD-200): the album's photos without a frame, and hiding several at once ---

  server.route("GET", "/api/v2/frames/photos", () => server.answer({ photos: frames.albumPhotos() }), {
    summary: "Every photo of the album, whatever a frame leaves out or does not match: the list the page hides photos from and shows them again in (PIXD-200). It needs no frame; which of them are left out, and where, is the overview's hidden",
    ok: "{photos: [{guid, taken}]} (empty without an album)",
  });

  server.route(
    "POST",
    "/api/v2/frames/hidden/set",
    async (ctx) => {
      const answer = frames.setHidden(await ctx.body());
      return server.answer({ ...answer, ...(await persisted()) });
    },
    {
      summary: `Change what the frames show, in one step (PIXD-212): photos hidden (hide true) or shown again (hide false), each on every frame ("all", which needs no paired frame) or on the frames named. The last action counts: a photo hidden on every frame and shown again on one stays hidden on the others, by their own lists. All or nothing: one change that is not valid changes none. The lists change once: one rev, and a waiting frame is woken once. A hidden photo leaves a frame's playlist from its next sync or fetch on, the iPad gets the lists in its answers, and a choice of the photo to come next is taken back. A photo no longer in the album is taken too; a photo sent to one frame is refused. undo takes back a step, named by its id, exactly; photos changed since then stay and are answered in kept. A step asked for again under its id is answered the same and carried out once. pixdcon remembers the last ${MAX_HIDDEN_STEPS} steps, until it restarts`,
      body: `{step, rev?, changes: [{hide: true|false, frames: "all" | [<frame name>, …], photos: [<photoGuid>, …]}, …]} (at most ${MAX_HIDDEN_PHOTOS} photos in all, changes taken in order) | {step, undo: <step id>}; step: an id of the page's making, 8 to 64 letters, digits and dashes; rev: the hiddenRev the changes were worked out from, refused when it is no longer that`,
      ok: "{ok: true, rev, changed: [<photoGuid>], kept: [<photoGuid>], hidden: [{guid, scope, frame, at, taken}], warning?} (changed: the photos whose places changed; hidden: the whole list now, as in the overview; warning: see accept)",
      errors: "400 invalid_request, 404 unknown_client, 409 step_reused (the step id came before with another body) | step_unknown (the step to undo is no longer known) | hidden_changed (rev is not the lists' any more)",
    },
  );
}
