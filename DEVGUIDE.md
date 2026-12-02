# pixdcon Development Guide

## Why pixdcon?

**pidicon** (v3.2.1, the predecessor) became too complex:

- 196 tests, Web UI (Vue 3 + Vuetify), MQTT integration
- Scene manager with scheduling, usage tracking, favorites
- Multi-device support, watchdog monitoring
- **Maintenance overhead exceeded net-worth**

**pixdcon** is a back-to-basics approach:

- Config-file driven (no heavy UI)
- Simple render loop
- Minimal dependencies
- Easy to maintain
- Target: Ulanzi/AWTRIX + Pixoo64

## Architecture

```
config.json
  -> ConfigLoader (validates + loads)
        -> ConfigOverlay (MQTT retained overlay layer)
              -> RenderLoop (per device)
                    -> SceneLoader (loads scene modules)
                          -> DeviceDriver (Ulanzi/Pixoo)
```

### Design Decisions

**Web UI (lightweight):**

- Node `http.createServer`, port 8080
- Inline SPA: DaisyUI + Alpine.js CDN (no build step)
- Per-device scene list, mode control (play/pause/stop)
- Per-device live preview: Pixoo mirrors runtime buffer, Ulanzi polls AWTRIX `/api/screen`
- Device config can also persist `displayName`, `comment`, and `preview` UI settings
- Scenes can declare `settingsSchema`; per-device per-scene values persist in `device.sceneSettings`
- Config file write + MQTT overlay support

**Simple Scene Contract:**

**Pixoo image overlays:**

- Pixoo scenes can draw transparent PNG overlays by decoding them with `sharp`
- helper: `lib/pixoo-image.js`
- intended use: preload/cache small pixel-art assets in `init()`, then alpha-blit during `render()`
- current production use: `scenes/pixoo/home.js` uses 7×7 PNG assets for Nuki icons (open/closed/stale/transition) with a separate offline dot

```javascript
export default {
  name: "my-scene",
  settingsSchema: {
    speed_ms: {
      type: "int",
      label: "Speed (ms)",
      group: "Timing",
      default: 1000,
      min: 100,
      max: 10000,
      step: 100,
    },
  },

  async render(device) {
    await device.drawCustom({ text: "Hi", color: "#00FF00" });
    return 1000; // ms until next call, or null to end scene
  },
};
```

**Config-Driven:**

```json
{
  "devices": [
    {
      "name": "ulanzi-01",
      "type": "ulanzi",
      "ip": "192.168.1.56",
      "scenes": ["clock"],
      "sceneSettings": {
        "clock": {
          "text_color": "#00FF00",
          "show_seconds": true
        }
      },
      "minFrameMs": 500
    },
    {
      "name": "pixoo-01",
      "type": "pixoo",
      "ip": "192.168.1.159",
      "scenes": ["home"],
      "minFrameMs": 500,
      "maxPowerCycles": 10,
      "powerCyclePlugin": {
        "topic": "z2m/your/plug/set",
        "offPayload": "{\"state\":\"OFF\"}",
        "onPayload": "{\"state\":\"ON\"}",
        "offWaitMs": 10000,
        "onWaitMs": 30000
      }
    }
  ],
  "scenes": {
    "clock": { "path": "./scenes/ulanzi/clock.js" },
    "home": { "path": "./scenes/pixoo/home.js" }
  }
}
```

## Project Structure

