// PIXD-210: CI spreads the tests over jobs that run at the same time. No script may be left out of all of them.
// The required check runs this file by itself too, so leaving out test:scripts is noticed as well.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (/** @type {string} */ path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
const { scripts } = JSON.parse(await read("package.json"));
const workflow = await read(".github/workflows/pixdcon2.yml");
/** The commands of the workflow: a line counts only when it is the command and nothing else (no comment, quote or condition). */
const commands = workflow.split("\n").map((line) => line.trim().replace(/^run: /, ""));
const called = (/** @type {string} */ text) => [...text.matchAll(/npm run ([\w:-]+)/g)].map((match) => match[1]);
/** The scripts a script ends in: itself, or those it calls. @param {string} name @returns {string[]} */
const leaves = (name) => {
  assert.ok(scripts[name], `package.json has no script ${name}`);
  const inner = called(scripts[name]);
  return inner.length ? inner.flatMap(leaves) : [name];
};

test("CI runs every script of npm test exactly once", () => {
  const ci = commands.flatMap((line) => /^npm run (test[\w:-]*)$/.exec(line)?.[1] ?? []).flatMap(leaves).sort();
  const local = called(scripts.test).flatMap(leaves);
  // npm test names these files itself; CI has the first three as files (below) and the scenes as a script.
  for (const kind of ["golden", "contract", "smoke", "scenes"]) assert.ok(scripts.test.includes(`"test/${kind}/*.test.js"`), kind);
  assert.deepEqual(ci, [...local, "test:scenes"].sort());
  for (const line of ["for file in test/golden/*.test.js test/contract/*.test.js test/smoke/*.test.js; do", 'node test/helpers/run.js "${files[@]}"', "npm run typecheck", "npm run lint", "npm run sites"])
    assert.equal(commands.filter((command) => command === line).length, 1, line);
});

test("CI runs the W2 client contract whole, and all ten digits of the seeds", () => {
  assert.equal(commands.filter((command) => command === "node test/helpers/run.js test/contract/client.test.js").length, 1);
  const digits = leaves("test:frames:properties").flatMap((name) => /for d in ([\d ]+);/.exec(scripts[name])?.[1].split(" ") ?? []);
  assert.deepEqual(digits, [..."0123456789"]);
});

/** A job's lines as they stand, without those that are only a comment, and without empty ones. @param {string} name */
const job = (name) => {
  const lines = workflow.split("\n");
  const from = lines.indexOf(`  ${name}:`);
  assert.ok(from >= 0, `no job ${name}`);
  const next = lines.findIndex((line, i) => i > from && /^ {2}\S/.test(line) && !line.startsWith("  #"));
  return lines.slice(from + 1, next < 0 ? undefined : next).filter((line) => line.trim() && !line.trim().startsWith("#"));
};

// Compared line by line, not searched: what is commented out, quoted or moved is a difference.
test("the required check always runs and fails unless every part passed", () => {
  const checks = job("checks");
  assert.deepEqual(checks.slice(0, 15), [
    "    name: pixdcon2 Node 24 checks",
    "    needs: test",
    "    if: always()",
    "    runs-on: ubuntu-latest",
    "    permissions:",
    "      contents: read",
    "    outputs:",
    "      version: ${{ steps.version.outputs.version }}",
    "    steps:",
    "      - name: Every part passed",
    "        env:",
    "          RESULT: ${{ needs.test.result }}",
    "        run: |",
    '          echo "tests: $RESULT"',
    '          [[ "$RESULT" == success ]]',
  ]);
  assert.equal(checks[15], "      - name: Checkout", "nothing follows in that step");
  const own = checks.indexOf("      - name: No test is left out of the parts");
  assert.deepEqual(checks.slice(own, own + 3), ["      - name: No test is left out of the parts", "        run: node --test test/scripts/ci-parts.test.js", "      - name: Validate release coordinate and tag"]);
  assert.ok(!workflow.includes("continue-on-error"), "a failed step fails its job");
  assert.ok(job("build").includes("    needs: checks"));
  assert.ok(job("merge").includes("    needs: [checks, build]"));
});
