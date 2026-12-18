/** Synthetic photos3 record shapes. No Apple account, signed URLs or network. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { manualClock } from "../../src/core/clock.js";
import { AlbumSync } from "../../src/frames/album.js";
import { FramesService } from "../../src/frames/service.js";

const token = "0Synthetic_Shared-Link123";
const url = `https://photos.icloud.com/shared/album/${token}`;
const legacy = "https://www.icloud.com/sharedalbum/#B1aOldSynthetic";
const source = "photos-shared-album";
const zoneID = {
  zoneName: "SharedCollection-Synthetic",
  zoneType: "REGULAR_CUSTOM_ZONE",
  ownerRecordName: "owner",
};
const when = Date.parse("2024-01-03T12:00:00Z");
const base = "/database/1/com.apple.photos.cloud/production";
const cdn = "https://test.icloud-content.com";

/** @param {unknown} value @param {string} [type] */
const field = (value, type = "STRING") => ({ type, value });
/** @param {number} n @param {number} [kind] */
function pair(n, kind = 1) {
  const name = `m-${n}`;
  return [
    {
      recordName: `a_${n}`,
      recordType: "CPLAsset",
      fields: {
        masterRef: field({ recordName: name }, "REFERENCE"),
        assetDate: field(when + n * 86400000, "TIMESTAMP"),
      },
    },
    {
      recordName: name,
      recordType: "CPLMaster",
      fields: {
        dataClassType: field(kind, "INT64"),
        resOriginalFileType: field("public.heic"),
        resOriginalWidth: field(4032, "INT64"),
        resOriginalHeight: field(3024, "INT64"),
        resOriginalRes: field({ downloadURL: cdn + "/native.heic" }, "ASSETID"),
        resJPEGFullWidth: field(40, "INT64"),
        resJPEGFullHeight: field(30, "INT64"),
        resJPEGFullFileType: field("public.jpeg"),
        resJPEGFullRes: field(
          { downloadURL: cdn + "/full/" + n + "/${f}?sig=fixture" },
          "ASSETID",
        ),
        resJPEGMedWidth: field(20, "INT64"),
        resJPEGMedHeight: field(15, "INT64"),
        resJPEGMedFileType: field("public.jpeg"),
        resJPEGMedRes: field({ downloadURL: cdn + "/medium/" + n }, "ASSETID"),
      },
    },
  ];
}

