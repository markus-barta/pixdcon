# pixdcon

Pixel display controller for Ulanzi/AWTRIX 32×8 and Pixoo64 64×64 LED matrices.
Config-file driven, web UI included, MQTT-connected, Docker-deployed.

**Version:** `version.json` reserves the canonical `YYMMDDhhmmss.0.0` UTC coordinate
and declares `inspr-calver-3` (INSPR-CalVer3, PIXD-50). `package.json` retains `1.1.1`, the last
version of the retired v1, as its historical anchor; it is not the app's release version.
Development, CI and the image use Node 24. The image is published as `ghcr.io/markus-barta/pixdcon2`.

> The controller is the v2 rewrite. It moved from `v2/` to the repository root when v1 was
> removed (PIXD-135); v1's code remains in the git history only.

> Successor to pidicon (v3) and pidicon-light (v2). Fresh start, same hardware.

---

## What it does

- Drives multiple pixel displays (Ulanzi/AWTRIX and Pixoo64) simultaneously
- Runs configurable scene loops per device
- Web page on port 8080: live preview, what each display shows, settings per display and scene
- Displays (`#/displays`, the Display Admin, PIXD-138, PIXD-205): one page for every display, pixel displays and photo frames, with a sidebar by room and tabs per display: **Content**, **Settings** (pixel displays), **Display** and **Advanced** ([the web page](#the-web-page))
- MQTT integration: health, state, config publishing; overrides (MQTT overlays) of what a display shows
- Hot-reload: config and scene file changes apply without restart
- Per-device scene settings with schema-driven UI (brightness, show seconds, etc.)
- Transparent PNG overlay support via `sharp` for pixel-art icons on Pixoo

## Devices in use

| Device      | Type              | What it shows                        |
| ----------- | ----------------- | ------------------------------------ |
| `ulanzi-56` | Ulanzi TC001 32×8 | Clock + Nuki/doors/skylights/battery |
| `ulanzi-57` | Ulanzi TC001 32×8 | Clock + Nuki/doors/skylights/battery |
| `pixoo-159` | Pixoo64 64×64     | 3-row smart home dashboard (`home3`: no title bar, Model X + Sonnen batteries, Nuki charging, compact media; `home2`: with clock; `home`: UV) |
| `pixoo-189` | Pixoo64 64×64     | Electricity price per hour (`power_price`: cheapest hours, solar yield and current kW, house battery, UV index, moon; past days on request), or funkeykid (the scene lives in the funkeykid repository) |

---

## Quick Start

### Local dev

Use Node 24 (`devenv shell`, or any Node 24). The admin header shows the version in
Pretty form, offers SemVer display, and copies the canonical version on click or keyboard activation.

```bash
npm ci
npm run dev          # the controller against fake displays and an in-memory MQTT broker
npm run check        # typecheck, all tests (golden, contract, smoke, scenes, scripts), lint

# Real displays: write ./config.json (format below; dev/dev-config.json is a full example)
npm start            # Web UI: http://localhost:8080
```

### Docker

```bash
docker build -t pixdcon2 .
# /data must be a DIRECTORY holding config.json (it is replaced atomically)
docker run -d --name pixdcon2 \
  --network host \
  -e MOSQUITTO_HOST=192.168.1.101 \
  -e MOSQUITTO_USER=smarthome \
  -e MOSQUITTO_PASS=yourpassword \
  -v $(pwd)/data:/data \
  -v $(pwd)/scenes:/data/scenes:ro \
  -v $(pwd)/generated-scenes:/data/generated-scenes \
  pixdcon2
```

---

## Configuration

### config.json

```json
{
  "devices": [
    {
      "name": "ulanzi-56",
      "type": "ulanzi",
      "ip": "192.168.1.56",
      "scene": "clock_with_homestats",
      "minFrameMs": 500,
      "displayName": "Ulanzi Badezimmer",
      "cleanupLegacyApps": true,
      "sceneSettings": {
        "clock_with_homestats": {
          "bri_day": 30,
          "show_seconds": true
        }
      }
    },
    {
      "name": "pixoo-159",
      "type": "pixoo",
      "ip": "192.168.1.159",
      "scene": "home",
      "minFrameMs": 500,
      "maxPowerCycles": 10,
      "powerCyclePlugin": {
        "topic": "z2m/wz/plug/zisp32/set",
        "offPayload": "{\"state\":\"OFF\"}",
        "onPayload": "{\"state\":\"ON\"}",
        "offWaitMs": 10000,
        "onWaitMs": 30000
      }
    }
  ],
  "scenes": {
    "clock_with_homestats": {
      "path": "./scenes/ulanzi/clock_with_homestats.js"
    },
    "home": { "path": "./scenes/pixoo/home.js" }
  }
}
```

Scene paths are relative to the config file. Locally: `./scenes/` → `./scenes/`. In Docker: `./scenes/` → `/data/scenes/`.

A device may name its `room` (a short text, `""` for none; set from the Display Admin, saved here). The admin groups the displays by it; nothing running changes with it. Photo frames keep their room on the frame's record (`PATCH /api/v2/frames/clients/<name> {room}`).

### Optional per-device flags

- `cleanupLegacyApps: true` (Ulanzi/AWTRIX only) — on the first successful driver-init per process start, list `/CUSTOMAPPS/` on the device and POST-empty-body-delete every custom app whose name isn't `pixdcon_<device>`. Use this to wipe pidicon-era leftovers or other stale custom apps that AWTRIX would otherwise cycle through during pixdcon downtime. Best-effort and idempotent. Default `false` to avoid surprising users who installed AWTRIX-store apps on the device manually.

### Environment variables

| Variable                   | Default         | Description                         |
| -------------------------- | --------------- | ----------------------------------- |
| `MOSQUITTO_HOST`           | `localhost`     | MQTT broker hostname                |
| `MQTT_PORT`                | `1883`          | MQTT port                           |
| `MOSQUITTO_USER`           | `smarthome`     | MQTT username                       |
| `MOSQUITTO_PASS`           | —               | MQTT password                       |
| `PIXDCON2_MQTT_ANONYMOUS`  | —               | `1`: a broker without a login       |
| `PIXDCON2_MQTT_CONTROL`    | see text        | Commands over MQTT: `1` on, else off |
| `LOG_LEVEL`                | `info`          | `error` / `warn` / `info` / `debug` |
| `TZ`                       | `Europe/Vienna` | Timezone                            |
| `SONNEN_BATTERY_HOST`      | —               | Sonnen battery API host             |
| `SONNEN_BATTERY_API_TOKEN` | —               | Sonnen battery API token            |
| `SYNCBOX_BEARER_TOKEN`     | —               | Hue Play Sync Box bearer token      |

Without `MOSQUITTO_PASS` and `PIXDCON2_MQTT_ANONYMOUS`, pixdcon runs without MQTT. `PIXDCON2_MQTT_CONTROL` decides whether
outside clients may control displays over MQTT (scene, address, mode, brightness, settings). By default they may only on a
broker with a login, because anyone who reaches a broker without one could send commands. Scenes read their topics either way.

---

## Scene contract

A scene is a plain ES module with a `render()` function. `init()` and `destroy()` are optional lifecycle hooks.

```javascript
export default {
  name: "my-scene",
  pretty_name: "My Scene",
  deviceType: "ulanzi",  // or "pixoo"
  description: "What it does",

  // Optional: expose typed settings in the web UI
  settingsSchema: {
    show_seconds: {
      type: "boolean",
      label: "Show Seconds",
      group: "Display",
      default: true,
    },
  },

  async init(context) {
    // subscribe to MQTT, preload images, etc.
    context.mqtt.subscribe("some/topic", (payload) => { ... });
  },

  async render(device) {
    await device.drawCustom({ text: "Hi", color: "#00FF00" });
    return 1000; // ms until the next frame; anything else: the device's frame floor
  },

  async destroy(context) {
    context.mqtt.unsubscribeAll();
  },
};
```

A scene that can also draw a past day declares it with `history: { first: "2013-12-22" }`, the first
day it has data for (PIXD-206). It then gets the chosen day through `context.history` (DEVGUIDE, *Past
days*). `power_price` does.

`PUT /api/v2/devices/<device>/history {"day": "2026-12-03"}` shows that day on the display, `{"day": null}`
today again. The display goes back by itself 30 minutes after the last choice, with another scene, a stop
or a restart: the choice is in memory only, never in config.json or on MQTT. Errors: `400 invalid_day`,
`409 no_history`. The device view has it as `history`.

### Scenes that live in another repository

A scene does not have to live here. Its own repository keeps the scene file, its
pictures and its tests; on the display host its directory is mounted below
pixdcon's data directory (`/data/scenes/<folder>/<scene>.js`) and registered in
`config.json` like any other scene. Scene changes are picked up by the file watch.
A picture that is replaced under the same file name needs a restart of pixdcon,
because decoded pictures are cached for the life of the process.

What such a scene may rely on (the scene API):

| Part                    | Contract                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Location                | The scene file sits two directories below the data directory, so `../../lib/…` resolves                                                                                                  |
| `../../lib/pixoo-font.js`  | `BITMAP_FONT` (3×5 glyphs, 15 cells, row by row), `FONT_SPECS`, `measureText(text)`                                                                                                   |
| `../../lib/pixoo-image.js` | `loadPixooImage(path)`, `drawPixooImage(device, image, x, y)`                                                                                                                         |
| Pixoo `device`          | `buf` (64×64×3 RGB), `_setPixel(x, y, r, g, b)`, `clear()`, `push()`, `setBrightness(1–100)`, `drawTextRgbaAligned(text, [x, y], rgba, align)`, `drawPixelRgba`, `drawLineRgba`, `drawRectangleRgba` |
| Ulanzi `device`         | `drawCustom(app)`, `setBrightness(0–255)`, `clear()`, `push(frame)`                                                                                                                      |
| `context`               | `mqtt.subscribe(topic, cb)`, `mqtt.subscribeWildcard(pattern, cb)`, `mqtt.unsubscribeAll()`, `logger`, `settings`, `deviceName`, `sceneName`. `cb(payload, topic, {retain})`: `retain` is true for the broker's stored message, whose age is unknown |
| `render()`              | returns the milliseconds until the next frame (a number above 0). Anything else, `null` included, is "no wish": the next frame comes after the device's `minFrameMs`. A scene does not end itself |

The version of this contract is the pixdcon2 image digest a consumer pins.
Removing or renaming anything in the table, or changing a signature or the frame
format, is a breaking change: it gets a ticket and a notice to the consumers
before the display host is pinned to it. Additions (a new glyph, a new method) are
not breaking, but can change pixels; the consumer's reference pictures on the
pinned digest show that when the pin is raised.

**Testing against the pinned image.** The image ships a renderer that loads a
mounted scene through the real scene runtime with fixed inputs and writes the
frame. MQTT messages come from the scenario, and `fetch()` and `https.request()`
are answered from its `http` list. Any other network use is refused by the
network guard the renderer loads (only loopback is reachable, no program but
Node can be started); run the container with `--network none` as well.

```bash
docker run --rm --network none \
  -v "$PWD/pixoo:/data/scenes/funkeykid:ro" -v "$PWD/test:/work" \
  ghcr.io/markus-barta/pixdcon2@sha256:<pinned digest> \
  node /app/tools/render-scene.js \
    --scene /data/scenes/funkeykid/funkeykid.js \
    --scenario /work/scenarios --out /work/frames
```

`--scenario` is one file or a directory of `*.json`. A scenario names the scene
(`scene`, `deviceType`), freezes the clock (`now`, `timeZone`) and lists `settings`,
`mqtt` messages delivered after `init()`, canned `http` answers, `elapsedMs` and the
number of `frames` to render; `name` becomes the file name. The full format is the
`Scenario` type in `tools/scenario/render.js`; pixdcon's own scenarios in
`test/golden/fixtures/` are examples. Per scenario the renderer writes
`<name>.png`, `<name>.rgb` (raw RGB, row by row) and, for Ulanzi, `<name>.json`
(the AWTRIX payload), and prints one line of JSON. Exit code 0 means every
scenario rendered, 1 a scene or scenario failed, 2 wrong arguments. Every scenario
runs in a process of its own, so a directory gives the same frames as single runs.
The clock is frozen at `now` and moves only by `elapsedMs`: a scene that waits for
a timer in `init()` or `render()` never continues, and the renderer reports that
as a failure. `--timeout-ms` (default 20000) bounds the real time of one scenario.
Comparing the frames with reference pictures is the consumer's job.

---

## The web page

`http://<host>:8080` has three entries (PIXD-147): **Displays**, **Photos** (the album and
its gallery, where everything about photos is done) and **System**.

**Displays** lists every display by room, with new frames' pairing requests on top and **Add a display**
under the list. A display has one page (PIXD-205):

| Part | Pixel display |
| ---- | ------------- |
| On every tab | The picture (click it to enlarge it), the state, **Mode** (Play, Pause, Stop) and **Brightness** (Auto: the scene sets it; Fixed: the level of the slider). Both act at once |
| **Content** | What it shows: a scene, one of the display's built-in modes, or Nothing. Each choice says how well it fits this display; none is blocked |
| **Settings** | The settings of the scene it shows, with live preview, Save and Revert. An unsaved change stays while you look at Content; going to Display or Advanced ends its preview |
| **Display** | Name, room and note; **Screen times**: the hours the display is on, it is dark outside them; the preview's pixel grid and, for an Ulanzi, how often its screen is read. The screen times are saved with **Save**, every other field by itself |
| **Advanced** | What it shows and why, its overrides with Clear, how it runs, **Troubleshooting**, and the link to `config.json` for its address, its type and removing it |

An **override (MQTT overlay)** is a retained MQTT message, for example from Home Assistant, that decides
instead of your choice until it is cleared. **Content** says so, with **Return to** your choice.

States: **Online**, **Starting**, **Idle** (nothing chosen), **Delayed** (no new picture for 30 s),
**Offline** (2 min), **On hold** (its address comes from an override the MQTT broker has not confirmed),
**Preview only** (`"output": "shadow"`: nothing is sent to the display) and **Disabled**.

**System** has the sections **Health** (version, MQTT, displays, log), **Scenes**, **Overrides** (those for
everything; one for a display is on that display), **Configuration** (`config.json` as text) and
**Appearance** (light or dark).

Addresses: `#/displays/<name>` opens Content, `…/scene` Settings, `…/settings` Display, `…/advanced` Advanced, `…/recovery`
Troubleshooting and `…/enlarged` the large picture; a photo frame's name has a `~` before it. The sections of
System are `#/system/health`, `scenes`, `overlays`, `config` and `theme`. Old addresses lead to the new place:
`#/devices/<name>` (the former control page) to the display, `#/devices/<name>/edit` and `#/config/<name>` to
its Display tab, `#/health`, `#/config`, `#/config/raw` and `#/overlays` to their sections of System.

---

## Photo frames (PIXD-136)

Frames that fetch from pixdcon instead of being pushed to: an Inkplate 6 e-paper frame (gets a
playlist of rendered 800×600 pictures with 8 grey levels), OpenPaper L (fetches a colour BMP)
and the iPad slideshow (gets
settings and commands). They are in **Displays**, beside the pixel displays ([the web page](#the-web-page)):

- **Album** — Open **Photos → Change link** and paste a public album link. The form selects
  **iCloud (legacy)** for `www.icloud.com/sharedalbum/#…` or **iCloud (2026ff)** for
  `photos.icloud.com/shared/album/…`. A mismatched source or unsupported link leaves the
  existing setting intact. The page shows the link on the LAN, the source, progress and
  last sync result. For 2026ff, choose **Alle mit dem Link** in Apple's sharing options.
  Anyone with that link can view the album. Keep it out of git and logs.
  pixdcon checks every 15 minutes and stores the mirror in `<data dir>/frames/album/`.
  Use **Change link** in either direction. **Remove link** clears the mirror immediately.
  The previous album stays visible across failed listings, interrupted downloads and restarts
  until at least 90% of the replacement photos are ready. Hidden choices transfer only for
  isolated capture times with matching proportions and image content. Check **Photos →
  Hidden** after switching and hide any missed photos again, especially bursts (it says there
  how many hidden photos are no longer in the album).
  The iPad keeps its legacy IDs until it reports the new source. New files get fresh
  face detection, crops and decode attempts. See [album rollback](docs/DEPLOY.md#album-rollback)
  before switching.
- **Pairing:** a new frame shows a 6-digit code and asks to be paired; the request appears at the
  top of the page with the code, accept it when the codes match. The frame made up its own token;
  pixdcon keeps only its hash.
- **Per frame:** the tabs of a pixel display without Settings. In the head two chips: where the
  frame is (last seen) and its charge with the day its batteries last until; the list of displays
  shows the charge too. On every tab the frame is drawn as it hangs, with **what is on it**
  (OpenPaper: the render it was handed last, by its key, turned as the frame hangs; Inkplate: the
  rendered picture; iPad: the current photo), under it what that is and in which look, and one
  line for what of the page's doing has yet to reach the frame. The settings come from the frame's schema: **Content** has what comes
  next, the everyday actions, the slideshow and the battery; **Display** the rest (name, room,
  night, picture, the calibration wedge of an Inkplate); **Advanced** the facts, New password
  (OpenPaper) and Remove frame. A setting saves when it is changed (typing and sliding settle
  600 ms first); there is no Save button. The Inkplate takes a change at its next sync; for the
  iPad the page says whether the frame took what was sent.
- **A frame's page (PIXD-219; first PIXD-186)** says each thing once, in the order a person asks:
  - **Up next**, beside the picture: the picture that comes next, small, and when (an OpenPaper
    frame's next fetch, counted down; an Inkplate's next change; the iPad's next photo), or in a
    word why none is due (**Paused**, **Stays**). A photo chosen in the page is the **Chosen photo**,
    with **Keep its own order** and, for OpenPaper, its own **Look for this photo**.
  - **What an OpenPaper frame has, and what it gets** (PIXD-219). The page says no more than
    pixdcon knows. `handed` in the frame view is the picture pixdcon gave the frame last: a photo,
    a test card or a comparison, the key and the look of that render, and `confirmedAt` once the
    frame named it at a later fetch. That render is the drawing, and the caption says **Sent to
    the frame** until it is confirmed and **On the frame now** from then; before the first fetch
    **Nothing on the frame yet**; a photo removed since is "a photo that was removed", not shown
    again. What is set or asked for while the frame sleeps (another look, a card, a chosen photo)
    is not on it: it is **Up next**'s. The page reckons none of that: `upcoming` in the frame
    view is what the frame's next timer wake brings, said by pixdcon from the decision that wake
    itself makes (`{kind, guid, key, job, standIn, geometry, chosen, change, why}`; `change:
    false`: that wake is answered with 304, or 404 when it holds no picture yet; `job`: the render made for it, which is the render job
    `render` when that carries the same id; `standIn`: the render a frame that names no picture
    gets first while `key`'s is not made, at its first fetch; `geometry`: the crop of what comes,
    which with the key names one picture). Another photo: "The next photo by date", the **Chosen photo** (`chosen`: the
    playlist's own choice, not a line in the list of changes), the **First photo**, the **Next
    photo** after one that is gone (removed, or hidden on the frame), **The photo again** after
    a card. The same photo in other
    settings: "The same photo, rendered anew", with the look it gets. No change: **Stays** or
    **Paused**, with why ("Nothing new at its next fetch", "No change while test mode is on",
    "The sent photo stays until you remove it", "No other picture to show") and when it fetches.
    A choice of the photo the frame has (Next, then Previous) brings no change either, but that
    fetch takes the choice and the photo's time starts anew: "The chosen photo is the one it
    has", with **Keep its own order** as beside every choice. A comparison that is rendered
    while test mode holds the panel is not promised, in "Up next" or in its own block.
    A removed photo that was the frame's only picture "stays until another picture comes"; with
    another one to show it is on the frame "until its next fetch". A frame that has had no
    picture and whose photos are all hidden is promised none: **No photo to show**, with where
    one is shown again. A picture that
    comes says how its own render stands while that is not ready (queued, its percent and time
    left, not rendered); a render job that is another picture's (pixdcon renders ahead what the
    clock would bring) is not called the next picture, in "Up next", the head's chip or the alert. What pixdcon cannot say ahead is what the wake brings itself: a sensor
    turn, a battery that ends test mode, a frame that lost its picture or did not get the last
    answer.
  - **Picture**, what is done every day: Previous, **Choose or hide photos** (the one main action;
    with a single photo in the album it stands alone, the way back from a test card or a
    comparison), Next, **Pause** or **Resume** of an Inkplate's or an OpenPaper frame's slideshow
    and, for OpenPaper, **Send a photo**. The iPad's are previous, pause or resume, next, Night
    now, Fetch album and **Hide photos**. A frame's picture requests (Previous, Next, a choice, a
    try) run one at a time. How the last one went is said beside the group's name (no line is
    kept for it); a failure gets a line of its own under the buttons.
  - **Try out**, folded away under the picture: Review smart crops; for OpenPaper also **Compare
    on the frame**, Test card and the Test mode switch. It unfolds by itself when one of them
    begins, and at once when one of them did not go through. The comparison names the photo it
    would be of before it is sent (the chosen one when a photo is chosen, else the frame's own).
  - **How a change went** is said beside the control that made it: a photo's look under its
    **Look for this photo** field (the one under the picture is on every tab), a comparison asked
    for from Fine-tune beside that button too. What is asked for on the frame's own picture (its
    two halves step the photos, **Remove** stands in its caption) is said under that picture,
    which every tab shows: the Picture group's own line is Content's. The settings' line with its countdown is no live
    region: what is news of a change is said to a screen reader once, without the clock.
  - **Battery** (`power`, PIXD-218): how full, with the voltage a percentage was worked out from;
    until when the batteries last, as exactly as that is known ("Lasts until about 5 Jan", "early
    Feb", "May") with the range of that day in words; the record so far as a curve with the
    reckoned line to that day; what a new picture, a wake-up without one and a day as the frame is
    set cost; which batteries are in it. **Another kind** and **New batteries put in** ask in
    place; a frame whose batteries' kind was never told asks for it once, with three answers.
    Under the choices of the interval stands the day the batteries last with each: pixdcon's own
    reckoning for each interval (`GET …/power?intervals=`), also for a number typed into Custom
    (asked once the typing rests); the page works out none. Other batteries have another record:
    the curve of the ones before goes when new ones are told. Low, almost
    empty, on USB, charging, a frame not heard of for days (no word of charging then: that was
    so when it was last heard of), a paused slideshow and the first days
    on new batteries (rough figures) each have their words; a frame without `power` shows what
    its own state says, and one without a battery no section.
  - **Device**, on **Advanced** (Remove frame; for OpenPaper also New password), asks before it
    acts, in place, one question at a time (opening one takes the other back, and each Cancel
    takes back its own); its answer sends one request, however often it is clicked.
- **The gallery** (PIXD-212) is the **Photos** page: every photo of the album, newest first, by month,
  without pages; a photo's small picture is loaded when it comes near the window. The album is one
  line at the top (how many photos, its state, **Sync now**, and **Album** with its link and facts).
  **Choose or hide photos** and **Hide photos** on a frame's card lead there with that frame chosen
  (`#/photos/<name>`).
  - **Frames** says where: all frames, one, or several. It decides what is seen and what every
    action changes, and every button names it. With one frame or none it is not there. A photo is
    shown, hidden (greyed, **Hidden**), or different from frame to frame (**Only Kitchen**, **Not
    Living room**); **All**, **Shown**, **Hidden** and **Differs** list them with their counts.
  - The circle on a photo selects it (Shift: everything up to it; **Select** beside a month;
    **Select all**). The bar at the bottom then has **Hide**, **Show**, **Show only these**, **Invert**
    and **Clear**.
  - **This choice** changes the whole choice of the frames at the top: **Copy to other frames**
    (it says before how many photos change on each), **Swap shown and hidden**, **Show everything
    again**.
  - A click opens a photo large, with a switch for all frames and one per frame, and for the
    Inkplate and OpenPaper **Show next**, with when it comes or why it cannot (hidden there, another
    format with **Matching photos only**, not readable). An OpenPaper frame's photo gets its own
    look there too. With one frame chosen the photo it shows is marked **Now**, the one chosen to
    come **Up next**, a photo it would not show with why, and OpenPaper's renders are on the photos.
  - The last action counts: a photo hidden everywhere can be shown on one frame and stays hidden
    on the others. New photos of the album are shown on every frame, also after **Show only
    these**. A new frame starts without the photos that are hidden on every frame.
  - Every step is one request, all or nothing, and has **Undo**, which takes back exactly that step;
    a photo that was changed since then, by a frame or in another window, stays as it is, and the
    line says so. The line also says when a frame may still show a photo until its next fetch or
    sync, when a choice of it was taken back, and when a frame has nothing left to show. A step
    that got no answer is asked for once more under its id, which pixdcon carries out once. What did
    not go as asked is said beside a selection too.
  - Keyboard: the arrow keys, Home, End and the page keys move, Enter opens the photo, Space
    selects it, Escape takes the selection back; in the photo's view the arrow keys step.

  Details: [Hiding photos](#hiding-photos-pixd-139-pixd-212).
- **Send a photo** (OpenPaper, PIXD-174) shows one photo on that frame without adding it to the
  album; no album is needed. Pick or drop a JPEG, PNG or WebP of at most 32 MB and 52 megapixels
  (no HEIC: the installed sharp cannot decode it), set its crop (with Fit on **Smart fill**) and its
  look beside the preview, and **Send photo**. It comes with the frame's next fetch and stays until
  the frame's next regular change (a pause holds it); then the album goes on where it was. **Send
  photo** waits until crop and look are saved. The last one can be used again: that opens a copy
  of it, so what you change there does not touch the photo on the frame. Under the picture
  **Remove** deletes it. When pixdcon does not answer after **Send photo**, the dialog stays locked
  until it is known whether the photo was sent. Details: [A photo sent to one frame](#a-photo-sent-to-one-frame-pixd-174).

Pictures: faces found with YuNet (`vendor/yunet/`, MIT) keep the important part in a "fill" crop;
an e-paper gamma (default 0.65) lifts the shadows before Floyd–Steinberg dithering. The date sits
bottom left in Cormorant Garamond Italic, the iPad frame's face (`vendor/fonts/caption/`, OFL;
`node dev/caption-font.js` makes the glyph file), over a fine white shadow or on a white plate
(`overlay_style`); the photo's number ("#15" or "15/196", setting `number`) can sit bottom right.
The Inkplate's menu shows small previews of the previous and next photo (setting `menu_previews`,
on by default; off opens the menu faster; it changes no picture). Its permanent marks top right can
be switched off one by one: the battery (`mark_battery`) and the charging line (`mark_charging`); at
15 % or less the battery shows anyway, error marks always. Previous and Next under the Inkplate's
picture (or its left and right half), and **Show next** in the gallery, choose the photo it shows next: the list of its next sync (03:30,
or at once with a long press on the frame) starts with it, without the photo shown now.
A frame can leave a photo out (PIXD-139): of itself or of every frame (`POST
/api/v2/clients/<name>/hide`); its playlist leaves it out from the next sync on, and the iPad gets
the lists in its answers. The page hides photos and shows them again in its gallery
([Hiding photos](#hiding-photos-pixd-139-pixd-212)). Without an album link the Inkplate's sync has no playlist, so it keeps its pictures.
An Inkplate gets the whole album as one round (at most 400) and keeps it on its card. The API the frames call (`/api/v2/clients/<name>/…`) is specified in PAIMOS knowledge
`guideline photo-frame-client-api` and pinned by `test/contract/frames-api.test.js`.

### Hiding photos (PIXD-139, PIXD-212)

A hidden photo is in one or both of two kinds of lists, kept in `clients.json` under `hidden`: for
all frames (`all`), and per frame (`frames.<name>`). A frame leaves out what is in `all` and in its
own list. A frame fills the lists itself (`POST /api/v2/clients/<name>/hide` and `/unhide`, with
its token; iPad and Inkplate); the page fills the same lists, with the same rules, and no frame's
firmware changes for it:

| Page route under `/api/v2/frames` | |
| --- | --- |
| `GET /photos` | `{photos: [{guid, taken}]}`: every photo of the album, whatever a frame leaves out or does not match. It needs no frame. Which of them are hidden, and where, is `hidden` of `GET /api/v2/frames`: `[{guid, scope: "all" \| "frame", frame, at, taken}]`. |
| `POST /hidden/set` | One step: `{step, changes: [{hide: true \| false, frames: "all" \| [<name>, …], photos: [<photoGuid>, …]}, …], rev?}`, taken in order, at most 10000 photos in all. `frames: "all"` needs no paired frame. Or its Undo: `{step, undo: <step id>}`. |

A step is all or nothing: one photo, frame or value that is not valid refuses it with 400
`invalid_request` or 404 `unknown_client`, and nothing changes. It changes the lists once, however
many photos: one `rev`, one write of `clients.json` before the answer, and a frame that waits for
commands is woken once. The answer is `{ok, rev, changed, kept, hidden, warning?}`: `changed` lists
the photos whose places changed, `hidden` the whole list as it is now, as in the overview (which
has its number as `hiddenRev`). The page names every photo in question on every frame chosen, also
where it thinks it is so already: a frame may have changed that a moment ago. A copy and a swap are
worked out from what is hidden: they name the number they are from (`rev`), and pixdcon refuses them
with 409 `hidden_changed` when something was hidden or shown again since. A photo
sent to one frame (`sent-…`, [PIXD-174](#a-photo-sent-to-one-frame-pixd-174)) is no photo of these
lists: its id is refused, in every spelling. Like every write of the page the route takes
`Content-Type: application/json` alone.

**The last action counts.** "All frames" is every frame at once, not a rule above them. When a photo
in `all` is shown again on some frames, its entry goes over into the own lists of the others, with
the time it had; no frame's firmware changes for that. Shown again on every frame, it leaves `all`
and every frame's own list. The same holds when a frame shows a photo again on itself (`/unhide`
with `scope: "device"`). `/unhide` with `scope: "all"` takes the entry out of `all` and of that
frame's own list; another frame's own choice stays. A new frame starts without the photos that are
hidden on every frame there is: those in `all`, and those each of the frames has in its own list,
which it then has in its own list too.

`step` is an id of the page's own making, 8 to 64 letters, digits and dashes. A step pixdcon
answered before is answered the same again and not carried out a second time, so a page whose
answer got lost can ask again. An id that comes again with another body is refused: 409
`step_reused`. Undo puts each photo back where it was, with the times it had, and a frame that lost
a choice of it or a comparison has that again, unless something else was chosen for it or that
choice ended since, or an Inkplate synced or came to that photo by itself; a photo that was
hidden or shown again since the step stays and is listed in `kept`. pixdcon remembers the last 64 steps in memory; after
a restart, or that many steps later, a repeat is a new step and Undo is refused: 409
`step_unknown`.

What hiding does to a frame is the same whoever hides: its list leaves the photo out from its next
sync (Inkplate) or fetch (OpenPaper), and the iPad gets the lists with its next answer. A photo
that was chosen to come next is no longer chosen, and a comparison of it ends. The photo a frame
shows stays on it until that sync or fetch. When every photo is hidden for a frame it has nothing
to show: an Inkplate's list is empty, and an OpenPaper frame keeps its panel
([OpenPaper L](#openpaper-l-pixd-173-client-api-240)) until a photo is shown again.

### Pause and resume (PIXD-193)

**Pause** under a frame's picture stops its slideshow; **Resume** lets it go on. The iPad runs its
own show and takes both as commands, as before. An Inkplate's and an OpenPaper frame's slideshow
is pixdcon's, so pixdcon carries the pause out itself and keeps it in `clients.json` (`paused`: a
restart keeps it, and a file without it is not paused). While paused nothing advances on its own,
however long: not by the interval, not with a new day. What a person does still happens as ever:
Previous, Next, a choice in the gallery, a look, a setting, a button on the frame. The frame wakes as
often as before, so all of that reaches it as soon as before.

- **OpenPaper:** it takes effect at once. A timer wake keeps its picture: the frame names it
  (`If-None-Match`), gets 304 and sleeps a full interval, to the night's end when that would fall
  into the night. Pause changes nothing else about its sleep: a button step, a page change or an
  upgrade whose render is not ready at a wake is asked for again a minute later, as without pause.
  The pointer and its time stay, so after Resume a picture whose time has passed
  changes at the next timer wake, and one whose time has not changes when it would have. The real
  fetch decides by the pause as it stands then: paused between a wake's probe and its real fetch,
  the picture stays; resumed there, a due timer steps.
- **Inkplate:** it steps through its list by itself between two syncs, so a pause reaches it with
  its next sync (03:30, or at once with a long press). From then on its list is one picture: the
  one it shows, or the photo chosen in the page, or the next of its order when the one it shows is
  left out. If the frame already reached the chosen photo, that choice is complete.
  Previous and Next follow the saved shuffle while paused. At the end of a
  round, Next starts the same seeded round as Resume. New photos join the end
  in the order the next sync will use. The pictures rendered for
  its round are kept. The sync after Resume hands a whole round
  again, from the photo after the one it shows. Until that sync the page says that the pause, or
  the resume, waits for it. The firmware and the frame's settings are untouched: the list is the
  contract's list, here of one.

The night pause and OpenPaper's test mode are a setting and a mode of their own; each works the
same with the slideshow paused. The page says **Paused** where the time of the next picture
would stand, in **Up next** (an Inkplate's pause or resume that waits for its sync is said in the
line under the picture until then), and the button says what it does next.

**Batteries** (PIXD-218). Each wake-up of a frame leaves one line in `frames/power/<name>.jsonl`:
the voltage OpenPaper measures as it wakes (or the percentage an Inkplate or iPad says itself), USB,
signal, and a short tag of the picture it holds, so a drawn picture shows at the next wake-up. From
it `power` in the frame view says how full it is, what a wake-up, a picture and a day cost, and when
it is likely empty, as a range. OpenPaper's percentage needs the kind of batteries (`POST
/api/v2/frames/clients/:name/power`, also for "new ones put in", which starts the record anew). The
cost begins with typical figures and moves to the frame's own over the first days. Frequent pictures
push the voltage down further than the charge, so days are compared, not hours, and that sag is
worked out beside the cost. A record that cannot be written never keeps a frame from its pictures. `GET …/power` has
the record for a curve. With `?intervals=30,60,180` (whole minutes from 5 to 1440, at most 12, else
400; an empty list asks about none) it also answers `intervals: [{interval_min, empty: {likely, from,
to}|null}]`: when the batteries would be empty with each of these intervals, the frame otherwise as
it is set (its night, its pause, the photos it may show). Each is the same reckoning as the frame's
own day, so near the end a slower interval can have days left where the present one has none (the
voltage at which the frame stops depends on its pace). The costs do not depend on the interval and
are worked out once per answer. Removing a frame removes its record.

`POST /api/v2/frames/clients/<name>/commands` with `{"name": "pause"}` or `{"name": "resume"}`:
for an Inkplate or an OpenPaper frame it answers 200 `{name, paused, pauseTaken, warning?}` once
`clients.json` holds it (nothing is queued, and any other command stays 409 `no_commands`); for
the iPad 201 with the queued command, as before. The views of the two e-paper types list
`commands: ["pause", "resume"]` and add `paused` (what the page set) and `pauseTaken` (the frame
has it: OpenPaper always, an Inkplate once a sync handed it the list that goes with it). The
iPad's view is as it was; it reports `playing` itself.

### Smart fill (PIXD-187)

Under **Displays → the frame → Display → Fit**, choose **Smart fill** to protect detected faces.
New OpenPaper frames start here. Inkplate still starts on **Fill the screen** and existing
frames keep their saved setting. The iPad owns its settings and must advertise `smart`
in `capabilities.settings.fit` before the page offers it.

**Review smart crops** works on any frame, even before switching. **Shape** starts
at **Current**. Select **Portrait** or **Landscape** to prepare the other crop without
turning the frame or changing playback. OpenPaper’s orientation filter follows the
selected shape during review. Hover or focus a preview to see the crop, thirds,
faces, eyes and protected zones. The percentage is the
share of the original photo kept. **Exceptions only** shows automatic fits, kept detections
below 85% confidence and photos where the largest face covers less than 2% of the image.
**Edit crop** lets you drag the frame and resize from its lower right corner. Arrow keys
move it and Shift with an arrow resizes it. **Save crop** can deliberately cut faces.
**Reset to automatic** removes the override. Each crop belongs to one frame, source
photo and aspect, so portrait and landscape can differ. Only Smart fill uses these edits.

Smart fill ignores passers-by below 15% of the largest face area. It protects the eyes and
adds room above the face (40% of its height), at the sides (20% of its width each) and below
(15% of its height). Within these limits it aims for eyes on the upper third, centres a
frontal face or group and leaves space in the direction a single person looks.
The margins follow the head’s rotation. A sideways face is centred on both axes.
If the protected region cannot fit, the frame shows the whole photo. With no detections, edge
density, saturation, local contrast and a small preference for the centre guide the crop.
If content analysis fails, the frame tries the whole photo and the review lists an exception.
A missed face cannot be protected. YuNet results and automatic decisions are cached in
`faces.json` by source fingerprint, with decisions split by aspect and algorithm version.
Manual rectangles live in `clients.json`. Album sync clears detections, decisions and
manual crops for removed or replaced photos. Hidden photos keep their crops.

`GET /api/v2/frames/clients/<name>/photos` lists available photos. Append
`/crops/<guid>` to `/api/v2/frames/clients/<name>` to inspect one decision with GET.
PUT `{source, aspect, crop}` there using the returned source and aspect. A crop is
`{left, top, width, height}` in whole EXIF-upright source pixels, or `null` to reset.
For a specific shape append `?shape=portrait` or `?shape=landscape` to the admin
photo list, decision GET and PUT. Omit it for the current shape.
A changed photo or aspect returns 409. A photo whose file cannot be read right now returns
503 `photo_unreadable`: nothing is stored, ask again later. An iPad can GET the same decision with Bearer
authentication at `/api/v2/clients/<name>/crops/<guid>`. It should report its rotated
stage as `capabilities.viewport: {width, height}`. Without it the preview uses the
iPad mini’s 4:3 panel and reported orientation. The existing iPad app renders locally
and needs a separate update to consume these decisions.

### OpenPaper L (PIXD-173; client API 2.4.0)

**Displays → Add a display → OpenPaper L** creates an offline frame by name and room.
Copy its URL, user and password into the vendor firmware's offline settings. The URL uses
this page's address and must fit the firmware's 128-character limit; use a shorter address
if needed. The password appears once. **New password** (**Advanced** tab, under Device) asks for confirmation in the page, then replaces it immediately. Only its
SHA-256 hash is saved; passwords are absent from overview responses and logs.

The native portrait panel is 1200×1600, Spectra 6 (`epd13`). It fetches
`GET /api/v2/clients/<name>/current.bmp` with Basic authentication. It does not pair, sync,
report state or poll commands. Inkplate and iPad cannot use this route. Missing, wrong and
unknown credentials all get the same 401 with `WWW-Authenticate: Basic`.

pixdcon owns the photo pointer and settings: interval 5…1440 minutes (default 180), night
pause, date or shuffled order, Smart fill, Fill or Whole photo, orientation, date and photo number, the look
with its mixing method (`dither`: Feedback for a new frame, as the look Natural sets it; the nine others are
listed below), saturation, contrast, serpentine
scan (on by default), the caption's letters (below; Tiny with a ring by default) and caption inset
(default 36 px for the mat). New frames default to
Auto (latest valid `X-OpenPaper-Orientation`; absent, −1 and malformed readings retain the
last valid reading, initially portrait). Overrides: Portrait (0), Portrait 180 (180),
Landscape (90), Landscape 180 (270). Previously saved numeric choices retain exactly
their existing buffer turns, independent of the sensor; select Auto to enable sensor
tracking. Auto maps sensors 0/2 to Landscape (the same buffer as explicit 90) and 1/3
to Portrait (explicit 0). Keep **Auto Rotation enabled on the frame**: the firmware
handles the 180° flip for sensor 2/3; pixdcon adds no compensation. This mapping is
anchored to the measured upright picture at sensor 2 with explicit 90. Sensor 0 also
means “flat or unclear”: the firmware starts at 0 when neither axis passes its threshold,
so Auto selects landscape in that case too.
The card shows labels such as “Landscape (auto, sensor 2)”. Landscape content is composed at
1600×1200, captions included, then turned into the fixed 1200×1600 transport buffer.
Orientation changes invalidate picture keys and ETags without changing wake pairing.
Fill crops with face focus; Whole photo preserves the complete EXIF-upright image with
panel-white borders. Matching photos only (`match_orientation`, off by default) filters
playback, Next/Previous and Choose by the effective frame shape; aspect 0.9…1.1 matches
both. If none of the available photos match, all available photos are used and the card
says so. A paused photo stays when a new match arrives. The preview, look samples and
comparison use that held photo until another eligible photo is chosen. An active
comparison keeps its own source through Resume, even if it no longer matches the
orientation. Hiding that source cancels the comparison. Removal and decode exclusions
also make it ineligible. If this happens during a render, pixdcon discards the result
and reselects within the same request budget. Auto still updates the
picture when the frame turns. The test card adds a
“This way up” arrow and effective orientation text. The card shows the measured-colour PNG preview, last seen, voltage (low at ≤4.2 V),
USB, charging, Wi-Fi, firmware, wake reason, sensor orientation and next change. No battery
percentage or remaining-time estimate. An `epd7` report produces a notice and 409 `wrong_display`.

Each firmware wake sends two GETs: an unconditional probe whose body it drops, then the real
request, with `If-None-Match` when it still has a validator. pixdcon pairs them in a persisted
10-second wake session, measured at request arrival before the per-frame lock. Pairing uses
only wake reason, battery, USB, charging, firmware and display: those stay fixed during a wake.
Wi-Fi signal and sensor orientation may change or appear between requests and update telemetry
without changing the pairing. The probe leaves the schedule, pointer, pending page choice and
held card untouched. A probe for a held picture checks the cache first, including
on motion and reset. On a paused frame it starts no render for that picture.
It prefers the current variant, then a verified eligible repeat, then the built-in
waiting picture. A stale repeat or waiting picture leaves a short retry. If the probe
never arrived, the server cannot distinguish a real GET without a validator from
a probe. Either way the frame gets a usable BMP. The pair is made of the device's
facts alone: no setting, revision, mode or left-out list is part of it. A page edit,
a hide on any frame, a mode change, a restart or a migration between two legs can
change what is answered, never which wake a request belongs to. The real request
checks the current selection, render and validator. A lone probe
expires without consuming a photo; a restart between requests preserves the pair, also when
neither request has a validator. The probe window covers the observed ~1-second pair and the
8-second render budget. After committing a real GET, pixdcon remembers its arrival and exact
`If-None-Match` value or absence. Requests with the same wake signature and validator state
reuse that decision for 38 seconds from preparation of the real response, or for 30 seconds
when that was a 304. This includes time spent rendering before the retry window starts.
Each retry refreshes the window, which survives a restart. An eligible successor already offered keeps its place and display
time through album sync, migration, look and settings edits and mode changes, in the variant
valid at the retry. Three things replace it: the photo stopped being eligible, the page
asked for a card since, or the page queued a choice the wake did not start with. Selection
then runs again from where the wake started, so the press or the due timer still counts
once. A press leaves only the card it found: a card requested after the press, or after
its answer, is shown. Asking again for the same card or photo is a new request.
Re-selecting the photo on the panel consumes the choice even on a 304. A cold retry can repeat those bytes while
the new variant renders. Only a button still waiting for its first successful offer
can leave a step for the following timer. The window covers a body that stalls: the
firmware gives it up 15 seconds after its last byte and asks again 1–3 seconds later. With
3 seconds for the final save that leaves 17 seconds for the body, which takes about 9 on
good Wi-Fi. No other wake comes that soon. A new wake following a successful 200 needs
about 46 seconds for transfer, conversion and drawing, at least 40 with the fastest
transfer. A 304 has no body that can stall, and a new press can follow it sooner, hence
its shorter window. Every sleep lasts at least 60 seconds, in test mode too. After a failed update
the frame tries again after 60–300 seconds (its own sleep setting, clamped), then after 15
and 60 minutes. A new unconditional probe cannot match a conditional real leg. A probe alone
still expires after 10 seconds. The snapshot lasts the full probe window so an orphan probe
followed by another pair cannot skip a photo. A button acknowledging the newly offered ETag can start
a new decision at once; indistinguishable requests without a validator inside the window
share one decision. A double press needs no press-time debounce. A dropped probe connection
is normal; its HTTP status does not clear the frame's validator. In-wake real GET retries
(up to three attempts, 1–3 seconds apart) keep the same decision, including after a double press
or an error cleared the validator. Only transport failures or incomplete bodies cause these
retries; an HTTP error such as 404, 500 or 503 ends that wake.

An acknowledged timer changes photo when due, with 3% early tolerance capped at 120 seconds;
it never advances early across the night pause. Days late still advances once. While the
slideshow is paused (PIXD-193, above) no timer advances; the rest of this paragraph holds. A button or
**Next** / **Show next** requests a change. A choice waits for the next eligible
photo fetch. While filtered out or behind a comparison it stays pending. Another
photo's validator cannot confirm it. Previous and Next start from the eligible
choice or the current picture. A new choice replaces the old one and clearing it
returns the frame to its own order. A new card or choice replaces an outstanding
button move. Editing a photo's look keeps that move. A failed delivery write
preserves page changes made during the write, including **Back to the photos**.
The controller schedules the corrected playback for saving and flushes it on stop.
If the requested picture becomes ready while the controller saves a retry alarm,
it checks again before sending a 304, a repeat or the waiting picture.
Motion, reset, HEAD and a repeat leave the pointer alone. The pointer is saved before the
answer. `If-None-Match` acknowledges the last delivered picture: a timer with an older tag,
or none after a failed first download, retries the same photo even when late. A forced reset
without a tag fetches the same picture again. The ETag follows the effective
render. Schedule, order and inactive preferences leave it unchanged. An acknowledged due timer
still steps after a settings change or a numbered album addition. An overdue unacknowledged
timer retries its photo with a full new interval, counted from the real request. An error clears
the firmware's stored validator (and replaces the picture with its error screen); recovery
offers the same photo again, without skipping ahead.
Left-out photos and photos removed from the album are skipped. First delivery with
no eligible picture returns 404 `no_images`. If an established frame loses its
album, a conditional GET keeps the panel with 304. An unconditional GET can get
the waiting picture. Neither sends excluded photo bytes. The frame then sleeps one
interval (to night end at night, 60 s in test mode): no render is outstanding, so
there is nothing to ask again for in a minute. The server cannot confirm that a transfer
refreshed the panel: the page calls what the frame was given last **Sent to the frame**, and **On
the frame now** once the frame named that picture at a later fetch (`handed.confirmedAt` in the
frame view); a change that was sent and has yet to be confirmed stands in the line under the
picture too ("sent 15:21, confirmed at the next fetch"). **Test card** holds six flat inks, grey and synthetic
skin-tone ramps, a 1 px border and corner rulers at 10/20/36/50 px until Next, Show next or a button wake.
It works without an album or with all photos left out. **Compare on the frame** holds one visible album
photo in four labelled quarters until Next, Show next, a button wake or **Back to the photos**. **Feedback**, **Balance**, **Print** and **Current**
share the same crop, orientation, tone controls and scan setting. The first three use
the measured mixture model and all six inks. Current uses that photo’s effective settings;
when its method is one of the three, the last quarter shows **Jarvis–Judice–Ninke** on the
calibrated inks instead, under that name, so no method is shown twice.
Both cards sleep a full interval counted from each fetch, or until night ends; they never
shorten sleep because the held photo is overdue. A photo that does not
decode keeps the last picture and the requested move pending. It counts once per wake that
asked for it, whether face detection or the renderer found out; rendering ahead, previews
and samples count nothing. After three such wakes the photo is skipped,
logged once and listed on the frame card. Its failure count survives restart; an unchanged
album sync does not retry it. A changed source file or metadata makes it eligible again.
A file that cannot be read just now (too many open files, missing until the next sync) says
nothing about the photo and never counts as a decode failure. The frame keeps its picture
and asks again with the growing delay of a failed render. After three such wakes the
slideshow passes the photo by for now and goes on with the next, also when it is the one on
the frame, one chosen on the page (the choice stays pending) or in a comparison (which ends for
good). Passing by never leaves the frame without a photo to try, though a comparison ends then
too. A paused frame keeps its photo, and a restart starts over. After each album sync pixdcon
reads the file itself and offers the photo again once that works; of its failed renders only
those that could not read the file are forgotten. `GET /api/v2/frames` counts the photos passed
by as the frame's `unreadablePhotos`, and the gallery calls them not readable. A changed
file is a new photo. The sync downloads a photo again when its file is there but cannot be
read, and replaces the file only with a picture that decodes. If that does not help, the next
download waits longer each time, a day at most.

200 and 304 carry `ETag` and a valid, non-empty `Last-Modified`. Each frame keeps distinct,
stable dates across restarts for tags its playback, pending wake or actions still reference
and for the 32 most recent tags. An older, unreferenced tag may get a new date on reuse.
ETag decides whether a timer can advance. Last-Modified prevents the firmware's
empty-validator comparison from suppressing a recovery draw.
Both carry a freshly computed `X-OpenPaper-Sleep-Seconds` (60…86400), sleeping through
night to its local end, including DST. Current and next pictures are warmed ahead.
One worker runs CPU jobs serially. An interactive request promotes any matching
warm-up, including shared face detection. Interactive renders can interrupt
background renders below 50% progress, face detection below 20%. Inkplate photo GETs
and short OpenPaper delivery jobs, including the first calibrated picture,
take priority even over active research previews. Interrupted work
restarts after the GET's worker jobs. Preview PNG conversion waits its turn.

When a render needs another wake, the server holds the picture with 304. A button or
unconditional request can instead repeat the exact previous eligible BMP and validators.
Without an eligible repeat, a cold research photo or direction card can be
delivered in calibrated JJN first. A later timer upgrades that picture, even in test
mode. A comparison always uses its labelled methods. An unconditional GET needs bytes
when the frame has lost its validator, even
if pixdcon remembers an earlier offer. When neither a render nor a repeat is available,
that GET gets a “Preparing picture” BMP with a short retry. Its validator keeps the
waiting screen steady until the picture is ready. It confirms no page actions and
still permits immediate recovery with a ready calibrated picture.
Pending replies preserve the playlist, choice, held card and delivery pointer. A real
pending button survives restart. A timer retries its step, motion leaves it pending
and keeps the short retry, so a wake by motion or reset in between cannot postpone
the step to the next scheduled change.
Uncached research photos and all uncached comparisons get 150 ms to finish. A cached BMP has the ordinary
5.5 s allowance. The 8 s deadline covers queueing and persistence. A stall can
return 503 `render_pending`.

Sleep follows what is outstanding after the answer, and pause has no say in it.
Pending sleep (a render not ready, a button step owed, an upgrade, a waiting screen)
starts at **60 seconds** and doubles on render failure, bounded by
the scheduled sleep (one fresh interval if overdue), night end and the firmware's
60 s minimum. When the validator matches the effective render key and crop or focus,
the frame gets 304 with the scheduled sleep even after cache eviction. This includes
a button or timer that wraps to the same picture. The server keeps the last validated
offer separately so a failed replacement cannot force a redraw of the original.
The night check allows for the final save, the 9 s download of a repeated body
with a matching validator and the full 46 s transfer and draw for a changed picture.
With a body it takes the retry window's share for weak Wi-Fi: 3 s for the save and 17 s
instead of 9 s for the body.
Schedule changes during that save also apply to the outgoing alarm.
If a clock change skips the next daylight window or puts morning beyond 24 hours,
pixdcon looks for an earlier safe minute. If the entire firmware range lacks a
safe alarm, it logs a warning and uses the 24-hour maximum. This can happen when
the only daylight hour falls in the spring clock gap. Test mode keeps its
60 s poll. Failed keys also suppress early render
attempts. After three failures the frame gets calibrated Jarvis–Judice–Ninke (JJN)
for that photo, preserving crop, allowed inks, tone and captions. The chosen method
stays configured. A cache write failure after a pending reply counts toward the
same limit; an unreadable photo file does not. The server tracks up to 4096 failed keys. Interrupted research
attempts survive restart. Other failures stay in memory. A new key or clearing
the affected cache permits a fresh attempt.
The output is a top-down 4 bpp BMP with the firmware's six ink indices, so the firmware need
not dither it again. The renderer shares EXIF, crop and face focus with Inkplate. After
contrast around sRGB mid grey, it maps CIELAB lightness to the paper range and computes
ink proportions from measured solids and mixtures. Colour fades smoothly near grey,
especially in shadows, and compresses gradually near the panel's gamut limit. Calibrated
JJN uses black and white for pure greys. Natural with Feedback can use all six inks
in a grey. Each ink's coverage error diffuses separately to keep the dot mix
stable across gradients. Captions follow dithering, in black and white only: Classic is black
Cormorant Garamond Italic with a white ring; Tiny (3×5 dots) and Small (5×7) are white pixel
letters, upper case, set dot by dot, with a black edge of one dot or none. The date sits bottom
left and the number bottom right, inside the caption inset, upright in every orientation.
Sierra 2 is the two-row, divisor-16 kernel. Serpentine applies to
the diffusion scan. Atkinson distributes six eighths of the error, giving a stronger
tone change than the full-error kernels. Ink palette, mixing and tone are separate renderer
inputs; renderer version, calibration hash and source identity invalidate every cached variant.
The preview uses the six RGB values from epdoptimize `spectra6`, commit `eda8588`, Apache-2.0.
Mixing calibration also uses the DEPG1330RTE133F5HP patches from paperlesspaper-docs
`1c0dc71` (2026-11-10). Actual colours depend on the panel and lighting.

#### A photo sent to one frame (PIXD-174)

A sent photo is one more photo with an id of its own (`sent-` and 32 hex digits) that **Choose a
photo** delivers: the same choice, wake, retry and confirmation, and the action **Sent photo** in
the status line. The rotation, the numbers ("15/196"), the gallery and every other frame never see
it, and it has no number on its picture. From it **Previous** goes back to the album photo
that was up before it, **Next** to the one after that, also once it was removed.

Three things about it are the owner's to decide (PIXD-197). They are values in one object,
`SENT_POLICY` in `src/frames/sent-photos.js`, not settings on the page; the dialog's words follow, and
`GET /api/v2/frames` has them as `types.openpaper.sent`. The first value is the default:

| `SENT_POLICY` | |
| --- | --- |
| `stay` | `"interval"`: until the frame's next regular change. `"until-removed"`: until it is removed, another picture is chosen or a button is pressed. The frame then treats the photo as if it were paused, and only while the photo is up |
| `caption` | `"none"`. `"taken"`: the day the photo was taken, as **Date on the picture** writes it; without one in the photo, nothing. Of the EXIF only that day is kept (in the photo's record in `clients.json`, nowhere else), read at the upload and checked; back at `"none"` it is dropped at the next start, with the renders that show it. Never a number |
| `keepLast` | `true`: the photo sent last is kept to be sent again. `false`: it is deleted once the frame has moved on and nothing names it any more (its wake may still ask for it, so that is one wake later). One that could not be decoded stays until it is removed or another is sent, so that the page can say so |

| Route (`/api/v2/frames/clients/<name>`) | |
| --- | --- |
| `POST …/photos` | the file's bytes as `application/octet-stream`; 201 `{guid, width, height, bytes, look: null, cropped: false, warning?}`. Nothing changes for the frame |
| `GET`/`PUT …/crops/<guid>`, `PATCH …/photos/<guid>/look`, `GET …/preview.png?photo=<guid>` | as for an album photo, on its own frame alone |
| `POST …/next {photo: guid}` | sends it |
| `POST …/photos/<guid>/copy` | "Use again": a new draft from its file, with its look and crops; 201 as an upload, with that look (`null`: the frame's) and whether it has a crop made by hand. 422 `broken_photo` when the file was damaged since it was stored |
| `DELETE …/photos/<guid>` | removes it: file, renders, crop and look. Still to come, it is taken back; on the frame, the album's next photo follows at the next fetch. `warning` when it is no longer shown but its file could not be deleted yet (tried again) |
| `DELETE …/photos/<guid>/draft` | the page is done with it: `{ok, discarded}`. Deleted only if it was never sent, which pixdcon decides |

The frame's view lists them as `sent: [{guid, at, sentAt, width, height, state:
"draft"|"waiting"|"showing"|"past"|"broken"}]`, the one sent last first. `broken`: three wakes
could not decode its file. It is then taken back, the frame goes on with the album and the page says so.
A file that just cannot be read is passed by after three wakes like an album photo's, but not
taken back: it still waits, and comes once an album sync finds that it can be read. While no album
photo can be read either, or without an album, it is tried at every wake. No sync downloads or
replaces a sent photo.

Without a date to draw a sent photo has no caption, so **Date on the picture**, **Photo number**, **Caption**,
**Edge** and **Caption inset** are no part of its picture: changing them while it is on the frame does not
redraw it. A photo that is used again is a new photo to the frame: sent while the same one is up, it is drawn
once more.

Refused, in words for the page: 400 `upload_incomplete`, 409 `wrong_type` (not an OpenPaper
frame), 413 `photo_too_large` (bytes, megapixels, or more than 8 bits per colour at a size that
needs too much memory), 415 `unsupported_photo` or `unsupported_media_type`, 422
`broken_photo`, 500 `storage_failed`, 503 `upload_busy` (one upload at a time; or less than
600 MiB free, the renderer's own rule; or no room in the renderer: try again shortly) or
`photo_unreadable` (the file of a photo that is there cannot be read right now). What a file is, its first
bytes, its header and a full decode say, never its name or type; the limits are checked on the header, before a pixel
is decoded. An upload goes to a file as it comes and is decoded in the frames' one render worker, so its pixels are
never in memory together with a render's. What a frame fetches goes first, with its probe or its real GET, a short render
or a long one: a decode that runs stops for it and starts again after it. The decode goes before the renderer's other work.

pixdcon keeps a new JPEG in `frames/sent/` (folder 0700, files 0600): upright, sRGB, at most
3200 px, without EXIF, GPS or any other metadata. The file as it was uploaded is deleted at once; when that fails it is
tried again every ten minutes. It keeps the photo last sent (`keepLast`), so that it can be sent again,
and an older one only while the frame or a pending choice still names it; removing the last one brings no older one back. An upload that was never sent goes
when its page closes, at the latest after a day; at most four of them are kept per frame. A restart keeps all of
this. How long a photo stays is decided in one place (`#kept` in `src/frames/sent-photos.js`).
A file is deleted only after a `clients.json` that no longer names it is on disk. When `clients.json` is missing or
damaged at start, no file is deleted: the photos stay in `frames/sent/` (listed in `clients.json` as `unclaimed`), so
restoring its backup brings them back. The same goes for a photo whose own record in it is damaged, and for all of them
when a frame shows or waits for a sent photo that has no record and was not removed.

**Before a rollback** to a version without this feature, remove the sent photos on the page. Then wait until the page
shows an album photo as **delivered** for each frame that showed one: choose one, and its line under the picture goes
from "sent …, confirmed at the next fetch" to "delivered". One more fetch is not enough: when the album photo is not
rendered yet, or no album photo can be had, that fetch leaves the sent photo as the frame's place. Or restore the backup
taken before the update, with the controller stopped. There is no other clean-up. Otherwise the old version:

- starts the album over on a frame that shows a sent photo, or whose sent photo was removed and not yet followed by an
  album photo: by date at the oldest photo, shuffled with a new round. It does not know the place that is kept for the
  time after a sent photo;
- never shows a photo that still waits. The album goes on where it was, and the page says "Sent photo" is waiting until
  you choose another photo;
- drops the entries when it next saves `clients.json`. The files stay in `frames/sent/`, unused, and are deleted when a
  version with this feature starts again.

#### OpenPaper looks and render cache (PIXD-190)

In the page a frame's settings open with the nine looks as cards, each with a sample of the
photo on the frame: the panel seen from a distance, and in a circle a crop of its ink dots. Their
heading is **Look for all photos**: it is the frame's look, which every photo gets unless it has
its own (below).
**Fine-tune** under them holds what the look set: the **mixing method** (a list in three groups,
the three methods tuned to this panel first, each with what it is good at, how long one picture
took here lately and two small pictures), the serpentine scan (the four classic methods only),
the colour preparation (fixed to the ink mixtures for the new methods), the inks and the tone.
Its line says how it stands against the look ("As Natural sets it", "3 changes to Natural") and
**Reset** sends the look again. The two-tone colour sits on the Two-tone card and stays as chosen
across looks: the page sends it with every look, since a look alone resets it to red.

A sample is not a small render: it is the full picture the frame would get, kept in the render
cache under the key that picture has, so choosing what a sample shows finds its render there.
Samples are rendered only while the looks are in sight (the methods' once Fine-tune is unfolded),
at background priority and under the same guards as every render. Each open page holds the
samples it asks for while it keeps asking: a page that is closed or hidden lets go of them, and
two pages never take each other's. A sample that is not there says how it stands, on a look's
card and in a method's row alike (queued, rendering with pixdcon's percent, not rendered with
pixdcon's reason; a small picture that could not be loaded is said as that and tried again). The
circle's crop is taken where the picture has dots to show: at the middle of what the card shows
while it has, else at the nearest place that has (a look with flat areas of one ink would show an
empty circle otherwise).

Under the frame's picture, **Try out** begins with **Compare on the frame**: one block that sends
the comparison, says where it is (rendering with pixdcon's own percent and time left, rendered and
due at the next fetch, on the frame), and once the frame fetched it turns its four cells into the
buttons that take the winner ("Use Feedback", "Keep JJN"). No method lies in two quarters: when
the photo's own method is one of the three new ones, the last quarter shows the method until now
(Jarvis–Judice–Ninke) under its name, and "Current" marks the photo's own where it lies. Taking a
method makes it the frame's and, for a photo with a look of its own (which sets that photo's
method), takes that look off the photo; the block says so beforehand, asks pixdcon what the photo
gets afterwards and reports only that. **Back to the photos** and Cancel end it, and stop its
render when that still waits or runs. How
the picture the frame gets next stands is said where that picture is, in **Up next** ("Next
picture rendering… 40 % · ~12 s", "queued", "not rendered · the frame keeps its picture"; ready
is not said), and in the card's alert when it was not rendered. After the picture's settings come two sections for all frames: **Rendering** (what
failed, with Try again, after which a sample of that render says at once how it stands; what
runs; what waits and what for; the last renders) and **Render
cache** (how full, amber from 90 % with what the limit does; the photos by size with their
renders as chips, a green dot on a render that fits a frame's settings as they are now; deletion
of one photo's renders or of all, each asking in place; the photo a question is about keeps its
row until the question is answered, also when the list no longer has it). With the frame chosen, the gallery says on each photo which renders it has
(marked: rendered for this frame's look, so it comes without waiting), and its view of one photo
offers a look of the photo's own.

**One photo's own look (PIXD-193).** The frame's look is the default for all its photos. A single
photo can have its own, set with **Look for this photo**: in the gallery's view of one
photo, and under the frame's picture (the Picture group) for the photo drawn there.
When the preview changes, the selector closes until the new photo has loaded. Both are the
same field and the same request; its first choice, "As the frame: Natural", is the way back. The
caption under the drawing says whose look the photo has: "as the frame · Natural" (with the
method where it is not the look's own: "as the frame · Natural · JJN"), or "own look · Vivid" with
**Use the frame's look** beside it. Taking a comparison's winner removes the compared photo's own
look, as said above.

Choose a **Look** first, then adjust **Fine-tune**. Natural mixes with **Feedback** on the ink mixtures
(Markus's decision of 2026-12-19, PIXD-193): calibrated colours, placed by the first of the three
methods tuned to this panel. It is what a new frame starts with. A frame stored before that
change, on Natural with Jarvis–Judice–Ninke on the calibrated inks as Natural set it then, follows
the look to Feedback once, at the first start after the update (`presetsRev` in `clients.json`
says it was done; the page shows it as a settings change that waits for the frame). A method that
was chosen stays, and so does Jarvis–Judice–Ninke picked in Fine-tune afterwards. It also stays
the fallback after three failed renders of a photo, and the last quarter of a comparison whose
photo has one of the three new methods. The other looks are as they were: Vivid, Black and white
and the two-tone looks mix with Jarvis–Judice–Ninke. Vivid raises contrast and saturation. Black and white
diffuses grey into black and white dots. Poster and Ink drawing use solid areas of
six inks or two respectively. Two-tone adds a selectable accent to black and white.
Warm uses red and yellow. Newspaper uses an 8×8 Bayer screen, Grain a repeatable
64×64 blue-noise screen. Captions always use black and white.

`PATCH /api/v2/frames/clients/<name>` accepts the following keys inside `settings`
for OpenPaper. Sending a look resets the picture controls below to its preset, then
applies any other controls in the same request. Send `{"settings":{"look":"natural"}}`
to reset. Geometry, captions and the slideshow schedule stay as configured.

- `look` accepts `natural`, `vivid`, `bw`, `poster`, `ink`, `twotone`, `twotone-warm`,
  `newspaper` or `grain`.
- `dither` accepts `jarvis-judice-ninke`, `floyd-steinberg`, `atkinson`, `sierra-2`,
  `feedback`, `balance`, `print`, `none`, `bayer` or `blue-noise`. PATCH also accepts
  `mixing` as an alias. Responses and the form use `dither`. `serpentine` is boolean.
- A method change selects `prepare: "mixtures"` for Feedback, Balance and Print,
  `"calibrated"` for the others. Pass `prepare` explicitly to override. Mixtures
  predicts colour from the measured panel solids and pair interactions. A photo in
  the light of one colour the inks cannot do (violet, say) would lose its light and
  dark to it: when the mixtures keep less than 60 % of a photo's contrast, its colour
  is taken back evenly until they keep 85 % (PIXD-216). Every other photo is as it was. Feedback
  refines individual dots and swaps neighbours, Balance alternates pair changes
  with swaps and blends three panel predictions, Print adds stronger contrast,
  sharpening and chroma to Feedback.
- `inks` accepts `calibrated`, `original` (palette RGB in the calibrated mapper),
  `custom`, `bw`, `accent` or `warm`. The `accent` colour and entries in the
  `custom_inks` array are `blue`, `green`, `red` or `yellow`. Black and white
  remain available. The BMP always uses the same legal six panel codes.
- `brightness` and `contrast` range from 0.5 to 1.5, `saturation` from 0 to 2,
  all in steps of 0.05. `optimize` applies automatic exposure and contrast.
- `caption_font` accepts `classic`, `tiny` or `small` (default `tiny`): how the date and
  the number are drawn. `classic` is the Cormorant caption with its white ring, as before
  there was a choice; `tiny` and `small` are white pixel letters 5 and 7 dots high.
  `caption_edge` accepts `none`, `shadow` or `ring` (default `ring`): black dots one dot
  right and down, or all round, the pixel letters; Classic ignores it. `date` and `number`
  still switch each caption off. A frame stored before these settings existed gets the
  defaults. A date, number or comparison label triggers one picture change. A direction
  card stays unchanged. Rendering starts at startup so the first wake can receive the
  change. If the render is still running, the frame keeps its picture and retries.
- `PATCH /api/v2/frames/clients/<name>/photos/<guid>/look` takes `{look}` and
  returns `{guid,look,warning?}`. A preset overrides that frame’s fine-tuning
  for this photo, using its selected accent. Send `null` for the frame default.
  Frame views expose the overrides as `photoLooks`, keyed by album guid.

The preview decodes the selected BMP, including a failure fallback. A cold panel
may still be showing the interim JJN version. Rendered variants share a
1 GiB least-recently-used cache in `frames/spectra/`. Each `.s6` file contains a 512-byte
metadata header followed by the BMP. Restart retains the cache. Source identity,
renderer version, calibration, effective settings, caption and Smart fill inputs
identify variants. Only the matching ink mode includes `accent` or `custom_inks`
in the key, and only a frame that shows a caption (a date, a number or a comparison's
labels) in Tiny or Small includes `caption_font` and `caption_edge`: Classic, and a
frame without a caption, keep the key and the cached picture they had. The resolved focus or crop is checked again on lookup.

| Admin route under `/api/v2/frames` | Response |
| --- | --- |
| `GET /render-cache` | `{bytes,limitBytes,entries,photos,queue,recent,failures}` |
| `GET /render-cache/photos?offset=&limit=` | `{total,offset,limit,photos:[{guid,taken,bytes,renders}]}`: the cache by photo, the largest first; `limit` 1 to 60 (default 20); `renders` as in the next row; a test card's renders are the group `test-card` |
| `GET /photos/<guid>/renders` | `[{key,look,mixing,kind,bytes,at,frames}]` with the names of matching frames |
| `DELETE /photos/<guid>/renders` | `{deleted}` across all frames |
| `DELETE /render-cache` | `{deleted}` for the whole OpenPaper cache |
| `POST /renders/<key>/retry` | `{ok:true}`: a failed render is tried again now; 404 `unknown_render` unless that key has a recorded failure |
| `GET /clients/<name>/samples[?methods=1][&consumer=<id>]` | `{guid,taken,turn,looks:{<look>:{id,geometry,state,progress,etaMs,error}},methods?}` (`geometry`: the crop the cache holds that render in, null while it has none): the frame's photo in every look, with `methods=1` in every mixing method too; `consumer` (8 to 64 letters, digits, dashes, underscores) is what the asking page calls itself |
| `GET /renders/<key>.webp?turn=[&g=]` and `<key>.png?turn=[&g=]` | a small picture of a cached render: the panel from a distance (long side 640 px), and 28 × 28 of its ink dots; `turn` (0, 90, 180, 270) is the frame's buffer turn; `g` (a frame view's `handed.geometry`) asks for the render in that crop alone, 404 `unknown_render` once the cache holds another one under the key; 503 `render_pending` while too many are being made (ask again) |
| `DELETE /clients/<name>/comparison-card` | `{ok:true,ended}`: Back to the photos; a comparison render that waits or runs stops |

Queue entries carry `{id,frame,guid,taken,mixing,look,kind,reason,state,progress,startedAt,etaMs}`.
`kind` is `photo`, `comparison` or `card`; `reason` says what the render is for: `current` (the
picture the frame gets next), `next` (rendered ahead), `fetch` (a frame is waiting for it),
`preview` (the page's picture) or `sample`; `taken` is the photo's day, null for a card.
Recent outcomes keep the last 32 distinct render keys as `{id,guid,taken,mixing,look,kind,frame,ms,at,ok,error?}`.
`failures` lists every key with a failure on record, newest first, as
`{id,guid,taken,look,mixing,kind,frame,error,count,unread?,at}`: the retry delay is in force for
it. `unread` is how many of the `count` attempts could not read the photo's file; the fallback
comes when `count - unread` reaches 3. `look`, `mixing`, `kind` and `frame` are null for a failure recovered
from an interrupted-render marker after a restart. `id` is the render key everywhere.
Timestamps are epoch milliseconds. Progress is a fraction from 0 to 1. Unknown
progress, start time and estimated remaining milliseconds are null. A frame’s
`render` describes its expected next picture with `{id,guid,mixing,look,state,progress,etaMs,error}`
or is null without a candidate. States are `queued`, `rendering`, `ready`, `failed`
and `missing`. A failure fallback reports `state: "failed"`, a safe `error` message
and `fallback: true` for the requested method. Both DELETE routes schedule a fresh
warm-up of the OpenPaper frames. Cache controls never move the playlist.

**What the page asks beyond that (PIXD-190 UI).** None of these routes moves a frame's pointer,
playlist or schedule.

- **Who needs a render.** A render is one picture under one key, and frames or pages with the same
  settings and photo need the same one. Each of them holds a claim on that key: a frame on its
  picture now and next, or on its card or comparison, and on what its fetch or the page's
  preview asks for until it next says what it needs; a page on the samples it shows, for as long
  as its lease lasts; and a caller that waits for the picture at once (a frame's fetch, the
  page's preview), for its frame, until the render ends. A render that waits or runs stops when
  the last claim on its key is gone, whichever frame or page started it: a comparison for good
  (a waiting caller alone does not keep one), anything else unless it is past halfway. A claim
  that came later, from another frame or page, keeps it; a render that could not be stopped any
  more and is needed again before it ends is kept, not rendered twice. Removing a frame takes
  its claims, those of the pages that showed it, and those of callers that still wait for its
  picture (they are answered `503 render_pending`).
  No render starts, or starts again, without a claim. A picture asked for while its stopped
  render is still on its way out is `queued` at once, with its claims, and starts when that one
  is gone; taken back before then, it is not rendered. A research render the renderer
  interrupts for a frame that fetches is started again only while someone still needs it.
- **Retry.** `POST /renders/<key>/retry` forgets the key's failure history (the retry delay, and
  the fallback to the calibrated method after three failures) and its failed outcome, then warms
  every OpenPaper frame as a settings change does, and starts the render again at once when a
  page still holds it as a sample (a look or a method that is not the frame's own), as that page
  asked for it. A render nobody needs any more is simply forgotten; the page asks for its
  samples anew right after a retry, which starts one whose lease had ended.
- **Samples.** `GET /clients/<name>/samples` answers for the photo the frame's preview shows (a
  comparison's, the one chosen to come, the one on the frame, else the first of its order). The
  selected look is the frame's settings as they are, fine-tuning included; every other look is
  what a PATCH of that look (with the frame's two-tone colour) would give. A method is the
  frame's look as the look sets it, with that method and the preparation it brings: the methods
  are compared on equal terms, and a tone slider renders one picture anew, not ten. So `id` is
  the key of the render the frame itself would use for a look, and for a method while Fine-tune
  is otherwise as the look sets it. A look of the photo's own does not apply. Asking starts the missing renders at background priority,
  through the same path as every render (joined by key, memory guard, failure backoff, queue
  limits; the research methods not in the first two minutes after a start; none for a key that
  already fell back). A question holds the sample renders it names for 15 s, in place of what
  the same `consumer` asked for before; the page asks again every 2 s while one renders. A sample
  render that nobody holds any more is cancelled, at the next question or when the last lease on
  it ends (a closed or hidden page asks nothing and so lets go): a lease of another frame's page
  on the same picture, or a frame that is to get that very picture, keeps it. Pages that give
  no `consumer` share one lease per frame. `turn` is the frame's buffer turn. 404 `no_images` without a
  photo, 409 `wrong_type` for another frame type, 400 `invalid_request` for any other query.
- **Small pictures.** `GET /renders/<key>.webp` and `.png` read one cache entry (the read counts
  as a use) and answer `Cache-Control: private, max-age=31536000, immutable`: key, turn and
  extension say all of the picture. A key can come to hold another render of the same photo (a
  refreshed focus moves the crop): the picture of what a frame was handed is asked for with its
  crop too (`g`), is kept by it, and is not the new render's; the samples of the looks and the
  small picture beside **Up next** name their crop as well. A picture whose photo is not known
  any more when it is answered (its render was cleared while it was made) is `no-store`. Unknown or evicted keys answer 404 `unknown_render`. Each is
  one decode in the frames' one render worker: two are made at a time, at background priority
  (behind whatever a frame or the page waits for, before a render nobody waits for), 32 more wait
  their turn, and one more answers 503 `render_pending`, as does a decode the renderer had to
  shed. The page asks again after a pause. The dot crop is the 28 × 28 place nearest the middle
  of what a look card shows that has at least half as much change from dot to dot as the
  liveliest place there.
- **A frame's fetch comes first.** The render pool keeps the last eighth of its queue (8 of 64
  places) for a frame that fetches (`current.bmp`, an Inkplate GET), and the render jobs the last
  4 of their 64; whatever the page asks for cannot take them. Should the renderer still have no
  room (pool or queue full, the job shed), `current.bmp` answers as for a render that is still
  running: the frame keeps its picture (304, or the last picture again) and comes back in 60 s.
  No failure is counted, since nothing is wrong with the photo, and it is never an HTTP error.
- **The cache by photo** and **the gallery.** `GET /render-cache/photos` pages through the cache
  grouped by photo. `GET /clients/<name>/photos` adds, for OpenPaper only, `renders:
  {<guid>: [{look,mixing,kind,fits}]}` for the listed photos that have any; `fits` marks the
  render this frame would show of the photo now. Other frame types answer `{photos}` as before.
- **Comparison.** An OpenPaper frame view carries `comparison: null |
  {id,guid,taken,methods,current,state,progress,etaMs,error,offered,deliveredAt}`: `methods` are
  the four quarters in the card's order, none twice (Feedback, Balance, Print, then the photo's
  own method; when that is one of the three, `jarvis-judice-ninke`, and the card is rendered so),
  `current` is the method the photo has now (its own look counts), `state` is the card's render.
  `offered` and `deliveredAt` are said of this render alone (`id`): the last real fetch was
  answered with it, and a later request named that answer. A change to settings or to the
  actual crop clears both indications until the frame fetches and confirms the new render.
  `DELETE /clients/<name>/comparison-card` ends a comparison (a plain test card stays) as a page
  picture action named `Photo again`, so the next wake decides afresh, in test mode too; a photo
  chosen to come stays chosen. Its render stops if it still waits or runs, as it does when the
  frame is given another picture or the comparison is sent anew with other settings. A render
  another frame shares goes on for that frame and stops when the last of them lets go. It is
  idempotent.
- **Looks.** `GET /api/v2/frames` lists what each look sets once per type, in
  `types.openpaper.looks` (`{<look>: {dither, prepare, inks, accent, custom_inks, brightness,
  contrast, saturation, optimize, serpentine}}`), so the page says what was changed from a look
  without a copy of that table.

**Memory and release checks.** The three research methods are the expensive ones. Feedback is
Natural's and so a new frame's (PIXD-193); they run only where a frame's effective settings or an
explicit comparison select them. Startup,
sync and cache clearing defer their automatic research warm-up until two minutes
after start, including research selected by a photo's own look. A pending picture
change on an established frame, including a caption migration, gets an immediate
start. When the expected timer will advance during that delay, the successor gets
priority. Explicit choices and requests can run immediately. The worker's
`RENDER_WORKER_LIMITS` caps V8 old space at 96 MiB and young space at 16 MiB.
Heap exhaustion or a 60 s timeout fails the active job and a new worker handles
the queue. These limits exclude typed-array storage and native allocations.

Before each research render or comparison, including resumed work, the server
checks what the process may still take: `process.availableMemory()` first, which
knows a container's memory limit on Linux and counts reclaimable memory on macOS.
Under a cgroup limit that figure is limit minus usage, and usage includes the
page cache of every file the service read; the cgroup's `inactive_file` (cgroup
v2 `memory.stat`) is added back, or a long-running container with a large album
would refuse every render. On Linux the host's `MemAvailable` in `/proc/meminfo`
counts as well when it is lower. A source that answers nothing is left out; with
none, `os.freemem()`. Below `MIN_RESEARCH_MEMORY` (600 MiB, the measured 334 MiB
process peak plus 266 MiB headroom), the attempt fails with `Not enough memory`.
Availability can change during a render. The check and the marker write below
may hold the renderer for 5 s at most: a volume that stalls longer fails the
attempt as `Render could not start`, which counts like any failure, and every
other job goes on.

The server writes a small `<key>.running` marker in `frames/spectra/` before
dispatch. Completion, failure, preemption and cancellation remove it. Startup
converts a leftover marker into a `.interrupted` record with the attempt count
and start time. Each interruption counts once as `Render interrupted`, so three
process kills on the same photo key select JJN. Success or cache deletion clears
that key's record.

Before enabling research methods on a battery frame, the coordinator and owner
must verify first pairing and cold button wakes on a real panel with no cached BMP.
Check the initial draw, any bodyless 304, validator recovery and the next timer's
upgrade without a skipped photo. On hsb1, check peak container memory and render
time for Balance under normal display load before release.

Admin routes: `POST /api/v2/frames/openpaper {name, room?}` → 201 `{path, user, password}`;
`POST /api/v2/frames/clients/<name>/password` → replacement credentials (both `no-store`);
`POST …/test-card` (no album required), `POST …/comparison-card` (visible photo required); `GET …/photos` for eligible choices; existing `PATCH …/<name>`,
`POST …/<name>/next`, `GET …/<name>/preview.png`, and `DELETE …/<name>` manage the frame.
Like the rest of the page, these admin routes use the controller's existing LAN access model.

Before updating, back up `clients.json`, `faces.json` and the album together (with the sent photos in `sent/`) as a snapshot
of the frames state. Without `sent/`, a restored `clients.json` loses the sent photos whose files are gone; the frames
go on with the album. Before rolling back to a version without sent photos, see
[A photo sent to one frame](#a-photo-sent-to-one-frame-pixd-174). To roll back `pixdcon2-edge`, stop the controller and copy the current
`clients.json` aside first. For `1e27b08` or later, keep the current store with the previous
image so you retain new pairings, password changes, settings, hides and playback position.
`1e27b08` reads this store but discards the in-progress wake, `choiceId`, `cardId` and
`validatedPicture` on load. Its page shows cancelled actions as pending or sent.

Restore the pre-pin snapshot only when rolling back to a version before PIXD-194
that supports OpenPaper. This rewinds all changes since the snapshot. A rollback to a
version without OpenPaper support drops unknown OpenPaper entries on its next save.
Inkplate and iPad entries survive. Keep the backup for a later upgrade or add OpenPaper
again and enter its new password on the device. Restore only with the controller stopped.

**Test mode / Normal operation (PIXD-185)** is an OpenPaper-only switch in the frame card (under **Try out**; off is normal operation).
Test mode answers picture requests with a 60-second sleep, including during night hours.
Timer wakes keep the current photo: matching ETags receive 304 without a redraw.
Fresh sensor readings and album metadata alone do not redraw an acknowledged picture.
Next, Previous, Choose, render settings, Smart fill overrides, Test card, a comparison and Back to the photos
request a new picture on the next fetch. Firmware button wakes retain their usual behavior.
Each page picture action extends an absolute idle deadline by 15 minutes; frame fetches,
previews and firmware buttons do not extend it. Mode and deadline survive restarts.
Mode ends at the deadline, manually, or when the same request reports USB disconnected
and battery voltage below `OPENPAPER_TEST_MIN_MILLIVOLTS` (provisional 9000 mV,
chosen above every reading seen so far: 6.756 V on USB, 2026-12-18). This makes
any battery wake with fresh voltage end test mode until PIXD-185's real-frame
measurement replaces it with the measured threshold. After a real GET answered in test mode,
the first normal wake holds its photo and restarts the normal interval. If the frame never
fetched in test mode, its existing schedule stays due as before. Night hours apply
immediately again. Missing/malformed battery headers
cannot combine stale readings to end test mode.

The line under the frame's picture shows test mode's idle time left and what has not reached the frame; its
last item unfolds to each recent picture action's delivery status. When the frame was last seen and its charge
are in the page's head, the expected next fetch with its countdown is in **Up next**. The page names each action in its own words (Next photo, Previous photo, Chosen photo,
Settings changed, Smart fill, Test card, Comparison, Photo again), whatever spelling the `kind` has; a kind
it has no name for is shown in its own words, capitalised. An action has four states.
“Waiting for the frame” (`pending`): no answer has carried it yet. “Sent 15:21, confirmed at the next
fetch” (`sent`): a real GET was answered with it, and `sentAt` is the time of that answer, the newest one
when it went out more than once; a probe, a HEAD and a fetch answered with an error send nothing. That
includes the 503 of an answer that was ready but could not be written down within the 8 s deadline: once
the write is through, each action gets back the answer and the time it went out with before (none, when it
never did), and that is saved; a delivery the request's validator confirmed stays confirmed. pixdcon
cannot see a download the frame loses, so such an action stays sent while its target is retried.
While a delivery write is pending, the page shows the committed photo, alarm and action
times. A real validator confirms its earlier offer even while a replacement is
still rendering. A choice or card
withdrawn before it goes out is marked “cancelled” (`cancelled`). If it already went out,
the next real fetch can still confirm its own ETag. A replacement picture cannot confirm it.
It becomes “delivered” only when a later real GET acknowledges that action's offered ETag, including
on the first 304 when the action leaves the picture unchanged (then without ever being sent); probes
and HEAD do not confirm delivery. This confirms receipt, not a physical panel redraw. When some actions
wait and others were sent, the line says both, the newest first: “3 changes · waiting for the frame”,
“4 changes · sent 15:21, confirmed at the next fetch”.
The expected fetch includes a provisional 46-second transfer/draw allowance after a 200;
a 304 adds only the requested sleep. Enabling test mode cannot wake a sleeping frame:
until it connects, a sleep longer than 60 seconds plus that allowance, or an unknown sleep,
shows a hint to press reset once, with the
expected time when known. Picture errors carry the 60-second sleep header only while
test mode is active; normal operation retains the firmware's error backoff.
Actual wake timing and battery consumption are not measured yet: the two constants in
`web/frames/openpaper.js` stay placeholders, without numeric estimates, and the page says what
test mode costs only once both are real numbers.

`POST /api/v2/frames/clients/<name>/test-mode {enabled: true|false}` returns the frame view;
non-OpenPaper clients receive 409 `wrong_type`, non-boolean input 400 `invalid_request`.
OpenPaper page views add `testMode: {startedAt, until}|null`, `nextFetchAt: epoch ms|null`
and `pictureActions: [{id, kind, at, sentAt, deliveredAt, status: "pending"|"sent"|"delivered"|"cancelled"}]` (latest 16).
`sentAt` is null until a real answer carried the action, and for one stamped before pixdcon kept that time.
Times are epoch milliseconds; `nextFetchAt` estimates from the last real answer's sleep,
not an assurance that an offline frame will connect. Existing Inkplate/iPad shapes stay unchanged.

## MQTT topics

All pixdcon topics are prefixed with `home/hsb1/pixdcon/`:

| Topic                         | Direction          | Description                                                                       |
| ----------------------------- | ------------------ | --------------------------------------------------------------------------------- |
| `.../health`                  | publish retained   | Health status + error count                                                       |
| `.../state`                   | publish retained   | Running state + per-device frame counts                                           |
| `.../config/effective`        | publish retained   | Merged effective config                                                           |
| `.../<device>/telemetry`      | publish retained   | Per-type snapshot every 60s. Ulanzi: `/api/stats` payload (uptime, bat_raw, wifi_signal, ram, temp, …). Pixoo: `{reachable, brightness, cur_clock_id, ip_address, ts}`. |
| `.../<device>/mode`           | subscribe retained | `play` / `pause` / `stop` per device                                              |
| `.../overlay/device/+/scene`  | subscribe retained | Override the scene for one device                                                 |

A choice on the page (**Content**) persists to `config.json` and clears that device's retained scene
overlay, including its scene field in a blob overlay. Other devices and overlay
fields stay intact. While MQTT is offline, the local scene overlay is cleared at
once and the retained clear waits for reconnect. See `DEVGUIDE.md` for retry and
restart behavior.

The **Display** tab saves each field when you leave it: only that field changes in
the latest `config.json`, and no overlay value is copied into the file.

Scene settings overlay topics per device + scene:

```
pixdcon/<device>/<scene>/settings/<key>
```

---

## Deployment on hsb1

hsb1 runs pixdcon in the container `pixdcon2-edge`. See `docs/DEPLOY.md` for the full
guide: the live files on hsb1 are the truth; the repository holds no live config.

```bash
# Logs
ssh mba@192.168.1.101 "docker logs -f pixdcon2-edge"

# Scene file change (hot reload, no restart; drift check + backup first):
scp scenes/pixoo/home.js mba@192.168.1.101:~/docker/mounts/pixdcon/scenes/pixoo/

# Config: through the API on hsb1, never by copying a file over the live config.
# Prefer the targeted calls (POST /api/scene to switch a display); a whole-file
# POST /api/config/file has no conflict check (docs/DEPLOY.md path B)

# src/, web/, lib/, assets/, Dockerfile or dependency change: merge → image pixdcon2:sha-<short>
#   → OPS pins it in nixcfg (docs/DEPLOY.md path C)
```

---

## Recovery — AWTRIX device dropped to AP mode

After a brownout / NVS hiccup an AWTRIX device sometimes loses WiFi credentials and broadcasts an open `AWTRIX_<id>` access point with a captive portal at `http://192.168.4.1`.

To re-provision without typing anything:

1. Join the device's `AWTRIX_<id>` SSID in your WiFi menu (open network, no password).
2. `./scripts/awtrix-rescue.sh <expected-lan-ip>` — sources home-WiFi credentials from the agenix-managed env file (`~/.inspr/secrets/agents/HOMEWIFI.env`, vars `HOMEWIFI_SSID` + `HOMEWIFI_PASS`), POSTs them to `/connect`, then pings the LAN IP until the device rejoins.
3. (`<expected-lan-ip>` is optional — leave off to push and skip the verify wait.)

Script never prints the password and uses `curl -F 'password=<file'` to keep the secret out of argv.

---

## License

AGPL-3.0 (full text in [LICENSE](LICENSE)) | Markus Barta
