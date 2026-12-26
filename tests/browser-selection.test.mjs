import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { browserRuns } from "./browser/selection.mjs";

test("browser arguments select only their own checks; no arguments keep the local extras", () => {
  assert.deepEqual(browserRuns([]), [
    { name: "chromium", checks: ["sequences", "fuzz"] },
    { name: "firefox", checks: [] },
  ]);
  for (const name of ["chromium", "firefox", "webkit"]) {
    assert.deepEqual(browserRuns([name]), [{ name, checks: [] }]);
  }
  assert.deepEqual(browserRuns(["sequences", "fuzz"]), [
    { name: "sequences", checks: ["sequences"] },
    { name: "fuzz", checks: ["fuzz"] },
  ]);
  assert.deepEqual(browserRuns(["fuzz", "sequences"]), [
    { name: "fuzz", checks: ["fuzz"] },
    { name: "sequences", checks: ["sequences"] },
  ]);
  assert.deepEqual(browserRuns(["chromium", "sequences"]), [
    { name: "chromium", checks: [] },
    { name: "sequences", checks: ["sequences"] },
  ]);
});

test("the browser matrix preserves job names and gives the extras their own command", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /browser: \[chromium, firefox, webkit, sequences-fuzz\]/);
  assert.match(workflow, /pnpm test:browser \$\{\{ matrix\.browser == 'sequences-fuzz' && 'sequences fuzz' \|\| matrix\.browser \}\}/);
});
