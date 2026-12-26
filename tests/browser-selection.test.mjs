import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { browserRuns } from "./browser/selection.mjs";

test("browser arguments select only their own checks; no arguments keep the local extras", () => {
  const groups = ["detailed", "holdings"];
  assert.deepEqual(browserRuns([]), [
    { name: "chromium", groups, checks: ["sequences", "fuzz"] },
    { name: "firefox", groups, checks: [] },
  ]);
  for (const name of ["chromium", "firefox", "webkit"]) {
    assert.deepEqual(browserRuns([name]), [{ name, groups, checks: [] }]);
    for (const group of groups) {
      assert.deepEqual(browserRuns([`${name}:${group}`]), [{ name, groups: [group], checks: [] }]);
    }
  }
  assert.deepEqual(browserRuns(["sequences", "fuzz"]), [
    { name: "sequences", groups: [], checks: ["sequences"] },
    { name: "fuzz", groups: [], checks: ["fuzz"] },
  ]);
  assert.deepEqual(browserRuns(["fuzz", "sequences"]), [
    { name: "fuzz", groups: [], checks: ["fuzz"] },
    { name: "sequences", groups: [], checks: ["sequences"] },
  ]);
  assert.deepEqual(browserRuns(["chromium:holdings", "sequences"]), [
    { name: "chromium", groups: ["holdings"], checks: [] },
    { name: "sequences", groups: [], checks: ["sequences"] },
  ]);
  for (const arg of ["detailed", "firefox:", "chromium:summary", "webkit:detailed:extra", "fuzz:holdings"]) {
    assert.throws(() => browserRuns([arg]), /Unknown browser check/);
  }
});

test("CI runs the groups separately and keeps the two required check names", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /browser: \[webkit, sequences-fuzz\]/);
  assert.match(workflow, /matrix\.browser == 'sequences-fuzz' && 'sequences fuzz'/);
  for (const name of ["chromium", "firefox"]) {
    assert.ok(workflow.includes(`name: browser (${name})`));
    assert.ok(workflow.includes(`needs: [${name}-detailed, ${name}-holdings]`));
    assert.ok(workflow.includes(`BROWSER_CHECKS: ${name}:detailed`));
    assert.ok(workflow.includes(`BROWSER_CHECKS: ${name}:holdings`));
  }
});

test("random jobs use longer cases and a shared seed without changing fixed PR checks", async () => {
  const random = await readFile(new URL("../.github/workflows/random.yml", import.meta.url), "utf8");
  const ci = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(random, /schedule:\s+- cron:/);
  assert.match(random, /workflow_dispatch:\s+inputs:\s+seed:/);
  assert.doesNotMatch(random, /pull_request:/);
  assert.match(random, /contents: read/);
  assert.match(random, /HEGEL_SEED: \$\{\{ inputs\.seed \|\| github\.run_id \}\}/);
  assert.match(random, /FUZZ_SEED: \$\{\{ inputs\.seed \|\| github\.run_id \}\}/);
  assert.match(random, /check: \[sequences, fuzz\]/);
  assert.match(random, /FUZZ_CASES: 500/);
  assert.match(random, /SEQUENCE_EXAMPLES: 200\s+SEQUENCE_STEPS: 10/);
  assert.match(random, /PROPERTY_CASES: 500/);
  assert.match(random, /runs-on: ubuntu-24\.04/);
  assert.match(ci, /pull_request:/);
  assert.doesNotMatch(ci, /FUZZ_CASES|SEQUENCE_EXAMPLES|PROPERTY_CASES|HEGEL_SEED/);
});

test("mutation is scheduled and uploads its report even when a threshold fails", async () => {
  const mutation = await readFile(new URL("../.github/workflows/mutation.yml", import.meta.url), "utf8");
  const config = await readFile(new URL("../stryker.config.mjs", import.meta.url), "utf8");
  assert.match(mutation, /schedule:\s+- cron:/);
  assert.match(mutation, /workflow_dispatch:\s+inputs:\s+threshold:/);
  assert.match(mutation, /contents: read/);
  assert.match(mutation, /runs-on: ubuntu-24\.04/);
  assert.match(mutation, /MUTATION_BREAK: \$\{\{ inputs\.threshold \}\}/);
  assert.match(mutation, /uses: actions\/upload-artifact@[^\n]+\s+if: \$\{\{ !cancelled\(\) \}\}/);
  assert.match(mutation, /path: reports\/mutation\/mutation\.html/);
  assert.match(config, /thresholds:\s*\{\s*break:\s*Number\(process\.env\.MUTATION_BREAK \|\| \d+\)/);
});

test("generated browser checks log their seeds before opening a browser", async (t) => {
  const env = { HEGEL_SEED: "42", SEQUENCE_EXAMPLES: "2", SEQUENCE_STEPS: "3", FUZZ_SEED: "43", FUZZ_CASES: "4",
    FUZZ_TRIALS: undefined, FUZZ_REPLAY: undefined };
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(line));
  const { checkImportSequences } = await import("./browser/import-sequences.mjs");
  const { checkParserFuzz } = await import("./browser/parser-fuzz.mjs");
  const stop = new Error("stop before opening a browser");
  const open = () => { throw stop; };
  await assert.rejects(checkImportSequences({ open }), (error) => error === stop);
  await assert.rejects(checkParserFuzz({ open }), (error) => error === stop);
  assert.deepEqual(logs, ["  import sequences: 2 examples, up to 3 steps, seed 42", "  parser fuzz: seed 43, case budget 4"]);
});
