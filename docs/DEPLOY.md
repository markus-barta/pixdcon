# Deploy Guide (pixdcon)

hsb1 runs **pixdcon** (the v2 controller, Node 24) in the container `pixdcon2-edge`. v1 (the
container `pixdcon`, the image `ghcr.io/markus-barta/pixdcon`) was retired in PIXD-117 and its
code removed in PIXD-135. The same procedure is kept as the Paimos knowledge entry
`runbook/deploy-to-hsb1` on PIXD; keep the two in step.

## What runs

| What        | Value |
| ----------- | ----- |
| Host        | hsb1, `mba@192.168.1.101` on the home LAN. Its login shell is fish: send multi-line commands with `ssh … bash -s <<'EOF'` |
| Container   | `pixdcon2-edge`, host network, web page and API on port 8080 |
| Image       | `ghcr.io/markus-barta/pixdcon2:sha-<short>@sha256:<index digest>`, set as `pixdcon2EdgeImage` in nixcfg `hosts/hsb1/docker/compose-spec.nix` |
| Config      | `~/docker/mounts/pixdcon2-edge/config.json`. The directory is mounted at `/data`; the controller replaces the file atomically |
| Scenes      | `~/docker/mounts/pixdcon/scenes/` → `/data/scenes`, **read-only** in the container |
| Scene state | `~/docker/mounts/pixdcon/scenes/pixoo/.state/` → `/data/scenes/pixoo/.state` (writable; boiler history of `home3`, solar hours of `power_price`, today's and the last 60 days', one `power_price-solar-<hash>.json` per solar topic) |
| funkeykid   | Owned by project FUNK: `~/docker/mounts/funkeykid-scene/` → `/data/scenes/funkeykid`, pictures from `~/docker/mounts/funkeykid/images/`. Not deployed from this repo |
| Photo frames | `~/docker/mounts/pixdcon2-edge/frames/` → `/data/frames` (writable): album mirror, `clients.json` (frames, settings, token hashes), face boxes, rendered pictures, photos sent to one frame (`sent/`). The album link is set in the page (Photos) and kept there only |
| Generated   | `~/docker/mounts/pixdcon/generated-scenes/` → `/data/generated-scenes`, read-only. The API's scene copy (`POST /api/v2/scenes/<scene>/copy`) writes there, so it cannot write on hsb1 (not tried); make a second version as a file instead (below) |
| Secrets     | `/run/agenix/hsb1-pixdcon-env` (never read it) |

Scene paths in the config are relative to the config file: `./scenes/ulanzi/clock.js` is
`/data/scenes/ulanzi/clock.js` in the container.

> ⚠ Never `docker inspect` the container: it prints the environment with the secrets.
>
> ⚠ Never run `sudo systemctl restart compose-hsb1.service` for a pixdcon deploy. It reconciles
> the whole hsb1 stack (PIXD-107 is open to separate `pixdcon2-edge` from it). There is no
> `~/docker/docker-compose.yml`; the stack lives in nixcfg.

## Album rollback

Before switching from legacy to 2026ff, take one private, consistent backup of
`/data/frames/album/` (including `source.json`, `index.json` and `photos/`) and
`/data/frames/clients.json` together. Use **Photos → Change link** for a switch
in either direction on the current release. **Remove link** clears the mirror.

The legacy-only release cannot read the 2026ff link or its hidden IDs. For an
image rollback, coordinate the outage with FUNK and OPS. With the controller
stopped, restore **both the entire album directory and clients.json from the same
pre-switch backup** before starting the old image. Preserve permissions. This
also rolls back subsequent pairing and settings changes. Check the album count,
a rendered picture and the global and per-frame hidden lists after startup.

## Which path

| Changed | Path |
| ------- | ---- |
| `scenes/**` (a scene file, pictures next to a scene) | **A**: copy to the scene mount, hot reload |
| Which scene a display shows, settings, a new scene key | **B**: config through the API |
| `src/**`, `web/**`, `lib/**`, `assets/**`, `tools/**`, `Dockerfile`, dependencies | **C**: new image, nixcfg pin, switch by OPS |

Before any of them: a PIXD ticket with the work marker, tests green, PR merged. Tell the FUNK
session and OPS before anything that restarts the container; FUNK's scene runs in it.

The live files on hsb1 are the truth. The repo's `config.json` is a development sample, and the
live scene files can differ from the repo when someone edited them on the host.

## A. Scene file (no restart)

1. **Drift check.** The live file must equal the last merged version:

   ```bash
   git show <last deployed merge>:scenes/<type>/<s>.js | shasum -a 256
   ssh mba@192.168.1.101 "sha256sum ~/docker/mounts/pixdcon/scenes/<type>/<s>.js"
   ```

   A difference means someone edited live: stop and ask.

2. **Backup** the live file(s) outside the mount:

   ```bash
   ssh mba@192.168.1.101 bash -s <<'EOF'
   set -e
   B=~/backups/pixdcon/$(date +%Y%m%d-%H%M%S)-<ticket>; mkdir -p "$B"
   cp -a ~/docker/mounts/pixdcon/scenes/<type>/<s>.js "$B/"; echo "$B"
   EOF
   ```

