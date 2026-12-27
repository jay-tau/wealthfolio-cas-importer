import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { probeExit } from "./browser/bombadil-run.mjs";
import { buildSandbox } from "./browser/page.mjs";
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

test("exploration uses the same sandbox and CSP, without the parser preflight", async () => {
  const { pages } = await buildSandbox(false);
  assert.match(pages.explore, /iframe sandbox="allow-scripts"/);
  assert.match(pages.explore, /Content-Security-Policy/);
  assert.match(pages.explore, /if \(explore\) return frame.contentWindow.postMessage\(\{ files, explore \}/);
  assert.equal(pages.explore.replace("const explore = true", "const explore = false"), pages[""]);
  assert.doesNotMatch(pages["no-csp"], /Content-Security-Policy/);
});

test("Bombadil only passes when all probe properties are definite", () => {
  assert.equal(probeExit(0, "Exited after time limit hit\n"), 1);
  assert.equal(probeExit(0, "Exited as all properties are definite\r\n"), 0);
  assert.equal(probeExit(2, "Exited due to violation\n"), 2);
});
