# Pixoo 64 HTTP API Reference

**Device:** Divoom Pixoo-64 (64×64 LED matrix)  
**Protocol:** HTTP POST to `http://<ip>/post`  
**Content-Type:** `application/json`

---

## Key Differences vs AWTRIX

|                    | AWTRIX (Ulanzi)                 | Pixoo 64                                             |
| ------------------ | ------------------------------- | ---------------------------------------------------- |
| Endpoint           | `http://<ip>/api/*`             | `http://<ip>/post` (all commands)                    |
| Format             | REST, varied paths              | Single endpoint, `Command` field in body             |
| Brightness range   | 0–255                           | **0–100**                                            |
| Brightness command | `POST /api/settings {"BRI": n}` | `{"Command":"Channel/SetBrightness","Brightness":n}` |

---

## Validated Commands

### Brightness

```json
POST http://<ip>/post
{"Command": "Channel/SetBrightness", "Brightness": 50}
```

| Value | Effect                     |
| ----- | -------------------------- |
| 5     | Very dark (good for night) |
| 50    | Medium                     |
| 100   | Full brightness            |

**Validated 2026-03-09** against Pixoo-159 @ 192.168.1.159:

- 5 → visually very dark ✅
- 50 → visually medium ✅
- 100 → full brightness (matches app slider max) ✅

**Range: 1–100.** Never send 0 — makes screen black, looks off.  
**Wrong command:** `Device/SetBrightness` → returns `"Request data illegal json"` (silently fails).

### Draw (custom image)

```json
POST http://<ip>/post
{
  "Command": "Draw/SendHttpGif",
  "PicNum": 1,
  "PicWidth": 64,
  "PicOffset": 0,
  "PicID": 1,
  "PicSpeed": 1000,
  "PicData": "<base64 RGB888>"
}
```

Frame buffer: `64 × 64 × 3 = 12288` bytes, base64-encoded. RGB order.

### Channel / Screen

```json
{"Command": "Channel/SetIndex", "SelectIndex": 3}   // switch to custom channel
{"Command": "Draw/ResetHttpGifId"}                   // reset GIF ID counter
{"Command": "Channel/OnOffScreen", "OnOff": 0}       // screen off (NOT brightness=0)
{"Command": "Channel/OnOffScreen", "OnOff": 1}       // screen on
{"Command": "Channel/GetAllConf"}                    // read only; LightSwitch 1 = screen on, 0 = off
{"Command": "Channel/GetIndex"}                      // read only; SelectIndex = the channel, 3 = custom
```

### System

```json
{"Command": "Sys/GetConf"}                           // returns device config (error_code: 0)
{"Command": "Channel/GetAllConf"}                    // returns channel config incl. Brightness field
```

---

## Response Format

Always JSON. Success: `{"error_code": 0}`. Unknown command: `{"error_code": "Request data illegal json"}`.

Note: `error_code` is a **number** on success, a **string** on failure — check type.

---

## Notes

- Brightness persists across reboots (stored in device flash).
- After ~300 `Draw/SendHttpGif` pushes the display can stop responding — firmware bug. Mitigate with `Draw/ResetHttpGifId` on init.
- No brightness read-back via API — `Device/GetDeviceSetting` and `Device/GetAllConf` return "illegal json". Use `Channel/GetAllConf` instead.
- **Never send `Brightness: 0`** — makes screen visually black but doesn't power off. Use `Channel/OnOffScreen` with `OnOff: 0` for that. Driver floor is 1.
- **"Off" is not enough for dark.** After `OnOff: 0` the firmware goes back to the Cloud Channel (1) within about two seconds, by itself. On 30 Dec 2026 a Pixoo64 was lit with its clips while `LightSwitch` said 0; a frame and another `OnOff: 0` were accepted and changed nothing. Selecting channel 3 while it is off keeps the screen off, and it stays on 3. pixdcon does that with a black frame, and checks it every 10 s (PIXD-238).

---

## home.js Scene — Icon Design Notes

Documented here since these patterns recur in scene development.

