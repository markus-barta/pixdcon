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

The composition root `src/main.js` builds every module once, in this order:

```
config.json             ConfigStore (src/config/)
  -> MQTT               gateway, topics, status, HA discovery (src/mqtt/)
  -> overlays           retained MQTT overlays on top of the file (src/overlay/)
  -> runtime config     one effective config and output policy (src/state/)
  -> scheduler          one render loop per device (src/render/)
        -> scenes       runtime, v1-contract adapter and device surface (src/scenes/)
        -> drivers      Pixoo, AWTRIX, shadow (src/drivers/)
  -> state, health      state store, health model, telemetry (src/state/, src/health/)
  -> HTTP API           v1-compatible routes, /api/v2/*, live channel (src/api/); web page in web/
```

Interfaces, ownership and the decisions behind them: PAIMOS knowledge
`guideline pixdcon-2-interfaces` (project PIXD). The controller is the v2 rewrite;
until PIXD-135 it lived in `v2/` next to v1's runtime, which is now removed.

### Design Decisions

**Web UI (lightweight):**

- Node `http.createServer`, port 8080 (`WEB_PORT`)
- Plain ES modules under `web/`, no framework and no build step; live updates over
  server-sent events (`GET /api/v2/events`)
- One page per display (PIXD-205): `web/js/pages/displays.js` keeps the sidebar, the Add form and the photo
  frames' pane, and mounts `web/js/pages/device.js` for the selected pixel display. Tabs: Content,
  Settings (pixel displays only), Display, Advanced (`shows`, `scene`, `settings`, `advanced` in the code and the address). What a person sees: README, "The web page"
- Per display: what it shows (a scene or a built-in mode), Mode (play/pause/stop), Brightness, and a live
  preview of the picture the controller sends
- Words on the page: display (not device), override (MQTT overlay), picture (rendered frame), Delayed (`stale`),
  Preview only (`shadow`), Troubleshooting (the recovery dialog). Topics, API paths and config keys keep their names
- Device config can also persist `displayName`, `comment`, and `preview` UI settings
- Screen times (PIXD-221): `"screenTimes": {"from": "06:30", "to": "18:00"}` on a device, local time of the process, also
  over midnight; absent or null = always on. Outside them the mode is `stop` with the source `times`
  (`src/state/screen-times.js`), read from the clock, so a restart at night stays dark. A display that is lit again by itself
  (as after a power cut) says so at the next probe and is turned off, within 10 s (Pixoo PIXD-225, Ulanzi PIXD-229).
  Play or Pause by hand turns the display on until `from`; Stop then makes it dark again and is not kept. A Stop by day stays until Play. A mode that
  another MQTT client publishes does not turn it on, and the MQTT config overlay cannot set the hours. Set with
  `PATCH /api/v2/devices/:name {"screenTimes": {"from", "to"} | null}`; with `"replaces": {"from", "to"} | null` it is refused
  (409, with the display as it is by then) when other hours are saved by then. On the page they are a form of their own with
  Save and Revert (`web/js/view/hours.js`): a change is kept beside what is saved until pixdcon answers that it is saved or the
  person takes it back; what somebody else saved meanwhile is replaced only by the button that names it. A Play or Stop
  counts for the moment it is given, not for when it gets its turn
- A scene takes its display back, with its level, after any request the display left unanswered, as it may have started anew
  (PIXD-223). A built-in mode or a paused scene is left alone. With nothing selected pixdcon never turns a display on: its last
  picture may stay, and one that was stopped, by hand or by its hours, stays dark until something is chosen. A display that
  drops out in the seconds in which it is being turned on may stay dark until something is chosen again
- Without a broker, or with commands over MQTT off (`PIXDCON2_MQTT_CONTROL`), a Stop or a Pause by hand is kept over a restart,
  and over a while as preview only, in `.pixdcon2/modes.json` beside `config.json`, by the display's name, with its type
  and address; Play takes it out, and a display that is renamed or set up anew, or has another type or address at the next
  start, plays (one that gets it while pixdcon runs stays stopped). Where commands go over the broker its retained control is the one place; with screen times as well, a
  stopped display may light up for a moment when its hours begin while the broker is still telling its store after a reconnect