/** @param {import("node:test").TestContext} t */
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "pixd-album-source-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jpeg = await sharp({
    create: { width: 40, height: 30, channels: 3, background: "blue" },
  })
    .jpeg()
    .toBuffer();
  const clock = manualClock(when);
  /** @type {string[]} */
  const lines = [];
  /** @param {string} text */
  const log = (text) => {
    lines.push(text);
  };
  const logger = { warn: log, error: log, debug: log, info: log };
  const state = {
    error: "",
    large: false,
    available: 200,
    partition: "https://p12-ckdatabasews.icloud.com:443",
    resolves: 0,
    expiredQuery: 0,
    expiredDownload: 0,
    ranks: /** @type {number[]} */ ([]),
    gets: /** @type {string[]} */ ([]),
    observe: () => {},
  };
  /** @type {typeof fetch} */
  async function fake(input, init) {
    const link = new URL(String(input));
    if (link.pathname.endsWith("/webstream"))
      return Response.json({
        photos: [
          {
            photoGuid: "OLD",
            dateCreated: new Date(when).toISOString(),
            derivatives: { a: { width: 20, height: 15, checksum: "old" } },
          },
        ],
      });
    if (link.pathname.endsWith("/webasseturls"))
      return Response.json({
        items: {
          old: { url_location: "test.icloud-content.com", url_path: "/old" },
        },
      });
    if (link.origin === cdn) {
      state.observe();
      state.gets.push(link.pathname);
      if (
        state.expiredDownload &&
        link.pathname.includes("/1/") &&
        link.searchParams.get("sig") === "fixture1"
      )
        return new Response(null, { status: state.expiredDownload });
      if (state.large && Number(link.pathname.split("/")[2]) >= state.available)
        return new Response(null, { status: 403 });
      if (state.error === "download" && link.pathname.includes("/1/"))
        return new Response(null, { status: 403 });
      if (state.error === "badJPEG" && link.pathname.startsWith("/full/"))
        return new Response(new Uint8Array([255, 216, 255]));
      return new Response(new Uint8Array(jpeg));
    }
    const body = JSON.parse(String(init?.body));
    assert.equal(link.searchParams.get("sharing_url_key"), token);
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    if (link.pathname === base + "/public/records/resolve") {
      state.resolves++;
      assert.equal(link.hostname, "ckdatabasews.icloud.com");
      assert.deepEqual(body, { shortGUIDs: [{ value: token }] });
      if (state.error === "404") return new Response(null, { status: 404 });
      if (state.error === "login")
        return Response.json({ results: [{ requireAppleLogin: true }] });
      if (state.error === "missing")
        return Response.json({
          results: [
            {
              shortGUID: { value: token },
              reason: "Record not found",
              serverErrorCode: "NOT_FOUND",
              minimallyResolved: false,
              requireAppleLogin: false,
            },
          ],
        });
      return Response.json({
        results: [
          {
            containerIdentifier: "com.apple.photos.cloud",
            databaseScope: "SHARED",
            zoneID,
            share: { recordName: "fixture" },
            minimallyResolved: false,
            requireAppleLogin: false,
            anonymousPublicAccess:
              state.error === "private"
                ? undefined
                : {
                    databasePartition: state.partition,
                    token: "fixture-access+" + state.resolves,
                    tokenTTL: 1200000,
                    resolvedPartitionNumber: 12,
                  },
          },
        ],
      });
    }
    assert.equal(link.hostname, "ckdatabasews.icloud.com");
    assert.equal(
      link.searchParams.get("publicAccessAuthToken"),
      "fixture-access+" + state.resolves,
    );
    assert.equal(link.pathname, base + "/shared/records/query");
    assert.deepEqual(body.zoneID, zoneID);
    if (body.query.recordType === "HyperionIndexCountLookup") {
      assert.deepEqual(body.query.filterBy[0].fieldValue.value, [
        "CPLAssetByAddedDate",
      ]);
      return Response.json({
        records: [
          {
            recordType: "IndexCountResult",
            fields: {
              itemCount: field(
                state.error === "empty" ? 0 : state.large ? 204 : 4,
                "INT64",
              ),
            },
          },
        ],
      });
    }
    assert.equal(body.query.recordType, "CPLAssetAndMasterByAddedDate");
    assert.equal(body.resultsLimit, 50);
    for (const key of [
      "masterRef",
      "dataClassType",
      "assetDate",
      "resOriginalRes",
      "resJPEGMedRes",
    ])
      assert.ok(body.desiredKeys.includes(key));
    assert.equal(body.query.filterBy[0].fieldValue.value, "ASCENDING");
    const rank = body.query.filterBy[1].fieldValue.value;
    state.ranks.push(rank);
    if (rank > 0 && state.expiredQuery && state.resolves === 1)
      return new Response(null, { status: state.expiredQuery });
    if (state.large) {
      const records = [];
      for (let n = rank; n < Math.min(204, rank + 25); n++)
        records.push(...pair(n, n < 200 ? 1 : 2));
      return Response.json({ records });
    }
    if (rank === 0 || state.error === "duplicate") {
      const [a, m] = pair(0);
      const [v, w] = pair(2, 2);
      if (state.error === "original") {
        const fields = {
          ...m.fields,
          resOriginalFileType: field("public.jpeg"),
          resOriginalRes: field(
            { downloadURL: cdn + "/original/${f}?e=1700000000" },
            "ASSETID",
          ),
        };
        return Response.json({
          records: [{ ...m, fields }, w, a, v],
          continuationMarker: "next",
        });
      }
      return Response.json({
        records: [a, v, w, m],
        continuationMarker: "next",
      });
    }
    if (state.error === "page") return new Response(null, { status: 404 });
    if (state.error === "truncated") return Response.json({ records: [] });
    const [a, m] = pair(1);
    const fields = {
      ...m.fields,
      resJPEGFullRes:
        state.error === "original"
          ? undefined
          : field(
              {
                downloadURL: cdn + "/full/1/${f}?sig=fixture" + state.resolves,
              },
              "ASSETID",
            ),
    };
    return Response.json({ records: [a, { ...m, fields }, ...pair(3, 3)] });
  }
  const make = () =>
    new AlbumSync({
      dir,
      logger,
      fetch: fake,
      retryDelayMs: 0,
      startDelayMs: 60000,
    });
  t.after(() =>
    assert.doesNotMatch(
      lines.join(" "),
      /fixture-access|sig=fixture|0Synthetic/,
    ),
  );
  return { dir, clock, logger, state, lines, make, album: make() };
}