```
pixdcon/
├── src/
│   ├── index.js          # Main entry: MQTT, hot reload, device startup
│   └── render-loop.js    # Per-device scene loop, backoff, circuit breaker, power-cycle
├── lib/
│   ├── collectors/
│   │   ├── ping-collector.js       # ICMP ping poller for health scenes
│   │   └── rpc-collector.js        # Shelly Gen2 RPC + HTTP liveness poller
│   ├── config-loader.js            # Config validation + loading
│   ├── config-overlay.js           # MQTT-retained overlay layer (merges on top of file config)
│   ├── config-watcher.js           # fs.watch hot reload (500ms debounce)
│   ├── mqtt-service.js             # MQTT publishing + shared scene subscription fan-out
│   ├── pixoo-driver.js             # Pixoo64 HTTP API driver (64×64 pixel buffer)
│   ├── pixoo-font.js               # Embedded 3×5 bitmap font for Pixoo
│   ├── pixoo-image.js              # PNG loader/alpha-blitter using sharp
│   ├── scene-loader.js             # Dynamic scene imports, per-device cache, init/destroy hooks
│   ├── scene-settings-service.js   # Schema-driven per-device/per-scene settings
│   ├── scenes-watcher.js           # Watches scene dirs for .js changes → hot-reload
│   ├── ulanzi-driver.js            # Ulanzi/AWTRIX HTTP API driver (32×8)
│   └── web-server.js               # Lightweight HTTP admin UI on port 8080
├── scenes/
│   ├── pixoo/
│   │   ├── home.js        # 3-row smart home dashboard: Nuki/doors/skylights/energy/media + keyboard status
│   │   ├── home2.js       # home with a boiler day chart (jhw2211/health/boiler) instead of UV; history in .state/home2-boiler.json;
│   │   │                  #   heating = z2m/bz/powercontrol/boiler power ≥ boiler_heating_w (red marker, red dot rising past the bar;
│   │   │                  #   heating_fps sets its frame rate, needs the device's minFrameMs ≤ 1000/fps); pool/roof temps beside TE/OL
│   │   ├── home3.js       # home v3: no title bar; Model X + Sonnen batteries (photo backgrounds in home3-assets/),
│   │   │                  #   Nuki charging cables, DT/TE row, media with Sync Box link (PIXD-69)
│   │   └── health.js      # 4-tab network/device health dashboard (legacy/low priority)
│   └── ulanzi/
│       ├── clock_with_homestats.js  # Clock + Nuki/doors/battery/skylights (production)
│       ├── clock_with_homestats2.js # Badezimmer version (PIXD-132): HH:MM with a fading colon, boiler temperature
│       │                            #   (red + triangle up while heating), compact door states, battery filling from its nub;
│       │                            #   one draw command per frame, one frame per frame_ms (default 1 s)
│       ├── clock.js                 # Simple HH:MM:SS clock
│       └── test-pattern.js          # Animated dot for display verification
├── assets/
│   └── pixoo/
│       ├── nuki-closed.png          # 7×7 Nuki locked state icon
│       ├── nuki-open.png            # 7×7 Nuki unlocked state icon
│       ├── nuki-stale.png           # 7×7 Nuki unknown/stale state icon
│       ├── nuki-transition.png      # 7×7 Nuki locking/unlocking state icon
│       └── icons/
│           ├── pc-on.png            # 7×7 PC powered on
│           ├── pc-off.png           # 7×7 PC off
│           ├── ps5-on.png           # 7×7 PS5 powered on
│           ├── ps5-standby.png      # 7×7 PS5 standby
│           ├── tv-on.png            # 7×7 TV powered on
│           └── tv-standby.png       # 7×7 TV standby
├── generated-scenes/      # Cloned/detached scene copies (mounted writable on hsb1)
├── docs/
│   ├── AWTRIX-API.md      # Full AWTRIX HTTP API reference
│   ├── PIXOO-API.md       # Pixoo HTTP API + icon design notes
│   ├── DEBUG.md           # Debugging guide incl. MQTT stale-state investigation history
│   └── DEPLOY.md          # Deployment paths and ops reference
├── scripts/
│   ├── awtrix-rescue.sh        # AP-mode device re-provision
│   ├── build-and-push.sh       # Local Docker build + push (fallback)
│   └── preview-to-png.js       # Render scene preview to PNG
├── .github/workflows/
│   └── build-and-push.yml      # CI: multi-platform build → GHCR on push to main
├── +agents/              # Agent rules and slash commands
├── .env.example          # Env var reference (MOSQUITTO_*)
├── .dockerignore         # Excludes devenv, secrets, docs from image
├── devenv.nix            # Nix dev environment
├── Dockerfile            # Container build
├── docker-compose.example.yml  # Example compose with all mounts
└── config.example.json   # Config template with sceneSettings example
```

