import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const SCRIPT = resolve("scripts/scene-drift.js");

/** @param {string} root @param {Record<string, string>} files */
function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

/** A repository with two releases of its scenes, and a host folder with the first. @param {import("node:test").TestContext} t */
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "scene-drift-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const host = join(root, "host");
  mkdirSync(repo);
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo }).toString().trim();
  git("init", "-q", "-b", "main");
  git("config", "core.abbrev", "12");
  write(repo, { "scenes/ulanzi/clock.js": "clock 1", "scenes/pixoo/home.js": "home", "scenes/pixoo/home-assets/a b.png": "png" });
  git("add", ".");
  git("commit", "-qm", "first scenes");
  const first = git("rev-parse", "--short=7", "HEAD");
  cpSync(join(repo, "scenes"), host, { recursive: true });
  write(repo, { "scenes/ulanzi/clock.js": "clock 2" });
  git("commit", "-qam", "clock fixed");
  const second = git("rev-parse", "--short=7", "HEAD");
  /** @param {string[]} args @param {Record<string, string>} [env] */
  const run = (args, env = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } });
    return { status, stdout, stderr };
  };
  return { root, repo, host, git, first, second, run };
}

test("scene-drift: a host with the release's files is clean, by commit and by image tag", (t) => {
  const { host, first, run } = setup(t);
  for (const release of [first, `sha-${first}`]) {
    const { status, stdout } = run([release, "--dir", host]);
    assert.equal(status, 0);
    assert.equal(stdout, `3 of 3 scene files match ${first}\n`);
  }
});

test("scene-drift: a missed copy step names the old version the host still has", (t) => {
  const { host, first, second, run } = setup(t);
  const { status, stdout } = run([second, "--dir", host]);
  assert.equal(status, 1);
  assert.match(stdout, new RegExp(`^DIFFERENT {2}ulanzi/clock\\.js {2}\\(older version, the copy step was missed: ${first} .* first scenes\\)$`, "m"));
  assert.match(stdout, /2 of 3 scene files match .*, 1 do not/);
});

test("scene-drift: a live edit, a newer version and a missing file are told apart", (t) => {
  const { host, first, second, run } = setup(t);
  write(host, { "ulanzi/clock.js": "clock 2", "pixoo/home.js": "edited by hand" });
  rmSync(join(host, "pixoo/home-assets/a b.png"));
  const { status, stdout } = run([first, "--dir", host]);
  assert.equal(status, 1);
  assert.match(stdout, new RegExp(`ulanzi/clock\\.js {2}\\(from a commit outside this release: ${second} `));
  assert.match(stdout, /pixoo\/home\.js {2}\(not in git: edited on the host\?/);
  assert.match(stdout, /^MISSING {4}pixoo\/home-assets\/a b\.png/m);
});

test("scene-drift: a file only the host has is listed and is no drift; state and funkeykid are left out", (t) => {
  const { host, first, run } = setup(t);
  write(host, { "ulanzi/trial.js": "x", "pixoo/.state/boiler.json": "{}", "funkeykid/funkeykid.js": "x" });
  const { status, stdout } = run([first, "--dir", host]);
  assert.equal(status, 0);
  assert.match(stdout, /^HOST ONLY {2}ulanzi\/trial\.js/m);
  assert.doesNotMatch(stdout, /state|funkeykid/);
});

test("scene-drift: what cannot be checked is never clean", (t) => {
  const { root, host, first, run } = setup(t);
  assert.equal(run([first, "--dir", join(root, "none")]).status, 2);
  assert.equal(run(["0000000", "--dir", host]).status, 2);
  assert.equal(run([first]).status, 2);
  assert.equal(run([first, "--ssh", "h", "--dir", "a;b"]).status, 2);
});

test("scene-drift: over ssh it reads the default folder, and a list cut short is no result", (t) => {
  const { root, host, first, run } = setup(t);
  const bin = join(root, "bin");
  // As sshd does: the command runs in the home folder, its input is the script.
  write(bin, { ssh: `#!/bin/bash\ncd "$FAKE_HOME" || exit 1\nif [ -n "$CUT" ]; then bash -c "\${!#}" | head -n 1; else bash -c "\${!#}"; fi\n` });
  chmodSync(join(bin, "ssh"), 0o755);
  const home = join(root, "home");
  cpSync(host, join(home, "docker/mounts/pixdcon/scenes"), { recursive: true });
  const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_HOME: home };
  assert.equal(run([first, "--ssh", "user@host"], env).status, 0);
  const cut = run([first, "--ssh", "user@host"], { ...env, CUT: "1" });
  assert.equal(cut.status, 2);
  assert.match(cut.stderr, /incomplete/);
});

test("scene-drift: a link is not the file, even when the host can follow it", (t) => {
  const { root, host, first, run } = setup(t);
  renameSync(join(host, "ulanzi/clock.js"), join(root, "clock.js"));
  symlinkSync(join(root, "clock.js"), join(host, "ulanzi/clock.js"));
  const { status, stdout } = run([first, "--dir", host]);
  assert.equal(status, 1);
  assert.match(stdout, /^MISSING {4}ulanzi\/clock\.js/m);
});

test("scene-drift: a clone without the full history does not call a file edited", (t) => {
  const { host, git, second, run } = setup(t);
  write(host, { "ulanzi/clock.js": "edited by hand" });
  assert.match(run([second, "--dir", host]).stdout, /not in git/);
  git("config", "remote.origin.promisor", "true");
  const { status, stdout } = run([second, "--dir", host]);
  assert.equal(status, 1);
  assert.match(stdout, /origin unknown/);
  assert.doesNotMatch(stdout, /not in git/);
});