### Nuki lock icon

Uses transparent 7×7 PNG overlays plus a separate offline dot.

**Four states:**

| MQTT state                          | PNG asset             | Meaning            |
| ----------------------------------- | --------------------- | ------------------ |
| `null`                              | `nuki-stale.png`      | No known state yet |
| `"locked"` (1)                      | `nuki-closed.png`     | Locked             |
| `"unlocked"` (3)                    | `nuki-open.png`       | Unlocked           |
| `"locking"` (4) / `"unlocking"` (2) | `nuki-transition.png` | Transitioning      |

**Offline dot** — two amber pixels to the right of the icon (`cx+4`):

- Shown only when ICMP ping to the lock IP currently fails.
- Does not replace the last known MQTT lock state.
- Separate from the state icon: a lock can show locked/unlocked/transitioning and still carry the offline dot.

**Implementation notes:**

- All 4 PNGs are 7×7 px, stored in `assets/pixoo/`
- Loaded/cached at scene init via `loadPixooImage()` in `lib/pixoo-image.js`
- Alpha-blended onto the framebuffer:
  - `alpha = 0` → skip pixel
  - `alpha = 255` → overwrite pixel
  - partial alpha → blend onto current framebuffer
- Anchor: `cx - 3, cy - 3` (centers 7px icon at cx/cy)
- Offline dot: `cx + 4, cy - 1` and `cx + 4, cy`

This separates two independent signals:

- **state** = last known MQTT lock state (the icon)
- **reachability** = current ping result (the dot)

### Skylight tiles (W13, W14)

Side-by-side 4×6px tiles. Frame: mid-gray. Fill: dark red (closed) / bright green (open).

- **Closed**: full 4×6 frame + 2×4 fill.
- **Open**: panel 1px shorter (tilt effect); gray shadow row at bottom (3D depth cue).

### Sliding door (terrace)

12×9px. Frame: mid-gray. Fill: very dark red (closed) / very dark green (open).

- Handle pixel: bright red (closed) / bright green (open), inner edge of each panel at vertical center.
- Closed: panels meet at center seam, handles face inward.
- Open: panels slid to outer edges, handles face outward.

### Bottom row indicators (PS5 / TV / PC)

Bottom row uses **two independent indicator layers** below the device icon:

1. **Power dot** — one centered pixel below each device icon.
   - Green: device power above configured on-threshold
   - Amber/orange: device off or standby
   - Gray: telemetry stale
   - Applies to PS5, TV, and PC

2. **SyncBox line** — a horizontal 3-dot / 5-dot line below the power dot.
   - Applies only to PS5 and PC
   - No SyncBox line is drawn under TV

SyncBox line semantics:

- **Gray 3px** — target not selected by SyncBox
- **White 3px** — target selected, but ambilight/sync effect is not running
- **Blue 5px** — target selected and ambilight/sync effect is actively running

Important nuance:

- white still applies if the target device itself is off/standby but the SyncBox target is selected
- blue requires both:
  - selected SyncBox target matches the device input
  - SyncBox reports active syncing (`syncActive === true`)

This allows the UI to show three independent facts at once:

- whether the device itself is powered on
- which SyncBox output/target is selected
- whether the ambilight effect is currently active

### General palette conventions

| Role             | Color                        | Notes                                          |
| ---------------- | ---------------------------- | ---------------------------------------------- |
| Frame/outline    | `[160,160,155]`              | Mid-gray — same for doors + skylights          |
| Closed fill      | dark red                     | Doors: `[50,10,10]` / Skylights: `[120,15,15]` |
| Open fill        | dark/bright green            | Doors: `[8,35,12]` / Skylights: `[30,160,50]`  |
| Handle/indicator | Matches state                | Red closed, green open — skylight fill colors  |
| Shadow/AA        | `[20,20,20]` or `[40,40,38]` | 50% black for AA; dark gray for 3D shadow      |

---

**Last Updated:** 2026-03-09  
**Validated on:** Pixoo-64 (firmware as of 2026-03)