## Scene Scheduling — How It Works

A scene's `render()` function controls its own timing by returning the number of
milliseconds to wait before the next call:

```
render() called
  → draws to display
  → returns 1000          # sleep 1000ms (subject to minFrameMs floor)
render() called again
  → draws to display
  → returns 1000
...
render() returns null     # scene is done → advance to next scene
```

**Key points:**

- `return 1000` → redraw every second
- `return 200` → redraw ~5× per second (animation)
- `return null` → scene ends, render loop moves to next scene
- Multiple scenes cycle in order: when one returns `null`, the next starts
- On error, backoff kicks in (1s → 2s → 4s → … → 10min cap), scene retries

## Scene Settings System

- Scene modules can expose `settingsSchema` for typed UI/runtime settings
- Persisted values live under `devices[].sceneSettings[sceneName]` in `config.json`
- Effective value precedence: scene default -> persisted config -> retained MQTT overlay
- Live overlay topics stay per-device and per-scene: `pixdcon/<device>/<scene>/settings/<key>`
- Web UI can edit persisted settings, set/clear overlay values, and clone/detach scenes into `generated-scenes/`

### Device saves and scene choices (PIXD-75)

- `POST /api/scene {deviceName, scene}` saves the scene and clears only that
  device's structural scene overlay: the retained `overlay/device/<name>/scene`
  topic, the blob device's `scene` (or legacy `scenes`) field, and local overlay
  state. Scene-setting overlays remain unchanged. One `[Overlay] cleared scene
  overlay for <device> (UI choice <scene>)` line identifies the operation.
- Both device Save buttons use `POST /api/device/save {deviceName, patch}`.
  Allowed patch fields: `displayName`, `comment`, `ip`, `scene`, `enabled`, and
  `preview` (`showGrid`, `pollMs`). The browser compares edits with its last
  effective device baseline; unchanged overlay values are omitted. The server
  merges into the latest raw file, including partial preview fields, validates,
  then saves. Hidden/disabled devices and unrelated file fields are preserved.
  A scene patch uses the same overlay clear as `/api/scene`. Devices absent from
  the file return 404; a missing file is never recreated from effective config.
- File writes and scene clears share the daemon's lifecycle queue with reloads.
  The base config updates before publishing clears. Empty clears that remove
  nothing and our own blob echoes do not reload devices; the file watcher
  performs the single full reload for a saved scene choice. If disk JSON is
  malformed, `/api/scene` returns `persisted: false`, keeps the file untouched,
  and updates the live scene and in-memory base so later overlay reloads retain
  that choice (until restart or a newer scene command).
  All config writes validate before truncating and writing the existing file
  in place, preserving the inode watched by `ConfigWatcher` and used by the
  production single-file Docker bind mount. Symlinks follow their target;
  existing ownership and permissions stay intact without chown or rename.
  The lifecycle queue serializes writes and reloads, but writes are not
  crash-atomic: an interrupted write can leave incomplete JSON on disk.
- Offline scene choices remove local overlay fields immediately. Granular
  retained clears queue in memory, use QoS 1, retry each second while connected,
  and survive reconnect until acknowledged. Late retained scene packets are
  suppressed until that topic's empty clear echo arrives; broker per-topic
  ordering then permits genuinely newer retained HA choices. Blob suppression
  has a separate guard until its sanitized echo (or a snapshot with no scene
  fields), because granular and blob echoes may arrive independently. A later
  live MQTT scene command can intentionally establish a new overlay. On
  reconnect a blob is read from the fresh retained replay, stripped of only those scene fields,
  then republished; an offline whole-blob snapshot is never replayed. Blob
  writes use QoS 0 with local send-error retries, so mqtt.js cannot resend an
  old whole blob after reconnect. Pending clears and suppression are not
  durable across daemon restarts: restarting before the broker clears finish
  can expose the old retained overlay again. The file choice remains saved.
- `GET /api/status` includes `deviceScenes`, keyed by device name. One-second
  status polling updates each card's scene and its Alpine `x-model` binding;
  responses predating a UI choice and missing devices during reload are
  ignored for scene updates. Per-option `:selected` bindings select options
  rendered late inside optgroups, including built-ins from `refreshScenes()`.
  Array order never identifies a device. The DOM regression uses jsdom and real
  Alpine, with no network requests.

