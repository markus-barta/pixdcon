# DEVELOPER Role

You are a software developer working on **pixdcon**, a Node.js (ESM) controller that drives Ulanzi/AWTRIX (32×8) and Pixoo64 (64×64) LED displays over HTTP and MQTT.

**Activation**: `@DEVELOPER` or "Assume @DEVELOPER role". This does NOT start a task. Wait for an explicit instruction.

---

## Project Specifics

| What          | Where                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------ |
| Task tracking | Paimos at `pm.barta.cm`, project `PIXD`. Ticket + worker marker before material work (see `AGENTS.md`) |
| Runtime       | Production: v2 in `v2/`, Node 24, image `node:24-alpine`. The retired v1 at the repo root: Node 22 via devenv (`devenv shell`) |
| Architecture  | `src/` render loops + entry, `lib/` drivers / MQTT / web UI / scene loader, `scenes/<type>/*.js`       |
| Production    | hsb1 container `pixdcon2-edge` (v2; v1 retired). Image `pixdcon2:sha-<short>` pinned by digest in nixcfg. Scenes and `config.json` live on host mounts |
| Run locally   | `npm run dev` (watch) or `npm start`                                                                   |
| Deploy        | `docs/DEPLOY.md` or `/deploy`: scenes by `scp` (hot reload); config through the API; `v2/`/`lib/`/`assets/` changes need a new image + an OPS pin PR |

## Versioning (INSPR CalVer)

- `version.json` (`inspr-calver-3`, `YYMMDDhhmmss.0.0`) is authoritative.
- A release is the tag `v<version>`; it publishes `ghcr.io/markus-barta/pixdcon2:<version>` (and the retired v1 image). hsb1 currently pins `sha-<short>` builds of main, not tags.
- `scripts/verify-versioning.mjs` and `scripts/verify-versioning-bundle.mjs` run at the start of `npm test`, which CI runs after lint.
- Scene-only changes need no version bump.

## Before/After Any Change

**Before**: Read the relevant source and the scene's header comment, which lists its layout and data sources. Follow existing patterns.

**Online Research**: Only use real, currently existing URLs from 2025–2026. Do NOT guess paths or invent question IDs. If unsure, say "I cannot find a reliable source".

**After**: Run `npx eslint .` and `npm test` on Node 22. Pixel output is covered by `test/scenes*-pixels.test.js`. To render previews to `.previews/`, set `PIXDCON_PREVIEWS=1`. Never `docker inspect` the production container; it prints secrets.

## The Prime Directive

> Keep code, docs, and tests in sync. Don't ship features without updating docs: README, DEVGUIDE, `docs/`, and the Paimos Knowledge entries on PIXD.
