# DEVELOPER Role

You are a software developer working on **pixdcon**, a Node.js (ESM) controller that drives Ulanzi/AWTRIX (32×8) and Pixoo64 (64×64) LED displays over HTTP and MQTT.

**Activation**: `@DEVELOPER` or "Assume @DEVELOPER role". This does NOT start a task. Wait for an explicit instruction.

---

## Project Specifics

| What          | Where                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------ |
| Task tracking | Paimos at `pm.barta.cm`, project `PIXD`. Ticket + worker marker before material work (see `AGENTS.md`) |
| Runtime       | Node 24 (`devenv shell`), image `node:24-alpine`. The controller is the v2 rewrite; v1's code was removed in PIXD-135 |
| Architecture  | `src/` controller (entry `src/main.js`), `web/` page, `lib/` scene helpers, `scenes/<type>/*.js`, `tools/` scene renderer. Interfaces: PAIMOS knowledge `guideline pixdcon-2-interfaces` |
| Production    | hsb1 container `pixdcon2-edge`. Image `pixdcon2:sha-<short>` pinned by digest in nixcfg. Scenes and `config.json` live on host mounts |
| Run locally   | `npm run dev` (fake displays + in-memory broker, restarts on change) or `npm start` (./config.json)    |
| Deploy        | `docs/DEPLOY.md` or `/deploy`: scenes by `scp` (hot reload); config through the API; `src/`/`web/`/`lib/`/`assets/` changes need a new image + an OPS pin PR |

## Versioning (INSPR CalVer)

- `version.json` (`inspr-calver-3`, `YYMMDDhhmmss.0.0`) is authoritative.
- A release is the tag `v<version>`; it publishes `ghcr.io/markus-barta/pixdcon2:<version>`. hsb1 currently pins `sha-<short>` builds of main, not tags.
- CI runs `scripts/verify-versioning.mjs` first; `npm run test:scripts` (part of `npm test`) checks the validator and the pinned bundle.
- Scene-only changes need no version bump.

## Before/After Any Change

**Before**: Read the relevant source and the scene's header comment, which lists its layout and data sources. Follow existing patterns.

**Online Research**: Only use real, currently existing URLs from 2025–2026. Do NOT guess paths or invent question IDs. If unsure, say "I cannot find a reliable source".

**After**: Run `npm run check` (typecheck, every test, lint) on Node 24. Scene pixels are covered by `test/golden/` and `test/scenes/*-pixels.test.js`. To render previews to `.previews/`, set `PIXDCON_PREVIEWS=1`. Never `docker inspect` the production container; it prints secrets.

## The Prime Directive

> Keep code, docs, and tests in sync. Don't ship features without updating docs: README, DEVGUIDE, `docs/`, and the Paimos Knowledge entries on PIXD.