**Example cadences:**
| Scene | Return value | Effect |
|-------|-------------|--------|
| clock | `1000` | Redraws every second, runs forever |
| animation | `100` | ~10 FPS, runs forever |
| notification | `null` | Shows once then hands off to next scene |

## Frame-Rate Throttling (minFrameMs)

Each device has an optional `minFrameMs` setting (default: `500`). This enforces
a minimum wall-clock time between frame starts, **accounting for render time**:

```
sleepMs = max(scene_delay, max(0, minFrameMs − renderTime))
```

- Render takes 50ms, scene returns 1000ms → sleep 1000ms (scene wins)
- Render takes 50ms, scene returns 100ms, minFrameMs=500 → sleep 450ms (floor enforced)
- Render takes 600ms, minFrameMs=500 → sleep scene_delay (render already exceeded floor)

Set `minFrameMs: 0` to disable throttling entirely.

## Error Handling & Power-Cycle Recovery

### Circuit Breaker

After 10 consecutive render errors, the circuit opens. Behaviour depends on
whether `powerCyclePlugin` is configured for the device:

**Without powerCyclePlugin:**

- Sleep 10 minutes, reset counter, retry

**With powerCyclePlugin:**

1. Publish `offPayload` to the z2m plug topic → wait `offWaitMs` (default 10s)
2. Publish `onPayload` → wait `onWaitMs` (default 30s, device reboot time)
3. Mark driver as uninitialized → reset error counter → retry render
4. On successful render: `powerCycleCount` resets (device healthy again)
5. After `maxPowerCycles` (default 10) failed cycles with no recovery: device
   marked `"dead"`, render loop stops permanently

### powerCyclePlugin config

```json
"powerCyclePlugin": {
  "topic":      "z2m/wz/plug/zisp32/set",
  "offPayload": "{\"state\":\"OFF\"}",
  "onPayload":  "{\"state\":\"ON\"}",
  "offWaitMs":  10000,
  "onWaitMs":   30000
}
```

Requires `mqttService` to be connected. If MQTT is unavailable, power-cycle is
skipped and the loop falls back to the 10-minute sleep.

---

## Development Workflow

### 1. Setup

Use Node 22 (matching `devenv.nix` and `node:22-alpine`).

```bash
cd ~/Code/pixdcon
npm install
npm run dev   # runs with --watch (auto-restarts on src changes)
```

### 2. Track Work in PPM

All tasks live in PPM (`pm.barta.cm`, project key `PIXD`, id 13). Create issues via the API or web UI — no repo backlog files. See `AGENTS.md` for the curl recipes. Reference issue keys in commit subjects.

### 3. Scene CRUD

#### CREATE a scene

1. Create `scenes/pixoo/my-scene.js` or `scenes/ulanzi/my-scene.js`:

```javascript
export default {
  name: "my-scene",
  description: "What this scene does",

  async render(device) {
    await device.drawCustom({
      text: "Hello!",
      color: "#00FF00",
      center: true,
    });

    return 1000; // redraw every second (or null to end scene)
  },
};
```

2. Register it in `config.json`:

```json
{
  "devices": [
    {
      "name": "ulanzi-56",
      "type": "ulanzi",
      "ip": "192.168.1.56",
      "scenes": ["clock", "my-scene"],
      "minFrameMs": 500
    }
  ],
  "scenes": {
    "clock": { "path": "./scenes/ulanzi/clock.js" },
    "my-scene": { "path": "./scenes/ulanzi/my-scene.js" }
  }
}
```

3. On hsb1, copy the file to the scene mount and register the key through the API
   (`docs/DEPLOY.md` paths A and B). Both take effect without a restart.

#### READ / inspect a scene

```bash
# Watch the production logs
ssh mba@192.168.1.101 "docker logs -f pixdcon2-edge"

# What a display should show and what it shows (desired/effective scene, phase, health)
ssh mba@192.168.1.101 "curl -s http://127.0.0.1:8080/api/v2/devices/ulanzi-56"

# Live view in browser (AWTRIX built-in)
open http://192.168.1.56/screen

# Web page
open http://192.168.1.101:8080
```

