# pixdcon container image (published as ghcr.io/markus-barta/pixdcon2).
#
#   docker build -t pixdcon2 .
#
# .dockerignore keeps the build context to what is copied below (an allow-list).
#
# Layout in the image, the same as in the repository (src/scenes/v1-shared.js):
#   /app/src, /app/web, /app/node_modules     the controller
#   /app/tools                                scenario renderer for scene tests (render-scene.js)
#   /app/lib, /app/scenes, /app/assets        scene helpers, the scenes, their sprites
#   /app/version.json, /app/vendor            release coordinate, its presentation bundle, the YuNet model,
#                                             the caption glyphs
#   /data                                     mount a DIRECTORY here (config.json is replaced
#                                             atomically, which a single-file bind mount cannot do)
#
# Mounts on the host (production on hsb1: docs/DEPLOY.md; details in PAIMOS
# knowledge "guideline pixdcon-2-interfaces"):
#   <data dir>                → /data                    config.json, config.json.bak
#   <scenes dir>              → /data/scenes             the scene files the displays run
#   <generated dir>           → /data/generated-scenes
# At start the controller creates /data/lib and /data/assets as links to /app/lib and
# /app/assets, so mounted scenes resolve ../../lib and ../../assets.
#
# src/config/migrate-v1.js is the one-shot seed that turned v1's config.json
# into the first config of this image (PIXD-117); v1 itself was removed in PIXD-135.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# onnxruntime-web (photo frames' face detection, PIXD-136) ships 145 MB of
# builds; Node needs three files of dist/ (src/frames/faces.js).
RUN npm ci --omit=dev && npm cache clean --force \
 && find node_modules/onnxruntime-web/dist -type f \
      ! -name ort.node.min.mjs ! -name ort-wasm-simd-threaded.mjs ! -name ort-wasm-simd-threaded.wasm -delete

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY web ./web
# Not part of the controller: renders a mounted scene with scenario files
# (tools/render-scene.js), for scene tests in other repositories. It loads the
# network guard first; the controller never does.
COPY tools ./tools
COPY dev/net-guard.js ./dev/net-guard.js

# Scene helpers and scenes, read-only for the controller. lib/version.js is the
# validator of the release coordinate (src/scenes/v1-shared.js).
COPY lib/pixoo-image.js lib/pixoo-font.js lib/version.js ./lib/
COPY lib/collectors ./lib/collectors
COPY scenes ./scenes
COPY assets ./assets
COPY version.json ./
COPY vendor/inspr-versioning ./vendor/inspr-versioning
# YuNet face detection model (MIT, vendor/yunet/LICENSE-yunet.txt) for the photo frames.
COPY vendor/yunet ./vendor/yunet
# Caption glyphs for the e-ink pictures (Cormorant Garamond, SIL OFL 1.1; dev/caption-font.js writes them from the TTF).
COPY vendor/fonts/caption/caption.json vendor/fonts/caption/OFL.txt ./vendor/fonts/caption/

RUN mkdir -p /data

# Runtime defaults; all can be overridden. No credentials belong here:
# MOSQUITTO_PASS and the scene tokens come from the host's secret file.
ENV PIXDCON_CONFIG_PATH=/data/config.json \
    WEB_PORT=8080 \
    LOG_LEVEL=info \
    TZ=Europe/Vienna \
    MOSQUITTO_HOST=localhost \
    MQTT_PORT=1883 \
    MOSQUITTO_USER=smarthome \
    PIXDCON2_INSTANCE=pixdcon2

EXPOSE 8080

# Healthy means: the process answers and reports itself ok or degraded
# (v1 only checked that config.json was readable, matrix A-161).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WEB_PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "src/main.js"]

# Optional edge target. Build once with --target edge for the coordinator's
# isolated preview lane. The config migration must also set statusBaseTopic
# to home/hsb1/pixdcon2-edge. Mount the whole /data directory; mount the shared
# scenes and generated-scenes read-only beneath it. Actual host port is an
# operator choice (WEB_PORT overrides this preview default).
FROM runtime AS edge
ENV PIXDCON2_INSTANCE=pixdcon2-edge \
    PIXDCON2_FORCE_SHADOW=1 \
    WEB_PORT=8082
EXPOSE 8082

# Keep the normal build (without --target) as the production image.
FROM runtime AS production