test("source choice validates the link before changing the mirror and persists explicit choices", async (t) => {
  const { album, make, dir } = await setup(t);
  album.setSource(legacy, "sharedstreams");
  assert.equal(make().status().sourceLabel, "iCloud (legacy)");
  assert.equal(
    JSON.parse(await readFile(join(dir, "source.json"), "utf8")).source,
    "sharedstreams",
  );
  assert.throws(
    () => album.setSource(url, "sharedstreams"),
    /iCloud \(2026ff\)/,
  );
  assert.throws(() => album.setSource(legacy, source), /iCloud \(legacy\)/);
  for (const bad of [
    url.replace("https:", "http:"),
    url.replace("com/", "com.example/"),
    url + "/extra",
    url.replace("photos.", "user@photos."),
  ])
    assert.throws(() => album.setSource(bad, source), /Unsupported/);
  assert.equal(make().status().url, legacy);
  album.setSource(url + "/?ignored=yes");
  assert.equal(make().status().url, url);
  assert.equal(make().status().source, source);
  assert.equal((await stat(join(dir, "source.json"))).mode & 0o777, 0o600);
});

test("photos3 pages advance by assets, join by reference, prefer full JPEG and keep stable IDs", async (t) => {
  const { album, state, make, lines, dir } = await setup(t);
  album.setSource(url, source);
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    added: 2,
    removed: 0,
    photos: 2,
  });
  assert.deepEqual(state.ranks, [0, 2]);
  assert.deepEqual(state.gets, ["/full/0/photo.jpg", "/full/1/photo.jpg"]);
  assert.match(lines.join(" "), /2 photos, 1 videos skipped, 1 unusable/);
  assert.equal(album.status().sourceLabel, "iCloud (2026ff)");
  assert.ok(album.status().lastOkAt);
  const photos = album.photos();
  assert.match(photos[0].guid, /^[0-9A-F]{32}$/);
  assert.deepEqual(
    photos.map((p) => [p.width, p.height, p.taken]),
    [
      [40, 30, "2024-01-03"],
      [40, 30, "2024-01-04"],
    ],
  );
  assert.equal((await stat(photos[0].file)).mtimeMs, when);
  const restarted = make();
  assert.equal((await restarted.syncNow()).added, 0);
  assert.deepEqual(restarted.photos(), photos);
  assert.equal(state.gets.length, 2);
  assert.doesNotMatch(
    await readFile(join(dir, "index.json"), "utf8"),
    /fixture-access|icloud|0Synthetic/,
  );
  for (const error of ["404", "missing", "page", "duplicate", "truncated"]) {
    state.error = error;
    assert.equal((await restarted.syncNow()).ok, false);
    assert.deepEqual(restarted.photos(), photos);
    assert.ok(restarted.status().lastError);
  }
  state.partition = "https://ckdatabasews.icloud.com.invalid";
  assert.match((await restarted.syncNow()).error ?? "", /partition/);
});

test("photos3 prefers original JPEG, uses JPEGMed for HEIC and records decoded dimensions", async (t) => {
  const { album, state } = await setup(t);
  album.setSource(url);
  state.error = "original";
  assert.ok((await album.syncNow()).ok);
  assert.deepEqual(state.gets, ["/original/photo.jpg", "/medium/1"]);
  assert.deepEqual(
    album.photos().map((p) => [p.width, p.height]),
    [
      [40, 30],
      [40, 30],
    ],
  );
});

test("photos3 explains invite-only sharing in status and log, preserving the mirror", async (t) => {
  const { album, state, lines } = await setup(t);
  album.setSource(legacy);
  assert.ok((await album.syncNow()).ok);
  const before = album.photos();
  album.setSource(url);
  for (const error of ["missing", "login", "private"]) {
    state.error = error;
    assert.equal((await album.syncNow()).ok, false);
    const hint =
      /Album verlangt Anmeldung – in den Freigabeoptionen ‚Alle mit dem Link‘ wählen/;
    assert.match(album.status().lastError ?? "", hint);
    assert.match(lines.at(-1) ?? "", hint);
    assert.deepEqual(album.photos(), before);
  }
  assert.equal(state.ranks.length, 0);
});