#### UPDATE a scene (on hsb1)

hsb1 runs pixdcon v2 in the container `pixdcon2-edge`. Config and scenes live on two host
mounts (full table in `docs/DEPLOY.md`):

```
~/docker/mounts/pixdcon2-edge/   →  /data/          (rw; config.json, replaced atomically by v2)
~/docker/mounts/pixdcon/scenes/  →  /data/scenes/   (read-only in the container)
├── ulanzi/
└── pixoo/                          (pixoo/.state/ is mounted writable for home3)
```

Scene paths in the config are relative to the config file (e.g. `./scenes/ulanzi/clock.js` → `/data/scenes/ulanzi/clock.js`).
The image (`/app/`) holds the application, `lib/` and `assets/`; a change there needs a new image.

**Scene file (no restart):** drift check, backup, then copy. The watcher reloads it within about a second.

```bash
scp scenes/pixoo/home.js mba@192.168.1.101:~/docker/mounts/pixdcon/scenes/pixoo/
```

**Config (no restart, except `mqtt`):** through the API on hsb1, never by copying a file over
the live config (the web page saves into it). Prefer the targeted calls (`POST /api/scene`,
`POST /api/device/save`, `PUT /api/v2/devices/<device>/settings/<scene>`). `POST /api/config/file`
replaces the whole file without a conflict check; use it only as `docs/DEPLOY.md` path B describes.

**Image (`v2/`, `lib/`, `assets/`, dependencies):** merge → "Build and Push pixdcon2" builds
`pixdcon2:sha-<short>` → OPS pins its digest in nixcfg and switches hsb1. Pulling or restarting
changes nothing.

Every step, with drift check, backups and verification: `docs/DEPLOY.md` (or `/deploy`).

Live preview notes:

- Pixoo preview is exact: captured from the in-memory RGB buffer after successful `push()`
- Ulanzi preview is device-reported: polled from AWTRIX `/api/screen` every ~2s
- Web UI refreshes preview data every 1s and renders pixelated canvases per device
- Per-device preview settings (`pollMs`, `showGrid`) plus `displayName` / `comment` persist in config

#### DELETE a scene

1. Point every display that shows it at another scene (`POST /api/scene`).
2. Remove the key from the config through the API (`docs/DEPLOY.md` path B).
3. Move the `.js` file off the scene mount into the ticket's backup folder, then remove it from the repo in a PR.

### 4. Test Locally

```bash
# Point config at local device (relative paths work locally)
cat > config.json << 'EOF'
{
  "devices": [
    {
      "name": "ulanzi-56",
      "type": "ulanzi",
      "ip": "192.168.1.56",
      "scenes": ["my-scene"],
      "minFrameMs": 500
    }
  ],
  "scenes": {
    "my-scene": { "path": "./scenes/ulanzi/my-scene.js" }
  }
}
EOF

npm start
```

> Scene paths are always relative (e.g. `./scenes/ulanzi/my-scene.js`).
> They resolve relative to the config file: locally → `./scenes/`, in Docker → `/data/scenes/`.

### 5. Deploy to hsb1

hsb1 runs pixdcon v2 from a `pixdcon2:sha-<short>` build of main, pinned by digest in nixcfg
(`docs/DEPLOY.md` path C). The versioning rules below govern `version.json` and `v*` tags; no
pixdcon2 build has been released by tag yet, so `/api/status` still reports the last v1
coordinate. The CI paragraph describes the v1 workflow "Build and Push Docker Image"; the v2
workflow "Build and Push pixdcon2" runs its checks on Node 24 and builds the images hsb1 uses.

Release coordinates come only from committed `version.json`, with explicit
`version_scheme: inspr-calver-3` (INSPR-CalVer3; `inspr-calendar-v2` is the deprecated alias and invalid for new reservations). Reserve a new UTC `YYMMDDhhmmss.0.0`
coordinate at release preparation; it must be strictly later than the previous
calendar release. Never reuse a published coordinate for changed artifacts.
`package.json` and its lock retain the last legacy version `1.1.1`; existing
legacy tags/images remain unchanged. The coordinator records the legacy-to-calendar
anchor, stable channel sequence and immutable image digests in the release evidence.

