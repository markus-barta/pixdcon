/**
 * Match order: Google, then Immich, then Ordner.
 */

import assert from "node:assert/strict";
import test from "node:test";
import sources from "../../../src/frames/sources/index.js";

test("the registry tries the specific shares before WebDAV", () => {
  assert.deepEqual(
    sources.map((source) => source.id),
    ["google-photos", "immich", "folder"],
  );
  assert.deepEqual(
    sources.map((source) => source.label),
    ["Google Fotos", "Immich", "Ordner"],
  );
  const samples = [
    ["https://photos.google.com/share/AlbumId1234?key=secret", "google-photos"],
    ["https://photos.app.goo.gl/ShortId1234", "google-photos"],
    ["https://photos.example/share/abcdefghij", "immich"],
    ["https://photos.example/s/wedding-day", "immich"],
    ["https://nas.example/dav/photos/", "folder"],
    ["webdavs://nas.example/photos/", "folder"],
    ["/mnt/nas/photos", "folder"],
  ];
  for (const [link, id] of samples) {
    const matches = sources.filter((source) => source.matches(link)).map((source) => source.id);
    assert.deepEqual(matches, [id]);
  }
  assert.deepEqual(
    sources.filter((source) => source.matches("https://www.icloud.com/sharedalbum/#B1aToken")).map((source) => source.id),
    [],
  );
});