3. **Copy:**

   ```bash
   scp scenes/<type>/<s>.js mba@192.168.1.101:~/docker/mounts/pixdcon/scenes/<type>/
   ```

   The watcher (`src/scenes/scenes-watcher.js`) looks at every folder that holds a
   registered scene (not at subfolders) and counts `*.js` files there; it also watches a scene's
   own `*-assets` folders, where any file counts. It waits 500 ms after the last event on a file
   and reloads a scene only when the file really changed. A picture replaced under the same file
   name still needs a container restart, because `lib/pixoo-image.js` caches decoded pictures.

4. **A new scene** also needs its key in the config (path B, whole file):
   `"scenes": {"<key>": {"path": "./scenes/<type>/<s>.js"}}`.

5. **Verify** (below).

Scenes may import `../../lib/pixoo-font.js` and `../../lib/pixoo-image.js`. `lib/` and
`assets/` come from the image, so a change there is path C.

If the new file fails, the display's `effective.phase` goes to `retrying`, and `health.lastError`
and the log name the error. Copy the backup back; it reloads the same way.

## B. Config (no restart, except `mqtt`)

The page at `http://192.168.1.101:8080` writes into the live config. Never copy a file over it.
Run these on hsb1 against `http://127.0.0.1:8080`, and print only the parts of the config you need.

**Prefer the targeted calls.** Each changes one thing in one write and leaves the rest of the
file as it is:

- **Show another scene on a display:**

  ```bash
  curl -sS -X POST http://127.0.0.1:8080/api/scene -H 'Content-Type: application/json' \
    -d '{"deviceName":"<device>","scene":"<key>"}'
  ```

  `{"ok":true}` means it runs and is saved. `"persisted":false` in the answer means it runs but
  is **not** saved (the config file is invalid, or the display exists only through an overlay)
  and will not survive a restart. A choice made this way beats and clears a stored scene overlay
  for that display. The field is `deviceName`, not `device`.

- **Name, comment, IP, enabled, preview of a display:** `POST /api/device/save` with
  `{"deviceName":"<device>","patch":{…}}`.
- **Settings of a scene on one display:** `PUT /api/v2/devices/<device>/settings/<scene>` with
  `{"set":{"<key>":<value>}}`. It stores only the keys you send (and clears their MQTT
  overlays); `"reset":["<key>"]` removes a saved key. Do not use the v1 call
  `POST /api/scene-settings/save`: it replaces the whole saved set, so every key you leave out
  is deleted.

**The whole file**, only for what has no targeted call (a new scene key, for example):
`POST /api/config/file` replaces the file with what you send and has **no conflict check**. A
change the page saved after your read is lost. So:

1. Make sure nobody uses the page meanwhile.
2. `GET /api/config/file` → keep the answer as backup in `~/backups/pixdcon/<ts>-<ticket>/`.
3. Change a copy of it.
4. Right before posting, `GET /api/config/file` again and compare it with the backup. If it
   differs, start again at step 2.
5. `POST /api/config/file` with the complete config. The server validates first and answers
   `400 invalid_config` without writing if it is wrong.
6. `GET /api/config/file` once more and keep it next to the backup as the "after" snapshot.

Rollback: `GET` the live config and compare it with the "after" snapshot. If they match, POST
the backup. If they differ, someone changed something since: carry those changes into the
backup first, then POST it, again with nobody using the page.

**Exception:** `mqtt` settings take effect only after a restart. `GET /api/v2/status` →
`controller.restartRequired` says when one is pending; restart as described under "Restart and
logs".

The controller also picks up an edit of the file on disk, but the API is the safe way: it validates first.

## C. Image

hsb1 runs a pinned image. Pulling or restarting does not change what runs.

1. Merge the PR. The workflow "Build and Push pixdcon2" (`.github/workflows/pixdcon2.yml`) builds
   `ghcr.io/markus-barta/pixdcon2:sha-<short>` for amd64 and arm64 and moves `latest`. Wait
   until it is green.
2. Read the index digest (the package is public):

   ```bash
   docker buildx imagetools inspect ghcr.io/markus-barta/pixdcon2:sha-<short> | grep -m1 '^Digest'
   ```

3. Check the image on the workstation, never on hsb1: pull it by digest in Colima and run it
   with `--network none`.
4. If the image changes scenes too, back up the live scenes and config first.
5. Give OPS the tag, the digest, the pixdcon PR and ticket, and the previous pin for rollback.
   **OPS** changes `pixdcon2EdgeImage` in a nixcfg PR and switches hsb1. Do not switch yourself.
6. After the switch: verify, then copy the scene files the change needs (path A).