- Scenes can declare `settingsSchema`; per-device per-scene values persist in `device.sceneSettings`
- Config file write + override (MQTT overlay) support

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
      "scene": "clock",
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
      "scene": "home",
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
├── src/                  # the controller (Node 24)
│   ├── main.js           # composition root: build order, start order, shutdown
│   ├── api/              # HTTP server, v1-compatible routes, /api/v2 routes, live channel, scene copy
│   ├── config/           # config.json store, schema, migrate-v1.js (one-shot seed from v1's config, PIXD-117)
│   ├── core/             # clock, logger, errors, ordering fence
│   ├── drivers/          # Pixoo, AWTRIX (+ raster), shadow driver, built-in modes
│   ├── frames/           # photo frames (PIXD-136): iCloud album, YuNet faces, e-ink renderer, clients API
│   ├── health/           # health model, telemetry
│   ├── mqtt/             # gateway, topics, status publisher, HA discovery
│   ├── overlay/          # retained MQTT overlays, scene layers, topic fence
│   ├── render/           # scheduler, render loop, preview store
│   ├── scenes/           # scene registry, runtime, watcher, settings, v1-contract adapter + surface
│   └── state/            # runtime config, precedence, state store, v1 ownership
├── web/                  # the web page: index.html, app.css, js/ (ES modules); frames/ (the photo frames' part of Displays), fonts/ (the page's typefaces, OFL)
├── lib/                  # scene helpers the scenes import as ../../lib/…
│   ├── collectors/       # ping and Shelly RPC pollers (scenes/pixoo/health.js)
│   ├── pixoo-font.js     # 3×5 bitmap font
│   ├── pixoo-image.js    # PNG loader/alpha-blitter using sharp
│   └── version.js        # validator of version.json
├── scenes/
│   ├── pixoo/
│   │   ├── home.js        # 3-row smart home dashboard: Nuki/doors/skylights/energy/media + keyboard status
│   │   ├── home2.js       # home with a boiler day chart (jhw2211/health/boiler) instead of UV; history in .state/home2-boiler.json;
│   │   │                  #   heating = z2m/bz/powercontrol/boiler power ≥ boiler_heating_w (red marker, red dot rising past the bar;
│   │   │                  #   heating_fps sets its frame rate, needs the device's minFrameMs ≤ 1000/fps); pool/roof temps beside TE/OL
│   │   ├── home3.js       # home v3: no title bar; Model X + Sonnen batteries (photo backgrounds in home3-assets/),
│   │   │                  #   Nuki charging cables, DT/TE row, media with Sync Box link (PIXD-69)
│   │   ├── power_price.js # electricity price per hour (EPEX Spot from Home Assistant, else awattar.at), solar hours, battery, UV, moon;
│   │   │                  #   pictures in power_price-assets/, solar hours in .state/power_price-solar-<hash>.json (one per solar topic); an empty topic setting drops its part (PIXD-203);
│   │   │                  #   past days with awattar.at's prices (PIXD-206), three layouts of the solar row (PIXD-207),
│   │   │                  #   battery, calendar page or date next to the clock (PIXD-215), prices from below 0 to 80 ct in steps with peak and lowest as figures (PIXD-217)
│   │   └── health.js      # 4-tab network/device health dashboard (legacy/low priority)
│   └── ulanzi/
│       ├── clock_with_homestats.js  # Clock + Nuki/doors/battery/skylights (production); setting call_topic (PIXD-153): a call (gerufen/unterwegs) instead of the battery
│       ├── clock_with_homestats2.js # Badezimmer version (PIXD-132): HH:MM with a fading colon, boiler temperature
│       │                            #   (red + triangle up while heating), compact door states, battery filling from its nub;
│       │                            #   one draw command per frame, one frame per frame_ms (default 1 s)
│       ├── clock.js                 # Simple HH:MM:SS clock
│       ├── solar_temperature.js     # The clock of Markus's parents (PIXD-228): temperature, solar yield today, power now, total yield in turn;
│       │                            #   from two MQTT topics, "--" for a value that is not current
│       ├── solar_temperature2.js    # Its second version (PIXD-231): icons, bars, the day's curve, transitions; pages, look, colours
│       │                            #   and scale are settings; transitions need the device's minFrameMs ≤ 100, else pages change at once
│       └── test-pattern.js          # Animated dot for display verification
├── assets/pixoo/         # 7×7 icons (Nuki states, icons/: PC, PS5, TV)
├── tools/                # render-scene.js + scenario/: render a scene from scenario files (also in the image)
├── dev/                  # dev runner, fake Pixoo/AWTRIX, in-memory broker, network guard, async-site inventory
├── test/
│   ├── golden/           # golden frames: fixtures/ (scenarios), frames/ (stored PNG/JSON, brightness.json)
│   ├── contract/         # API, MQTT, ordering, UI client contracts; async-sites/ inventory
│   ├── smoke/            # fake-device smoke runs
│   ├── scenes/           # the shipped scenes and lib/ on the real scene surface
│   ├── scripts/          # version.json validator, versioning bundle, awtrix-rescue.sh
│   ├── frames/           # photo frames: album sync, renderer + golden pictures, faces, page
│   ├── fixtures/         # panel-demo test scene; v1/ holds two frozen v1 modules as test oracles
│   └── helpers/          # test runner (deadline + network guard), harness, golden helpers
├── vendor/inspr-versioning/  # pinned version presentation bundle (served to the page)
├── vendor/yunet/         # YuNet face detection model (MIT) for the photo frames
├── docs/
│   ├── AWTRIX-API.md      # Full AWTRIX HTTP API reference
│   ├── PIXOO-API.md       # Pixoo HTTP API + icon design notes
│   ├── DEBUG.md           # Settings and debug topics, MQTT investigation history
│   └── DEPLOY.md          # Deployment paths and ops reference
├── scripts/
│   ├── awtrix-rescue.sh            # AP-mode device re-provision
│   ├── preview-to-png.js           # Render a live preview to PNG
│   ├── verify-versioning.mjs       # version.json and release tag check (CI)
│   └── verify-versioning-bundle.mjs
├── .github/workflows/
│   └── pixdcon2.yml      # CI: Node 24 checks on every PR; main and v* tags build the multi-arch image
├── +agents/              # Agent rules and slash commands
├── .env.example          # Env var reference (MOSQUITTO_*, scene tokens)
├── .dockerignore         # allow-list of what the image copies
├── devenv.nix            # Nix dev environment (Node 24)
├── Dockerfile            # the image ghcr.io/markus-barta/pixdcon2
├── jsconfig.json         # typecheck (tsc --checkJs) of src/, dev/, tools/, test/
├── package.json          # scripts: dev, start, test, check, …
└── version.json          # release coordinate (inspr-calver-3)
```

## Photo album sources

`PUT /api/v2/frames/album` takes `{url, source}`. Use `sharedstreams` for legacy links or
`photos-shared-album` for Photos shared collections. An omitted API choice is inferred
from the link. Existing `source.json` files with only `url` retain the legacy default.
Only `{ "url": null }` clears the mirror. `GET /api/v2/frames` returns the configured
`album.source`, `sourceLabel`, `transitioning`, `lastSyncAt`, `lastOkAt` and `lastError`.

Each adapter in `src/frames/album.js`'s source list implements the contract in
`src/frames/album-source.js`. It validates the link, normalizes one complete listing
and supplies temporary download URLs for missing files. Keep protocol details in the
adapter. The mirror owns retries, storage, progress and safe publication. A pending
replacement records the old index hash in the private source file. Files downloaded
before interruption are reused. Publication replaces the index before removing stale
photos. Every link change uses the 90% threshold, counting unreadable items up to
the old album size. The published index records its own adapter during a switch.
Decode failures remain specific to the source file.

Across adapters, match the same local day and whole capture second (rounded down).
Reject any other shot within two seconds on either side, including pending downloads.
Require matching proportions and similar upright 32×32 RGB thumbnails. A failed
comparison leaves the old hidden choice alone. In `clients.json`, `hidden.legacyGuids`
maps 2026ff keys to exact legacy GUIDs. Either ID edits the same row per scope.
Both IDs reach each iPad until its `POST /api/v2/clients/:name/state` reports
`{"album_source":"photos-shared-album"}`. This changes the hidden revision.
Partial reports keep the last source. Reporting `sharedstreams` restores aliases.
The internal mapping also keeps server playlists filtered on a switch back.

The 2026ff adapter resolves anonymous CloudKit access on each sync, counts the
added-date index and advances by assets, including videos. Keep the token and
signed download URLs in memory. HTTP 401, 403 or 410 triggers one fresh listing
per sync, reusing completed files. Apple can return `NOT_FOUND` for invite-only
albums. Show the sharing hint and keep the last mirror. Prefer JPEG originals
or JPEG derivatives for HEIC. Skip nonnumeric date fields, including encrypted
values. Accept decoder warnings like the renderers and use upright EXIF dimensions
for fresh and staged files because CloudKit dimensions can differ from the image.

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
render() returns null     # no delay → again after minFrameMs
```

