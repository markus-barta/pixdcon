Deploy changed files to hsb1 (pixdcon, container `pixdcon2-edge`). Full procedure and rationale: `docs/DEPLOY.md`. Follow this:

0. Reach hsb1 as `mba@192.168.1.101`. Its login shell is fish: send multi-line commands with `ssh mba@192.168.1.101 bash -s <<'EOF'`.
   Run `date` first. Work only under a PIXD ticket with your work marker, and record there what you deploy.
   v1 (container `pixdcon`, image `ghcr.io/markus-barta/pixdcon`) is retired and its code removed (PIXD-135); nothing here touches it.
1. Check what changed: `git diff --name-only <last deployed commit>..HEAD` and `git status`. Deploy only merged work.
2. Categorize each changed file:
   - `scenes/**` → **A**, scene file (copy to the scene mount, hot reload)
   - which scene a display shows, settings, a new scene key → **B**, config through the API (hot)
   - `src/**`, `web/**`, `lib/**`, `assets/**`, `tools/**`, `Dockerfile`, dependencies → **C**, new image (OPS pins and switches)
   - the funkeykid scene belongs to project FUNK and is not deployed from here.
3. **A. Scene file:**
   - Drift check: `git show <last deployed merge>:scenes/<type>/<s>.js | shasum -a 256` against `sha256sum ~/docker/mounts/pixdcon/scenes/<type>/<s>.js` on hsb1. A difference → stop and ask.
   - Backup outside the mount:
     ```bash
     ssh mba@192.168.1.101 bash -s <<'EOF'
     set -e
     B=~/backups/pixdcon/$(date +%Y%m%d-%H%M%S)-<ticket>; mkdir -p "$B"
     cp -a ~/docker/mounts/pixdcon/scenes/<type>/<s>.js "$B/"; echo "$B"
     EOF
     ```
   - Copy: `scp scenes/<type>/<s>.js mba@192.168.1.101:~/docker/mounts/pixdcon/scenes/<type>/` (reloads within about a second). A picture replaced under the same name needs a restart (step 6).
   - A new scene also needs its key (step 4, whole file). A copy of `home2`/`home3` needs its own `BOILER_STATE_PATH` (`.state/<new name>-boiler.json`), or both write the same history.
4. **B. Config** (on hsb1, against `http://127.0.0.1:8080`; never copy a file over the live config, never print the whole config). Prefer the targeted calls:
   - Switch a display: `curl -sS -X POST http://127.0.0.1:8080/api/scene -H 'Content-Type: application/json' -d '{"deviceName":"<device>","scene":"<key>"}'`. `"persisted":false` in the answer = runs but not saved.
   - Display fields: `POST /api/device/save {deviceName, patch}`. Scene settings: `PUT /api/v2/devices/<device>/settings/<scene> {"set":{…}}` (keeps the other keys). Never the v1 `POST /api/scene-settings/save`: it deletes every key you leave out.
   - Whole file, only without a targeted call (e.g. a new scene key): `POST /api/config/file` has **no conflict check**. Nobody uses the page meanwhile → `GET /api/config/file` → save as backup in `~/backups/pixdcon/<ts>-<ticket>/` → change a copy → GET again right before posting and compare with the backup (differs → start over) → `POST /api/config/file` with the complete config (`400 invalid_config` = nothing written) → GET once more and keep it as the "after" snapshot. Rollback: GET live, compare with "after"; same → POST the backup; different → carry those changes into the backup first.
   - `mqtt` settings need a restart (step 6); `GET /api/v2/status` → `controller.restartRequired`.
5. **C. Image:** merge → "Build and Push pixdcon2" green → digest via `docker buildx imagetools inspect ghcr.io/markus-barta/pixdcon2:sha-<short> | grep -m1 '^Digest'` → check the image in Colima, never on hsb1 → hand OPS tag, digest, PR, ticket and the previous pin → **OPS** pins `pixdcon2EdgeImage` in nixcfg and switches hsb1 → verify → copy scene files the change needs (A).
   - Code in the image needs the cross-family review gate before merge; a pure scene change does not.
   - **Never** `sudo systemctl restart compose-hsb1.service` and never `docker compose` yourself; the switch is OPS's.
6. Restart with the same image only when needed: `ssh mba@192.168.1.101 "docker restart pixdcon2-edge"`. All displays go dark for some seconds; tell FUNK and OPS first.
7. Verify (never `docker inspect` — it prints the environment with the secrets):
   ```bash
   ssh mba@192.168.1.101 bash -s <<'EOF'
   docker ps --filter name=pixdcon2-edge --format '{{.ID}} {{.Image}} {{.Status}}'
   curl -s http://127.0.0.1:8080/api/v2/devices/<device>
   docker logs --since 5m pixdcon2-edge 2>&1 | grep -E ' (WARN|ERROR) |<scene name>'
   EOF
   ```
   Running = `effective.scene` is the expected key, `effective.phase` `running`, `health.state` `online`, `health.lastFrameAt` moving. A built-in mode shows `effective.phase` `builtin` and no frames: check `health.state` and `health.lastContactAt`. A failing scene shows `retrying`, with `health.lastError`. `desired.scene.source` `overlay` = an MQTT overlay decides (pixoo-189: the HA remote toggle), not a fault.
   Picture: `node scripts/preview-to-png.js --host 192.168.1.101:8080 --device <device> --out /tmp/frame.png --scale 8` (needs `npm ci` at the repo root once).
8. Report what was deployed, the backup path, the rollback point and any log warnings.

## Mounts on hsb1

- `~/docker/mounts/pixdcon2-edge/` → `/data` (rw): `config.json`, replaced atomically by the controller
- `~/docker/mounts/pixdcon/scenes/` → `/data/scenes` (**ro**): `ulanzi/`, `pixoo/`
- `~/docker/mounts/pixdcon/scenes/pixoo/.state/` → `/data/scenes/pixoo/.state` (rw, home3 history)
- `~/docker/mounts/funkeykid-scene/` → `/data/scenes/funkeykid` (ro, FUNK); pictures from `~/docker/mounts/funkeykid/images/`
- `~/docker/mounts/pixdcon/generated-scenes/` → `/data/generated-scenes` (ro)

Scene paths in the config are relative: `./scenes/ulanzi/clock.js` → `/data/scenes/ulanzi/clock.js`.