**Rollback:** OPS pins the previous `sha-<short>@sha256:…` again. Old images stay in GHCR.
To a build from before "Send a photo" (PIXD-174): first remove the sent photos on the page, choose an album photo for
each frame that showed one, and wait until the page says **delivered** for it (one more fetch is not enough: its render
may not be ready). Or restore the backup of the frames state taken before the update. Else a frame that shows one starts
its album over (README, "A photo sent to one frame").

A change to code in the image needs the cross-family review gate before merge
(`paimos model resolve review-gate --author-family <yours>`). A pure scene change does not
(Markus's rule for display tweaks: implement, test, merge, deploy).

A `v<version>` tag would also publish `pixdcon2:<version>`, but hsb1 pins the `sha-` builds of
main, and `version.json` has not been bumped for pixdcon2. `GET /api/status` therefore reports the
`version.json` coordinate, not the build; the image tag in `docker ps` says which build runs.

## Verify

```bash
ssh mba@192.168.1.101 bash -s <<'EOF'
docker ps --filter name=pixdcon2-edge --format '{{.ID}} {{.Image}} {{.Status}}'
curl -s http://127.0.0.1:8080/api/v2/devices/<device>      # desired and effective scene, phase, health
docker logs --since 5m pixdcon2-edge 2>&1 | grep -E ' (WARN|ERROR) |<scene name>'
EOF
```

- A scene is running when `effective.scene` is the expected key, `effective.phase` is
  `running`, `health.state` is `online` and `health.lastFrameAt` keeps moving.
- A built-in mode (for example `builtin:clock`) shows `effective.phase` `builtin` and sends no
  frames of its own; there `health.state` `online` and a moving `health.lastContactAt` are the
  check.
- If `desired.scene.source` is `overlay`, an override (MQTT overlay) decides what the display shows
  (for `pixoo-189` the Home Assistant remote toggle). That is a setting, not a fault.
- **Picture of a display:** the page, or `GET /api/previews` as a PNG:

  ```bash
  npm ci        # once, at the repo root: the script needs sharp
  node scripts/preview-to-png.js --host 192.168.1.101:8080 --device ulanzi-56 --out /tmp/frame.png --scale 16
  ```

  Pixoo previews are the exact frame pushed; Ulanzi previews are what the device reports.

## Restart and logs

```bash
ssh mba@192.168.1.101 "docker logs -f pixdcon2-edge"      # logs
ssh mba@192.168.1.101 "docker restart pixdcon2-edge"      # same image, same env
```

A restart takes every display dark for some seconds; tell FUNK and OPS first. Recreating the
container (new image or env) is OPS's switch, never a `docker compose` call of yours.

## A second version of a scene

Run a new version next to the live one instead of overwriting it:

1. Copy the scene file under a new name and give the module a distinct `name` /
   `pretty_name`, or the page lists both under the old label. Example: `clock_with_homestats2`
   (PIXD-132).
2. A scene that keeps history needs its own state file in the copy, or both versions write the
   same one. `home2` and `home3` keep the boiler history in `BOILER_STATE_PATH`
   (`.state/home2-boiler.json`, `.state/home3-boiler.json`): give the copy
   `.state/<new name>-boiler.json`. Only `scenes/pixoo/.state/` is writable in the container.
3. Copy it to the mount (path A) and register the new key (path B, whole file). The original
   file and key stay untouched.
4. Switch one display to it with `POST /api/scene`. Going back is one `POST /api/scene` with the
   original key.
5. Land it or drop it: either the copy replaces the original (restore its `name`, point the
   display back, remove the trial key and file), or it stays as its own scene on purpose. Do not
   leave dated scratch copies behind; `scenes/` once held 19 dead `home2603xx` variants
   (PIXD-43).

## Test state through retained MQTT

Some scenes accept debug overrides on `pixdcon/debug/<key>` (a value overrides, an empty or
null payload clears):

- `pixdcon/debug/bri_override`: brightness, 1-100 for the Pixoo scenes `home`, `home2`,
  `home3`, but 1-255 for the Ulanzi scenes `clock_with_homestats`, `clock_with_homestats2`. The
  same value gives different brightness on the two kinds of display.
- `pixdcon/debug/mode_override`, `pixdcon/debug/battery_pct`, `pixdcon/debug/battery_state`:
  the two clock scenes
- `pixdcon/debug/uv_now_override`, `pixdcon/debug/uv_hourly_override` (14 hourly values
  06..19): UV tile of `home`

The topics are not per display: every display running a listening scene follows them.

```bash
H=192.168.1.101
mosquitto_pub -h $H -u smarthome -P "$MOSQUITTO_PASS" -t pixdcon/debug/bri_override -r -m 20
node scripts/preview-to-png.js --host $H:8080 --device pixoo-159 --out /tmp/bri.png --scale 8
mosquitto_pub -h $H -u smarthome -P "$MOSQUITTO_PASS" -t pixdcon/debug/bri_override -r -n   # clear: -n, not an empty -s
```

The broker password comes from 1Password; an agent never reads it from `/run/agenix`. A retained
override stays until it is cleared, so always clear it.