**Key points:**

- A device runs one scene (`scene` in config.json); a v1 `scenes` array is read
  as its first element
- `return 1000` → redraw every second
- `return 200` → redraw ~5× per second (animation)
- Anything that is not a number > 0 (`null`, `undefined`, `0`, `NaN`) → again
  after `minFrameMs`; a scene cannot spin the process
- A scene or mode change takes effect at the next frame boundary
- A scene that fails to import, init or render is a scene error: the last good
  frame stays up, the error shows on the page, no plug is switched
- A display error (no answer, frame refused) backs off 1, 2, 4, 8, 16, 30 s
  (cap 30 s) and probes the display every 10 s meanwhile
- Exact rules: the header of `src/render/render-loop.js`

## Past days (PIXD-206)

A scene that can draw a past day exports `history: { first: "YYYY-MM-DD" }`. The registry reads it into the
scene's metadata, and `init(context)` gets `context.history`; every other scene has neither.

```javascript
history: { first: "2013-12-22" },

async init(context) {
  const { history } = context;
  const show = async (day) => {              // "YYYY-MM-DD", or null: today
    this._day = day;
    if (day === null) return;
    try {
      const found = await this._load(day);   // sets what render() draws
      history.report({ day, state: found ? "ready" : "no_data", message: null });
    } catch {
      history.report({ day, state: "failed", message: "One sentence for the page" });
    }
  };
  history.subscribe(show);                   // after a change, not at once
  void show(history.day);                    // the day chosen now
}
```

