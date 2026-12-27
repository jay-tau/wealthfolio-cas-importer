import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { accessibilityFailures, classicColors, contrastAvailable } from "./browser/accessibility.mjs";
import { browserRuns } from "./browser/selection.mjs";

test("browser arguments select only their own checks; no arguments keep the local extras", () => {
  const groups = ["detailed", "holdings"];
  assert.deepEqual(browserRuns([]), [
    { name: "chromium", groups, checks: ["sequences", "fuzz"] },
    { name: "firefox", groups, checks: [] },
  ]);
  for (const name of ["chromium", "firefox", "webkit"]) {
    assert.deepEqual(browserRuns([name]), [{ name, groups, checks: name === "webkit" ? ["a11y"] : [] }]);
    for (const group of groups) {
      assert.deepEqual(browserRuns([`${name}:${group}`]), [{ name, groups: [group], checks: [] }]);
    }
  }
  assert.deepEqual(browserRuns(["webkit:a11y"]), [{ name: "webkit", groups: [], checks: ["a11y"] }]);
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
  for (const arg of ["detailed", "firefox:", "chromium:summary", "webkit:detailed:extra", "fuzz:holdings", "chromium:a11y", "webkit:a11y:extra"]) {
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

test("only exact Wealthfolio elements are exempt; own and new serious findings fail", () => {
  const node = (target, html = `<button>${target}</button>`) => ({ target: [target], html, failureSummary: "failure" });
  const violation = (id, impact, nodes) => ({ id, impact, nodes });
  const allowed = [{ rule: "button-name", target: 'button[data-slot="button"]', reason: "Wealthfolio renders this button" }];
  const known = node('button[data-slot="button"]');
  const own = node("button#own");
  const result = accessibilityFailures([
    violation("button-name", "critical", [known, own]),
    violation("label", "serious", [known]),
    violation("region", "moderate", [own]),
  ], allowed);
  assert.deepEqual(result.host, [{ rule: "button-name", impact: "critical", target: known.target[0], html: known.html, reason: allowed[0].reason }]);
  assert.deepEqual(result.failures.map(({ rule, target }) => [rule, target]), [["button-name", "button#own"], ["label", 'button[data-slot="button"]']]);
  assert.equal(accessibilityFailures([violation("button-name", "critical", [known])]).failures.length, 1);
});

test("contrast needs all of Wealthfolio's real colours in both themes", () => {
  assert.equal(contrastAvailable(classicColors.light, classicColors.dark), true);
  assert.equal(contrastAvailable({ ...classicColors.light, muted: "black" }, classicColors.dark), false);
  assert.equal(contrastAvailable(classicColors.light, { ...classicColors.dark, warning: "white" }), false);
  assert.equal(contrastAvailable(classicColors.light, undefined), false);
  assert.equal(contrastAvailable({ ...classicColors.light, inputRenderedBackground: "rgba(255, 252, 240, 0.584)" }, classicColors.dark), false);
  for (const role of ["warningSubtle", "warningSubtleForeground", "warningAlertBackground", "inputBackground", "inputRenderedBackground", "buttonOutlineBackground"]) {
    assert.equal(contrastAvailable({ ...classicColors.light, [role]: undefined }, classicColors.dark), false, `light ${role}`);
    assert.equal(contrastAvailable(classicColors.light, { ...classicColors.dark, [role]: undefined }), false, `dark ${role}`);
  }
});
