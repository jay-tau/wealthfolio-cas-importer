import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installVersions, installedVersion, selectVersions, verifyVersions } from "../scripts/wealthfolio-compat.ts";

const sdk = "@wealthfolio/addon-sdk";
const ui = "@wealthfolio/ui";

test("selects exact versions, checks the installed packages, and restores pnpm's tracked files", () => {
  const views: string[] = [];
  const minimum = selectVersions("minimum", { minWealthfolioVersion: "3.13.0" }, () => assert.fail());
  assert.deepEqual(minimum, { [sdk]: "3.13.0", [ui]: "3.13.0" });
  assert.deepEqual(selectVersions("latest", {}, (name) => {
    views.push(name);
    return name === sdk ? "3.15.0" : "3.16.0";
  }), { [sdk]: "3.15.0", [ui]: "3.16.0" });
  assert.deepEqual(views, [sdk, ui]);
  assert.throws(() => selectVersions("minimum", {}, () => assert.fail()), /exact Wealthfolio package version/);
  assert.throws(() => selectVersions("latest", {}, () => "latest"), /exact Wealthfolio package version/);
  assert.throws(() => selectVersions("other", {}, () => assert.fail()), /minimum or latest/);

  const root = mkdtempSync(join(tmpdir(), "wealthfolio-compat-test-"));
  const files = ["package.json", "pnpm-lock.yaml"];
  try {
    for (const file of files) writeFileSync(join(root, file), file);
    const change = (fail: boolean) => (args: string[], cwd: string) => {
      assert.equal(cwd, root);
      assert.deepEqual(args, ["add", "--workspace-root", "--save-dev", "--save-exact",
        `${sdk}@3.13.0`, `${ui}@3.13.0`]);
      for (const file of files) writeFileSync(join(root, file), "changed");
      if (fail) throw new Error("pnpm failed");
    };
    installVersions(minimum, root, change(false));
    assert.throws(() => installVersions(minimum, root, change(true)), /pnpm failed/);
    for (const file of files) assert.equal(readFileSync(join(root, file), "utf8"), file);

    for (const name of [sdk, ui]) {
      assert.equal(installedVersion(name, root), undefined);
      const dir = join(root, "node_modules", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "3.13.0" }));
      assert.equal(installedVersion(name, root), "3.13.0");
    }
    verifyVersions(minimum, (name) => installedVersion(name, root));
    for (const name of [sdk, ui]) {
      writeFileSync(join(root, "node_modules", name, "package.json"), JSON.stringify({ version: "3.14.1" }));
      assert.throws(() => verifyVersions(minimum, (name) => installedVersion(name, root)), new RegExp(`${name}: expected 3.13.0, installed 3.14.1`));
      writeFileSync(join(root, "node_modules", name, "package.json"), JSON.stringify({ version: "3.13.0" }));
    }
    unlinkSync(join(root, "node_modules", ui, "package.json"));
    assert.throws(() => verifyVersions(minimum, (name) => installedVersion(name, root)), /@wealthfolio\/ui: expected 3.13.0, installed nothing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