- Days are local calendar days: 23 or 25 hours when the clocks change.
- The same day comes again when the user asks for it after `no_data` or `failed`. A scene never retries on its own.
- A report for a day that is no longer chosen is ignored, but the core knows only the day: when the same one is chosen
  again while its first request is still out, the scene has to drop that first answer itself. Of overlapping hot reloads
  only the instance in service reports; what one reports during its `init` counts from the moment it takes over.
- Each change of day or state brings one new frame, also on a paused display.
- When no frame follows a past day (no scene, a scene that fails, a display switched off), the display gets one black picture.
- Leave out what has no past values instead of drawing today's, and let the picture say that it is a past day.
- From noon on, `power_price` also draws the following day's prices, as they were known by then; before noon its chart ends at midnight.
- The choice passes: 30 minutes, another scene, a stop, a replaced scene instance or display runtime, a restart
  (`src/state/scene-history.js`; route `PUT /api/v2/devices/:name/history`).
- Scenario files (`tools/scenario/render.js`) take `"history": "YYYY-MM-DD"`.

## Scene Settings System

- Scene modules can expose `settingsSchema` for typed UI/runtime settings
- Persisted values live under `devices[].sceneSettings[sceneName]` in `config.json`
- Effective value precedence: scene default -> persisted config -> retained MQTT overlay
- Live overlay topics stay per-device and per-scene: `pixdcon/<device>/<scene>/settings/<key>`
- The page (Settings tab) previews and saves settings and clears their overrides. A copy of a scene in
  `generated-scenes/` is made through the API only: `POST /api/v2/scenes/<scene>/copy` (its form went with PIXD-205)

