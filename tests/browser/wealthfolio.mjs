import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { argon2Sync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright-core";

const release = resolve(process.argv[2] ?? "");
assert.ok(process.argv[2], "Pass the directory of the extracted Wealthfolio server release");
assert.ok(Object.values(networkInterfaces()).flat().every(({ internal }) => internal),
  "Run pnpm test:wealthfolio to isolate Wealthfolio from the network");

const baseURL = "http://127.0.0.1:8088";
const accountName = "CAS test funds";
const fixture = "tests/fixtures/made-up-cas";
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const funds = [
  ["CASFX", "Fictiva Flexi Cap Fund", "INFZ90K01FC8"],
  ["CASLQ", "Fictiva Liquid Fund", "INFZ90K01LQ6"],
  ["CASBA", "Fictiva Balanced Advantage Fund", "INFZ90K01BA1"],
  ["CASCB", "Testbridge Corporate Bond Fund", "INFZ91T01CB6"],
  ["CASON", "Testbridge Overnight Fund", null],
];
const statement = JSON.parse(await readFile(`${fixture}.json`, "utf8"));
const importableTypes = new Set(["PURCHASE", "SWITCH_IN", "REDEMPTION", "DIVIDEND_REINVEST", "DIVIDEND_PAYOUT"]);
const expected = statement.folios.flatMap(({ schemes }) => schemes.flatMap((scheme) =>
  scheme.open === "0" ? scheme.transactions.filter(({ type }) => importableTypes.has(type)) : [],
)).map(({ date, type }) => `${date} ${type}`).sort();
assert.equal(expected.length, 13);

const password = randomBytes(24).toString("hex");
const salt = randomBytes(16);
const hash = argon2Sync("argon2id", {
  message: Buffer.from(password), nonce: salt, memory: 19456, passes: 2, parallelism: 1, tagLength: 32,
});
const base64 = (bytes) => bytes.toString("base64").replace(/=+$/, "");
const profile = await mkdtemp("/var/tmp/wealthfolio-cas-");
const profileEnv = { HOME: profile, XDG_DATA_HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, TMPDIR: profile };
let server, stopped, browser;
let serverLog = "";
const browserErrors = [];

try {
  await writeFile(join(profile, "instruments.json"), JSON.stringify({
    instruments: funds.map(([symbol, name, isin], i) => ({
      symbol, name, isin, aliases: isin ? [isin] : [], provider: "YAHOO", assetType: "MUTUALFUND",
      currency: "INR", exchangeMic: "XBOM", basePrice: 100, seed: i + 1,
    })),
  }));
  // Pass only the fresh profile and credentials. Inherited WF_* settings can point to real data.
  server = spawn(join(release, "wealthfolio-server"), [], { cwd: profile, env: {
    ...profileEnv,
    WF_LISTEN_ADDR: new URL(baseURL).host,
    WF_CORS_ALLOW_ORIGINS: baseURL,
    WF_DB_PATH: join(profile, "app.db"),
    WF_STATIC_DIR: join(release, "dist"),
    WF_SECRET_KEY: randomBytes(32).toString("base64"),
    WF_AUTH_PASSWORD_HASH: `$argon2id$v=19$m=19456,t=2,p=1$${base64(salt)}$${base64(hash)}`,
    WEALTHFOLIO_E2E: "1",
    WEALTHFOLIO_FIXTURE_DIR: profile,
    NO_COLOR: "1",
    RUST_LOG: "info",
  } });
  stopped = new Promise((done) => server.once("close", done));
  server.on("error", (error) => { serverLog += `${error}\n`; });
  for (const output of [server.stdout, server.stderr]) {
    output.on("data", (chunk) => { serverLog = (serverLog + chunk).slice(-12_000); });
  }
  const listening = () => serverLog.includes(`Listening on ${new URL(baseURL).host}`);
  for (let i = 0; i < 100 && server.pid && server.exitCode === null && !listening(); i++) await setTimeout(100);
  assert.ok(listening(), "Wealthfolio did not start");

  process.env.TMPDIR = profile;
  browser = await chromium.launch({ env: { ...process.env, ...profileEnv } });
  const context = await browser.newContext({ baseURL, viewport: { width: 1400, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => browserErrors.push(error.message));
  const api = async (path, method, data) => {
    const response = await context.request.fetch(`/api/v1/${path}`, { method, data, timeout: 15_000 });
    if (!response.ok()) throw new Error(`${path}: HTTP ${response.status()} ${await response.text()}`);
    return response.json();
  };
  await api("auth/login", "POST", { password });
  await api("settings", "PUT", { onboardingCompleted: true, baseCurrency: "INR", timezone: "UTC" });
  const account = await api("accounts", "POST", {
    name: accountName, accountType: "INVESTMENT", currency: "INR", trackingMode: "TRANSACTIONS",
    isActive: true, isDefault: false,
  });
  const activities = async () => {
    const { data, meta } = await api("activities/search", "POST", {
      page: 0, pageSize: 100, accountIdFilter: account.id,
    });
    assert.equal(data.length, meta.totalRowCount, "The search returned all the account's activities");
    return data;
  };
  assert.deepEqual(await activities(), [], "The funds account starts empty");

  await page.goto("/settings/addons");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Install from file", exact: true }).first().click(),
  ]);
  await chooser.setFiles(`dist/${pkg.name}-${pkg.version}.zip`);
  await page.getByRole("dialog").getByRole("button", { name: "Approve & install", exact: true }).click();
  await page.getByRole("link", { name: "CAS Importer (India)", exact: true }).click();
  const frame = page.frameLocator("iframe[sandbox]");
  const readButton = frame.getByRole("button", { name: "Read statement", exact: true });
  const read = async () => {
    await frame.locator("#cas-file").setInputFiles(`${fixture}.pdf`);
    await frame.locator("#cas-password").fill("ABCDE1234F");
    await readButton.click();
    await frame.getByRole("heading", { name: /^Transactions, / }).waitFor({ timeout: 35_000 });
  };
  console.log("Installed the CAS Importer ZIP through Wealthfolio");

  const checks = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/v1/activities/import/check") checks.push(response.status());
  });
  await read();
  await frame.getByRole("combobox", { name: `${statement.investor_info.name}'s funds`, exact: true }).click();
  await frame.getByRole("option", { name: `${accountName} (INR)`, exact: true }).click();
  for (const [, name] of funds) {
    await frame.getByRole("button", { name: new RegExp(`^Use this fund: ${name}, for `) }).click();
  }
  await frame.getByText("39 transactions, Apr 2023 to Mar 2025", { exact: true }).waitFor();
  await frame.getByText("13 to import · 26 waiting for earlier purchases", { exact: true }).waitFor();
  assert.ok(checks.includes(200), "Wealthfolio checked the proposed activities");
  const [imported] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/activities/import"),
    frame.getByRole("button", { name: "Import 13 transactions", exact: true }).click(),
  ]);
  assert.ok(imported.ok(), `Wealthfolio import failed: HTTP ${imported.status()}`);
  await frame.getByText(`13 transactions imported into ${accountName}`, { exact: true }).waitFor();
  const stored = await activities();
  // Cash and dividend reinvestment can give one statement transaction several activities.
  const importedTransactions = new Set(stored.map(({ date, sourceRecordId, metadata }) => {
    assert.match(sourceRecordId, /^addon:cas-importer:/);
    return `${date.slice(0, 10)} ${metadata?.addons?.["cas-importer"]?.casparserType}`;
  }));
  assert.deepEqual([...importedTransactions].sort(), expected, "Wealthfolio stored all 13 statement transactions");
  console.log("Verified the 13 imported transactions in Wealthfolio");

  // Stay in the add-on so its next read waits for the pending writes of the choices above.
  await frame.getByRole("button", { name: "Use another file", exact: true }).click();
  const leave = frame.getByRole("button", { name: "Leave and choose another file", exact: true });
  await leave.or(readButton).waitFor();
  if (await leave.isVisible()) await leave.click();
  await read();
  const summary = frame.getByRole("region", { name: "Transactions in this statement" });
  await summary.getByText("13 imported before, skipped · 26 waiting for earlier purchases", { exact: true }).waitFor().catch(async (error) => {
    const text = await summary.innerText({ timeout: 1_000 }).catch(() => "No transaction summary shown");
    throw new Error(`Unexpected reread summary: ${text}`, { cause: error });
  });
  await frame.getByRole("heading", { name: "Ready to import (0)", exact: true }).waitFor();
  await frame.getByRole("button", { name: "Finish", exact: true }).click();
  await frame.getByText("Finished: nothing from made-up-cas.pdf was imported.", { exact: true }).waitFor();
  assert.deepEqual((await activities()).map(({ id }) => id).sort(), stored.map(({ id }) => id).sort());
  console.log("Reread skipped the 13 duplicates and left the 26 waiting");
} catch (error) {
  console.error(serverLog);
  for (const message of browserErrors) console.error(message);
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    server?.kill();
    await stopped;
    await rm(profile, { recursive: true, force: true });
  }
}