CI runs `npm ci`, lint and tests on Node 22 for PRs and main/tag pushes. Only
main/tag pushes build images. A `v*` release tag must equal `v` + the version in
`version.json`; it publishes the exact coordinate with an OCI version label.
Main pushes retain `latest`. `scripts/build-and-push.sh` uses the same version
source. Deployment pin migration and exact-digest rollback verification belong
to the separate infrastructure review; repository changes alone do not complete adoption.

`GET /api/status` returns the canonical `version` and explicit `version_scheme`.
The header's single adapter uses the offline bundle in `vendor/inspr-versioning/`
(source commit and configuration/manifest SHA256 pins in
`scripts/verify-versioning-bundle.mjs`). Tests and normal CSS/Docker builds reject
missing, extra, altered or symlinked bundle payloads. Refresh the global-default
bundle with upstream `scripts/versioning-bundle.mjs` at an exact reviewed source
commit and update all three pins together. The read-only asset route serves only
the renderer, interaction helper, presentation module, config, scheme table and license;
it never fetches configuration from the editor at runtime.
The upstream bundler omits its source license: include `LICENSE` from the same
source commit in the file manifest before pinning its final digest, retaining the
upstream manifest digest as `upstreamManifestSha256`. No renderer bytes are changed.

Full procedure: `docs/DEPLOY.md` (or `/deploy`).

```bash
# Scene file (hot reload; drift check + backup first):
scp scenes/pixoo/home.js mba@192.168.1.101:~/docker/mounts/pixdcon/scenes/pixoo/

# Config: through the API on hsb1, never by copying a file over the live config:
ssh mba@192.168.1.101 "curl -sS -X POST http://127.0.0.1:8080/api/scene -H 'Content-Type: application/json' -d '{\"deviceName\":\"pixoo-159\",\"scene\":\"home3\"}'"

# v2/, lib/, assets/ or dependencies: merge → pixdcon2:sha-<short> → OPS pins the digest in
# nixcfg and switches hsb1. Pulling or restarting changes nothing.

# Watch logs:
ssh mba@192.168.1.101 "docker logs -f pixdcon2-edge"
```

## Deployment on hsb1

**Status: ✅ pixdcon v2 deployed and running** in the container `pixdcon2-edge`
(v1, the container `pixdcon`, is retired since PIXD-117).

**Server:** hsb1 (Mac mini, 192.168.1.101, NixOS 25.11)

### Infrastructure Context

hsb1 runs: mosquitto, homeassistant, zigbee2mqtt, nodered, scrypted, plex, pixdcon2-edge
hsb0 (192.168.1.99): AdGuard Home DNS
NixOS config: `../nixcfg/hosts/hsb1/`
Container stack: `../nixcfg/hosts/hsb1/docker/compose-spec.nix` (the image pin is `pixdcon2EdgeImage`)

### Currently Active Devices

Live on 2026-12-02; the maintained list is the Paimos knowledge entry `guideline/devices` on PIXD,
and the live config is the truth (`GET /api/config/file` on hsb1).

- `ulanzi-56` (Badezimmer, 192.168.1.56) → `clock_with_homestats2`
- `ulanzi-57` (Kinderzimmer, 192.168.1.57) → `clock_with_homestats`
- `ulanzi-62` (Kinderzimmer Groß, 192.168.1.62) → `clock_with_homestats`
- `pixoo-159` → `home3`
- `pixoo-189` (Wohnzimmer) → `funkeykid` or the built-in clock, switched by the Home Assistant remote toggle (an MQTT overlay)

### Container vs. Host Mounts