### Device saves and scene choices

- `POST /api/scene {deviceName, scene}` saves the choice and clears only that
  device's scene overlay; scene-setting overlays stay. `{ok: true, persisted: false}`
  means it was not saved: config.json on disk is invalid, or the device exists
  only in the MQTT overlay.
- `POST /api/device/save {deviceName, patch}` merges `displayName`, `comment`,
  `ip`, `scene`, `enabled` and `preview` into the saved device.
- `PUT /api/v2/devices/<device>/settings/<scene> {set, reset}` saves scene
  settings, keeps the keys it does not name and clears the MQTT overlays of the
  keys it saves. The v1-compatible `POST /api/scene-settings/save` replaces the
  whole saved set, so omitted keys are deleted.
- config.json is replaced atomically (new file, then rename), which is why the
  data mount is a directory. A change of `mqtt.*` applies at the next start
  (`GET /api/v2/status` → `controller.restartRequired`).
- How to change config on hsb1: `docs/DEPLOY.md` path B.

**Example cadences:**
| Scene | Return value | Effect |
|-------|-------------|--------|
| clock | `1000` | Redraws every second |
| animation | `100` | ~10 FPS (above the device's `minFrameMs` only if that is ≤ 100) |
| static picture | `null` | Redraws after `minFrameMs` |

## Frame-Rate Throttling (minFrameMs)

Each device has an optional `minFrameMs` setting (default: `500`). This enforces
a minimum wall-clock time between frame starts, **accounting for render time**:

```
sleepMs = max(scene_delay, max(0, minFrameMs − renderTime))
```

- Render takes 50ms, scene returns 1000ms → sleep 1000ms (scene wins)
- Render takes 50ms, scene returns 100ms, minFrameMs=500 → sleep 450ms (floor enforced)
- Render takes 600ms, minFrameMs=500 → sleep scene_delay (render already exceeded floor)

`minFrameMs` must be a positive integer (milliseconds); use a small value such as `1` for
practically no floor.

## Error Handling & Power-Cycle Recovery

### Circuit Breaker

After 10 display errors in a row (scene errors do not count), the breaker
opens. Behaviour depends on whether `powerCyclePlugin` is configured:

**Without powerCyclePlugin:**

- One more wait with probing, then counting starts again

**With powerCyclePlugin (and MQTT connected):**

1. Publish `offPayload` to the plug topic → wait `offWaitMs` (default 10 s)
2. Publish `onPayload` (always, also when stopped meanwhile) → wait `onWaitMs`
   (default 30 s, device reboot time)
3. Re-initialise the display and render again
4. An accepted frame (or a manual retry) starts the cycle budget over
5. After `maxPowerCycles` (default 10) cycles without recovery: phase
   `exhausted`, the display is probed every 60 s, and a good probe resumes
   rendering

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

Requires MQTT. Without a connection no power cycle starts; a device with output
`shadow` never switches a plug.

---

## Development Workflow

### 1. Setup

Use Node 24 (matching `devenv.nix` and `node:24-alpine`).

```bash
cd ~/Code/pixdcon
npm ci
npm run dev     # the controller against fake displays and an in-memory broker, restarted on src/ changes
npm run check   # typecheck, every test, lint (CI runs the same steps)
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

    return 1000; // redraw every second (null: again after minFrameMs)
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
      "scene": "my-scene",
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

hsb1 runs pixdcon in the container `pixdcon2-edge`. Config and scenes live on two host
mounts (full table in `docs/DEPLOY.md`):

```
~/docker/mounts/pixdcon2-edge/   →  /data/          (rw; config.json, replaced atomically)
~/docker/mounts/pixdcon/scenes/  →  /data/scenes/   (read-only in the container)
├── ulanzi/
└── pixoo/                          (pixoo/.state/ is mounted writable for home3 and power_price)
```

Scene paths in the config are relative to the config file (e.g. `./scenes/ulanzi/clock.js` → `/data/scenes/ulanzi/clock.js`).
The image (`/app/`) holds the controller, `lib/` and `assets/`; a change there needs a new image.

**Scene file (no restart):** drift check, backup, then copy. The watcher reloads it within about a second.

```bash
scp scenes/pixoo/home.js mba@192.168.1.101:~/docker/mounts/pixdcon/scenes/pixoo/
```

**Config (no restart, except `mqtt`):** through the API on hsb1, never by copying a file over
the live config (the web page saves into it). Prefer the targeted calls (`POST /api/scene`,
`POST /api/device/save`, `PUT /api/v2/devices/<device>/settings/<scene>`). `POST /api/config/file`
replaces the whole file without a conflict check; use it only as `docs/DEPLOY.md` path B describes.

**Image (`src/`, `web/`, `lib/`, `assets/`, `Dockerfile`, dependencies):** merge → "Build and Push pixdcon2" builds
`pixdcon2:sha-<short>` → OPS pins its digest in nixcfg and switches hsb1. Pulling or restarting
changes nothing.

Every step, with drift check, backups and verification: `docs/DEPLOY.md` (or `/deploy`).

Live preview notes:

- Pixoo preview is exact: the bytes of every frame the display accepted
- Ulanzi preview is device-reported: its screen is read back every `preview.pollMs` (1000–10000, default 2000)
- Shadow output and fake devices show the rendered frame (AWTRIX apps rasterised)
- The page gets frames over the live channel, at most one per second per display
- Per-device preview settings (`pollMs`, `showGrid`) plus `displayName` / `comment` persist in config
- Details: the header of `src/render/preview-store.js`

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
      "scene": "my-scene",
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

Without a display at hand, `npm run dev` runs the controller against fake displays
and an in-memory MQTT broker (`dev/dev-runner.js`).

> Scene paths are always relative (e.g. `./scenes/ulanzi/my-scene.js`).
> They resolve relative to the config file: locally → `./scenes/`, in Docker → `/data/scenes/`.

### 5. Deploy to hsb1

hsb1 runs a `pixdcon2:sha-<short>` build of main, pinned by digest in nixcfg
(`docs/DEPLOY.md` path C). The versioning rules below govern `version.json` and `v*` tags; no
build has been released by tag since the v2 rewrite, so `/api/status` still reports the
coordinate of the last v1 release.

Release coordinates come only from committed `version.json`, with explicit
`version_scheme: inspr-calver-3` (INSPR-CalVer3; `inspr-calendar-v2` is the deprecated alias and invalid for new reservations). Reserve a new UTC `YYMMDDhhmmss.0.0`
coordinate at release preparation; it must be strictly later than the previous
calendar release. Never reuse a published coordinate for changed artifacts.
`package.json` and its lock retain the last legacy version `1.1.1`; existing
legacy tags/images remain unchanged. The coordinator records the legacy-to-calendar
anchor, stable channel sequence and immutable image digests in the release evidence.

CI ("Build and Push pixdcon2", `.github/workflows/pixdcon2.yml`) runs `npm ci`,
typecheck, lint, the async-site inventory and every test on Node 24 for each PR
and main/tag push: six parts at the same time, then "pixdcon2 Node 24 checks", which passes only when all did
(PIXD-210). Only main/tag pushes build images. A `v*` release tag must
equal `v` + the version in `version.json`; it publishes `pixdcon2:<version>` with
an OCI version label. Main pushes publish `latest` and `sha-<short>`. Deployment pin migration and exact-digest rollback verification belong
to the separate infrastructure review; repository changes alone do not complete adoption.

`GET /api/status` returns the canonical `version` and explicit `version_scheme`.
The header's single adapter uses the offline bundle in `vendor/inspr-versioning/`
(source commit and configuration/manifest SHA256 pins in
`scripts/verify-versioning-bundle.mjs`). The tests (`npm run test:scripts`) reject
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

# src/, web/, lib/, assets/, Dockerfile or dependencies: merge → pixdcon2:sha-<short> → OPS
# pins the digest in nixcfg and switches hsb1. Pulling or restarting changes nothing.

# Watch logs:
ssh mba@192.168.1.101 "docker logs -f pixdcon2-edge"
```

## Deployment on hsb1

**Status: ✅ running** in the container `pixdcon2-edge` (the v2 controller; v1 was retired in
PIXD-117 and its code removed in PIXD-135).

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
- `ulanzi-62` (Kinderzimmer Groß, 192.168.1.62) → `clock_with_homestats`, with `call_topic` `home/kg/ruf/markus` (PIXD-153: the call to Markus, from Node-RED, OPS-855)
- `pixoo-159` → `home3`
- `pixoo-189` (Wohnzimmer) → `power_price` (PIXD-203); the Home Assistant remote toggle can switch it to `funkeykid` or the built-in clock (an override, that is an MQTT overlay)

### Container vs. Host Mounts

```
Image (/app/)                     Host mounts
├── src/                          ~/docker/mounts/pixdcon2-edge/  → /data/          (rw, config.json)
├── lib/                          ~/docker/mounts/pixdcon/scenes/ → /data/scenes/   (ro)
├── assets/                       │   ├── ulanzi/
├── web/                          │   └── pixoo/   (.state/ mounted rw for home3, power_price)
└── node_modules/                 funkeykid scene (FUNK)          → /data/scenes/funkeykid (ro)
```

- **Image** = controller, web page, `lib/`, `assets/` and `tools/`. A change needs a new image and a new pin (OPS).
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

All pixdcon topics are under `home/hsb1/pixdcon/` (`mqtt.baseTopic`; controller status
under `mqtt.statusBaseTopic`, the same by default). The topic strings are the v1 wire
contract Home Assistant depends on; the complete list is `src/mqtt/topics.js`, pinned by
`test/contract/wire.test.js`.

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

`npm test` runs everything below; CI runs the same tests, split into separate steps.
Every run except the script tests goes through `test/helpers/run.js`, which allows
only loopback network and holds a hard deadline.

- **Golden frames** (`test/golden/`): every shipped scene rendered from fixed
  scenarios, compared byte for byte with the stored PNG/AWTRIX JSON and brightness
  levels (`UPDATE_GOLDEN=1 npm run test:golden` writes them; look at the picture)
- **Contracts** (`test/contract/`): HTTP API, MQTT wire and topics, ordering, config,
  web client; plus the async-site inventory (`npm run sites`)
- **Smoke** (`test/smoke/`): the whole controller against fake displays and broker
- **Scenes** (`test/scenes/`): scene rules and `lib/` on the real scene surface
- **Photo frames** (`npm run test:frames`): sequential runs, each with its
  own 55 s deadline and loopback guard: `test:frames:core` (album, Inkplate/iPad,
  renderer, faces and page), `test:frames:spectra-golden` (Spectra goldens at every
  orientation), `test:frames:spectra-checks` (other Spectra rendering, colour
  properties and OpenPaper page checks), and `test:frames:openpaper` (OpenPaper
  server contracts, a second run for firmware, late retries, v3 delivery,
  orientation and fit, then a third for legacy BMP and direction-card
  regressions and the original 16 seeded delivery sequences).
  `test:frames:properties` runs seeds 1–300 in ten runs, one per last digit of the seed (`:0-4`, `:5-9`), then `:sent`.
  Each seed emits two `PIXD195` records. Compare only `leg: "real"` for physical draws,
  missing pictures, unsafe alarms, extra button steps, false deliveries and 503s.
  The probe record counts discarded requests. Only completed answers set sleep.
  The test tracks page intent, superseded actions and timer deadlines separately
  from playback, then checks the BMP the panel actually retained. To reproduce a
  sequence use `node test/helpers/run.js --test-name-pattern='^OpenPaper properties: seed 42$' test/frames/openpaper.test.js`.
  Complementary name filters partition the
  Spectra and OpenPaper tests without changing their deadlines or omitting
  tests. `npm test` and CI use the same runs.
- **Scripts** (`test/scripts/`): `version.json` validator, versioning bundle,
  `awtrix-rescue.sh` (plain `node --test`, they start programs)
- Scenes in other repositories: `tools/render-scene.js` in the pinned image
  (README "Scenes that live in another repository")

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
