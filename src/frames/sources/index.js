/**
 * Album sources besides the iCloud adapters (PIXD-188). Try them in this
 * order: Google and Immich match specific links; Ordner also matches any
 * other https URL, which is treated as WebDAV.
 *
 * Plug-in, once PIXD-188's registry exists:
 *   import sources from "./sources/index.js";
 *   const adapter = sources.find((source) => source.matches(link));
 *   const album = adapter.create(config, { fetch, fs, path, log, clock, env, secretsDir, credentialHosts, localRoots });
 * A credential is `{ name }` only. The secret is `PIXDCON_SRC_<NAME>` or
 * `<secretsDir>/pixdcon-<name>`, and only for an origin listed in
 * `credentialHosts` (scheme, host and port). A local folder must sit inside
 * `localRoots`. `env.get` reads that one derived name.
 */

import folder from "./folder.js";
import googlePhotos from "./google-photos.js";
import immich from "./immich.js";

/** @type {Array<{ id: string, label: string, matches: (link: unknown) => boolean, create: (config: never, deps: import("./deps.js").SourceDeps) => unknown }>} */
const sources = [googlePhotos, immich, folder];

export { folder, googlePhotos, immich, sources };
export default sources;
