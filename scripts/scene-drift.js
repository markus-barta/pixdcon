#!/usr/bin/env node
/**
 * scene-drift: do the scene files a host runs match a release? (PIXD-199)
 *
 * The controller runs the scenes from the host's scene folder, not the ones in
 * its image, so a new image leaves old scenes running and nothing says so.
 * This compares every file under scenes/ of a release with the host's copy.
 * It only reads, here and on the host.
 *
 * USAGE:
 *   node scripts/scene-drift.js <release> --ssh <user@host> [--dir <folder>]
 *   node scripts/scene-drift.js <release> --dir <folder>          # a local folder
 *
 *   <release>  a commit, or the image tag as it is pinned (sha-0d47fcb)
 *   --dir      the scene folder; over ssh relative to the home folder
 *              (default there: docker/mounts/pixdcon/scenes)
 *
 * EXIT CODE: 0 = every release file is the same on the host, 1 = at least one
 * differs or is missing, 2 = it could not be checked. A file that only the host
 * has is listed and changes nothing.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const DEFAULT_DIR = "docker/mounts/pixdcon/scenes";
/** Not files of a pixdcon release: another project's scene, and what the scenes write themselves. */
const FOREIGN = [/^funkeykid\//, /(^|\/)\.state\//];
/**
 * Links are not followed: the container sees only the scene folder, so a link
 * that works on the host can be broken for the controller. It counts as missing.
 * The marker proves the listing is complete: ssh or find can fail halfway.
 */
const END = "scene-drift: end of list";
const LIST = `set -euo pipefail
cd -- "$1"
find . \\( -name .state -o -path ./funkeykid \\) -prune -o -type f -exec sha256sum {} +
echo "${END}"
`;

/** ssh writes nothing either: the host has to be known already. */
const KEEP_KNOWN_HOSTS = ["StrictHostKeyChecking=yes", "CheckHostIP=no", "UpdateHostKeys=no"].flatMap((o) => ["-o", o]);

/** @param {string} message @returns {never} */
function cannot(message) {
  throw new Error(message);
}

/** @param {string[]} argv */
function parseArgs(argv) {
  let release = "";
  let ssh = "";
  let dir = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ssh" || a === "--dir") {
      const value = argv[++i] ?? "";
      if (!value || value.startsWith("-")) cannot(`${a} needs a value`);
      if (a === "--ssh") ssh = value;
      else dir = value;
    } else if (a.startsWith("-") || release) cannot(`Unknown argument: ${a}`);
    else release = a;
  }
  if (!release) cannot("Name the release, e.g. sha-0d47fcb");
  if (!ssh && !dir) cannot("Name the host with --ssh, or a local folder with --dir");
  // The remote login shell reads this once more before bash does.
  if (ssh && dir && !/^[\w./-]+$/.test(dir)) cannot("--dir over ssh: only letters, digits and . _ / -");
  return { release: release.replace(/^sha-/, ""), ssh, dir: dir || DEFAULT_DIR };
}

/** Never fetches: a partial clone would otherwise load, and store, what it lacks (git 2.45 or newer). @param {string[]} args */
const git = (args) =>
  execFileSync("git", ["--no-lazy-fetch", ...args], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
/** Does this clone hold every version of every file? */
function fullHistory() {
  if (git(["rev-parse", "--is-shallow-repository"]).toString().trim() === "true") return false;
  try {
    git(["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"]);
    return false;
  } catch {
    return true; // no such setting
  }
}
/** @param {Buffer} data */
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/** @param {string} path */
const foreign = (path) => FOREIGN.some((pattern) => pattern.test(path));

/** The release's scene files and their sha256. @param {string} commit */
function releaseFiles(commit) {
  const files = new Map();
  for (const path of git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit, "scenes/"]).toString().split("\0")) {
    const name = path.slice("scenes/".length);
    if (path && !foreign(name)) files.set(name, sha256(git(["show", `${commit}:${path}`])));
  }
  if (!files.size) cannot(`${commit} has no scene files`);
  return files;
}

/** The host's scene files and their sha256. @param {string} ssh @param {string} dir */
function hostFiles(ssh, dir) {
  const [command, args] = ssh
    ? ["ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...KEEP_KNOWN_HOSTS, ssh, `bash -s -- ${dir}`]]
    : ["bash", ["-s", "--", dir]];
  const lines = execFileSync(command, args, { input: LIST, timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] })
    .toString()
    .trimEnd()
    .split("\n");
  if (lines.pop() !== END) cannot("The host's file list is incomplete");
  const files = new Map();
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *]\.\/(.+)$/.exec(line);
    if (!match) cannot(`Unexpected line in the host's file list: ${line}`);
    if (!foreign(match[2])) files.set(match[2], match[1]);
  }
  return files;
}

/** Where a host file that is not the release's comes from. @param {string} name @param {string} hash @param {string} commit */
function origin(name, hash, commit) {
  if (!fullHistory()) return "origin unknown: this clone has no full history";
  const path = `:/scenes/${name}`;
  /** @param {string[]} range */
  const find = (range) =>
    git(["log", "--full-history", "--format=%H", ...range, "--", path])
      .toString()
      .split("\n")
      .filter(Boolean)
      .find((rev) => {
        try {
          return sha256(git(["show", `${rev}:scenes/${name}`])) === hash;
        } catch {
          return false; // the commit that deleted it
        }
      });
  /** @param {string} rev */
  const label = (rev) => git(["log", "-1", "--abbrev=7", "--date=short", "--format=%h %ad %s", rev]).toString().trim();
  // The change itself says more than the merge that brought it in.
  const older = find(["--no-merges", commit]) ?? find([commit]);
  if (older) return `older version, the copy step was missed: ${label(older)}`;
  const other = find(["--no-merges", "--all"]) ?? find(["--all"]);
  if (other) return `from a commit outside this release: ${label(other)}`;
  return "not in git: edited on the host? Stop and ask before overwriting it";
}

function main() {
  const { release, ssh, dir } = parseArgs(process.argv.slice(2));
  const commit = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${release}^{commit}`]).toString().trim();
  const wanted = releaseFiles(commit);
  const found = hostFiles(ssh, dir);
  let same = 0;
  let drift = 0;
  for (const [name, hash] of wanted) {
    const host = found.get(name);
    if (host === hash) {
      same += 1;
      continue;
    }
    drift += 1;
    console.log(host ? `DIFFERENT  ${name}  (${origin(name, host, commit)})` : `MISSING    ${name}  (no such file on the host)`);
  }
  for (const name of found.keys()) if (!wanted.has(name)) console.log(`HOST ONLY  ${name}  (not in the release, left alone)`);
  console.log(`${same} of ${wanted.size} scene files match ${commit.slice(0, 7)}${drift ? `, ${drift} do not` : ""}`);
  return drift ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  const failure = /** @type {{stderr?: Buffer, message?: string}} */ (error);
  console.error(`Could not check: ${failure.stderr?.toString().trim() || failure.message}`);
  process.exitCode = 2;
}