for (const status of [401, 403, 410]) {
  test(`photos3 restarts paging with a new token after HTTP ${status}`, async (t) => {
    const { album, state } = await setup(t);
    album.setSource(url);
    state.expiredQuery = status;
    assert.ok((await album.syncNow()).ok);
    assert.equal(state.resolves, 2);
    assert.deepEqual(state.ranks, [0, 2, 0, 2]);
    assert.equal(state.gets.length, 2);
  });

  test(`photos3 refreshes a signed URL after HTTP ${status} without downloading completed photos twice`, async (t) => {
    const { album, state } = await setup(t);
    album.setSource(url);
    state.expiredDownload = status;
    assert.deepEqual(await album.syncNow(), {
      ok: true,
      photos: 2,
      added: 2,
      removed: 0,
    });
    assert.equal(state.resolves, 2);
    assert.deepEqual(state.gets, [
      "/full/0/photo.jpg",
      "/full/1/photo.jpg",
      "/full/1/photo.jpg",
    ]);
    assert.equal((await album.syncNow()).added, 0);
    assert.equal(state.resolves, 3);
    assert.equal(state.gets.length, 3);
  });
}

test("photos3 falls back after invalid JPEG bytes and never stores HEIC", async (t) => {
  const { album, state } = await setup(t);
  album.setSource(url);
  state.error = "badJPEG";
  assert.ok((await album.syncNow()).ok);
  assert.deepEqual(state.gets, [
    "/full/0/photo.jpg",
    "/medium/0",
    "/full/1/photo.jpg",
    "/medium/1",
  ]);
});

test("legacy migration keeps the old index through 404, partial downloads and restart, then migrates a unique hidden photo", async (t) => {
  const { album, state, make, dir, logger, clock } = await setup(t);
  album.setSource(legacy);
  assert.ok((await album.syncNow()).ok);
  const old = album.photos();
  album.setSource(url, source);
  assert.deepEqual(album.photos(), old);
  for (const error of ["404", "missing", "empty", "page", "download"]) {
    state.error = error;
    const result = await album.syncNow();
    assert.equal(result.ok, false);
    assert.equal(result.removed, 0);
    assert.deepEqual(album.photos(), old);
    assert.deepEqual(make().photos(), old);
    assert.ok((await stat(old[0].file)).size);
  }
  const again = make();
  assert.equal(again.status().transitioning, true);
  const frames = new FramesService({
    dir,
    album: again,
    logger,
    clock,
    render: {
      focus: async () => ({ box: null, faces: 0 }),
      renderEink: async () => Buffer.alloc(0),
      renderWedge: async () => Buffer.alloc(0),
      thumbnail: async () => Buffer.alloc(0),
    },
  });
  await frames.start();
  try {
    frames.clients.hide("paper", "OLD", "all");
    state.error = "";
    state.gets = [];
    state.observe = () => assert.deepEqual(again.photos(), old);
    assert.deepEqual(await again.syncNow(), {
      ok: true,
      photos: 2,
      added: 1,
      removed: 1,
    });
    assert.deepEqual(state.gets, ["/full/1/photo.jpg"]);
    assert.equal(again.status().transitioning, false);
    assert.deepEqual(make().photos(), again.photos());
    assert.equal((await readdir(join(dir, "photos"))).length, 2);
    assert.deepEqual(frames.clients.hiddenLists("paper").all, [
      again.photos()[0].guid,
    ]);
  } finally {
    await frames.stop();
  }
});

test("photos3 migration stages 200 photos privately until the 90% boundary, then retries only the remainder", async (t) => {
  const { album, state, make } = await setup(t);
  album.setSource(legacy);
  assert.ok((await album.syncNow()).ok);
  state.large = true;
  state.available = 179;
  album.setSource(url);
  const first = await album.syncNow();
  assert.equal(first.ok, false);
  assert.equal(first.added, 179);
  assert.equal(first.removed, 0);
  assert.deepEqual(
    make()
      .photos()
      .map((p) => p.guid),
    ["OLD"],
  );
  const ranks = [0, 25, 50, 75, 100, 125, 150, 175, 200];
  assert.deepEqual(state.ranks, [...ranks, ...ranks]);
  state.available = 180;
  const second = await album.syncNow();
  assert.equal(second.ok, false);
  assert.equal(second.added, 1);
  assert.equal(second.removed, 1);
  assert.equal(make().photos().length, 180);
  state.available = 200;
  state.gets = [];
  const last = await album.syncNow();
  assert.deepEqual(last, { ok: true, photos: 200, added: 20, removed: 0 });
  assert.equal(state.gets.length, 20);
});

test("choosing the original link before cutover recovers the existing index", async (t) => {
  const { album, make, state } = await setup(t);
  album.setSource(legacy);
  assert.ok((await album.syncNow()).ok);
  const before = album.photos();
  album.setSource(url);
  state.error = "missing";
  assert.match((await album.syncNow()).error ?? "", /NOT_FOUND/);
  album.setSource(legacy, "sharedstreams");
  assert.deepEqual(make().photos(), before);
  assert.equal(album.status().transitioning, false);
});