```
Image (/app/)                     Host mounts
├── src/  (v2)                    ~/docker/mounts/pixdcon2-edge/  → /data/          (rw, config.json)
├── lib/                          ~/docker/mounts/pixdcon/scenes/ → /data/scenes/   (ro)
├── assets/                       │   ├── ulanzi/
├── web/                          │   └── pixoo/   (.state/ mounted rw for home3)
└── node_modules/                 funkeykid scene (FUNK)          → /data/scenes/funkeykid (ro)
```

- **Image** = application, `lib/` and `assets/`. A change needs a new image and a new pin (OPS).
- **Mounts** = config and scenes. Changes reload without a restart, except `mqtt` settings and a picture replaced under the same file name (decoded pictures are cached); both need a restart.
- Scene paths in config are relative: `./scenes/ulanzi/X.js` → resolves to `/data/scenes/ulanzi/X.js`

### Locations

- Image: `ghcr.io/markus-barta/pixdcon2:sha-<short>@sha256:…`, pinned in nixcfg `hosts/hsb1/docker/compose-spec.nix` (built from main by "Build and Push pixdcon2"; `latest` is not deployed)
- Config: `~/docker/mounts/pixdcon2-edge/config.json` (change it through the API, `docs/DEPLOY.md` path B)
- Scenes: `~/docker/mounts/pixdcon/scenes/{ulanzi,pixoo}/`
- Generated scenes: `~/docker/mounts/pixdcon/generated-scenes/` (read-only in the container)
- Secrets: `/run/agenix/hsb1-pixdcon-env` (MOSQUITTO_HOST/USER/PASS, SONNEN_BATTERY_HOST/TOKEN, SYNCBOX_BEARER_TOKEN; never read it)

```bash
# Logs
ssh mba@192.168.1.101 "docker logs -f pixdcon2-edge"

# Restart (same image; every display goes dark for some seconds, tell FUNK and OPS first)
ssh mba@192.168.1.101 "docker restart pixdcon2-edge"
```

## Device Drivers

### Ulanzi/AWTRIX (32x8)

**API:** HTTP POST to `http://<ip>/api/draw`

**Frame Format:** Base64-encoded Uint8Array (32 × 8 × 3 = 768 bytes RGB)

### Pixoo64 (64x64)

**API:** HTTP POST to `http://<ip>/post`

**Frame Format:** `Draw/SendHttpGif` with base64 RGB buffer (64 × 64 × 3 = 12288 bytes)

**Known issue:** Pixoo HTTP stack can hang (TCP accepts no connections) after extended
uptime while ICMP/ARP remain responsive. Fix: power cycle via `powerCyclePlugin`.

## MQTT Topics

All pixdcon topics are under `home/hsb1/pixdcon/`:

| Topic                       | Direction            | Description                             |
| --------------------------- | -------------------- | --------------------------------------- |
| `…/health`                  | publish (retained)   | Health status + error count             |
| `…/state`                   | publish (retained)   | Running state + per-device frame counts |
| `…/config/effective`        | publish (retained)   | Merged effective config                 |
| `…/<device>/mode`           | subscribe (retained) | `play` / `pause` / `stop` per device    |
| `…/overlay/device/+/scene`  | subscribe            | Override the scene for one device       |
| `…/overlay/device/+/ip`     | subscribe            | Override device IP                      |
| `…/overlay/blob`            | subscribe            | Full/partial config JSON overlay        |

**External topics consumed by scenes:**

| Topic | Scene | Description |
|-------|-------|-------------|
| `home/hsb1/funkeykid/keyboard-info` | home, home2 | Keyboard status and heartbeat (retained) |

### Funkeykid scene (moved out, PIXD-128)

The funkeykid scene, its pictures and its tests live in the funkeykid
repository since PIXD-128; this repository no longer contains them. On the
display host the scene is mounted at `/data/scenes/funkeykid/`. The contract it
relies on is README "Scenes that live in another repository".

## Testing Strategy

**Minimal for now:**

- Manual testing with real device
- Console logging for debugging
- Config validation on startup

## Secrets Management

**Never commit:**

- `.env` files with real values
- API keys, tokens, passwords

**Safe to commit:**

- `.env.example` with placeholders
- Config examples (with fake IPs)

---

**License:** AGPL-3.0
**Author:** Markus Barta
**Created:** 2026-03-01
