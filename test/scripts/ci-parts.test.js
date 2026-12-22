// PIXD-210: CI spreads the tests over jobs that run at the same time. No script may be left out of all of them.
// The required check runs this file by itself too, so leaving out test:scripts is noticed as well.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (/** @type {string} */ path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
const { scripts } = JSON.parse(await read("package.json"));
// What is commented out does not run.
const workflow = (await read(".github/workflows/pixdcon2.yml")).replace(/(^|\s)#.*$/gm, "");
const called = (/** @type {string} */ text) => [...text.matchAll(/npm run ([\w:-]+)/g)].map((match) => match[1]);
/** The scripts a script ends in: itself, or those it calls. @param {string} name @returns {string[]} */
const leaves = (name) => {
  assert.ok(scripts[name], `package.json has no script ${name}`);
  const inner = called(scripts[name]);
  return inner.length ? inner.flatMap(leaves) : [name];
};

test("CI runs every script of npm test exactly once", () => {
  const ci = called(workflow).filter((name) => name.startsWith("test")).flatMap(leaves).sort();
  const local = called(scripts.test).flatMap(leaves);
  // npm test names these files itself; CI has the first three as files (below) and the scenes as a script.
  for (const kind of ["golden", "contract", "smoke", "scenes"]) assert.ok(scripts.test.includes(`"test/${kind}/*.test.js"`), kind);
  assert.deepEqual(ci, [...local, "test:scenes"].sort());
  assert.ok(workflow.includes("for file in test/golden/*.test.js test/contract/*.test.js test/smoke/*.test.js; do"));
});

test("CI runs the W2 client contract whole, and all ten digits of the seeds", () => {
  assert.equal(workflow.split("run: node test/helpers/run.js test/contract/client.test.js\n").length, 2);
  const digits = leaves("test:frames:properties").flatMap((name) => /for d in ([\d ]+);/.exec(scripts[name])?.[1].split(" ") ?? []);
  assert.deepEqual(digits, [..."0123456789"]);
});

test("the required check always runs and fails unless every part passed", () => {
  const checks = workflow.slice(workflow.indexOf("\n  checks:\n"), workflow.indexOf("\n  build:\n"));
  assert.match(checks, /\n {4}name: pixdcon2 Node 24 checks\n {4}needs: test\n {4}if: always\(\)\n/);
  assert.match(checks, /RESULT: \$\{\{ needs\.test\.result \}\}[\s\S]*?\[\[ "\$RESULT" == success \]\]/);
  assert.match(checks, /\n {8}run: node --test test\/scripts\/ci-parts\.test\.js\n/);
  assert.match(workflow, /\n {2}build:\n[\s\S]*?\n {4}needs: checks\n/);
});
