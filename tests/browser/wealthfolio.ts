import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { argon2Sync, randomBytes } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chromium, type Browser } from "playwright-core";
import type { Account, ActivityDetails, ActivitySearchResponse, ActivityType } from "@wealthfolio/addon-sdk";
import type { CasData, TransactionType } from "../../src/cas/types.ts";

const release = resolve(process.argv[2] ?? "");
const homes = process.argv.slice(3);
assert.ok(process.argv[2] && homes.length && homes.every(isAbsolute), "Run pnpm test:wealthfolio to start the sandbox");
for (const home of homes) {
  await assert.rejects(lstat(home), { code: "ENOENT" }, "The host home directory must be hidden from Wealthfolio");
}
await assert.rejects(lstat("/checkout/.git"), { code: "ENOENT" }, "Checkout Git metadata must be hidden from Wealthfolio");
assert.ok(Object.values(networkInterfaces()).flat().every((address) => address!.internal),
  "Run pnpm test:wealthfolio to isolate Wealthfolio from the network");

const baseURL = "http://127.0.0.1:8088";
const accountName = "CAS test funds";
const fixture = "tests/fixtures/made-up-cas";
const pkg: { name: string; version: string } = JSON.parse(await readFile("package.json", "utf8"));
const funds: [symbol: string, name: string, isin: string | null][] = [
  ["CASFX", "Fictiva Flexi Cap Fund", "INFZ90K01FC8"],
  ["CASLQ", "Fictiva Liquid Fund", "INFZ90K01LQ6"],
  ["CASBA", "Fictiva Balanced Advantage Fund", "INFZ90K01BA1"],
  ["CASCB", "Testbridge Corporate Bond Fund", "INFZ91T01CB6"],
  ["CASON", "Testbridge Overnight Fund", null],
];
const statement: CasData = JSON.parse(await readFile(`${fixture}.json`, "utf8"));
// Keep the fixture's expected amounts independent of the importer's mapping.
const expectedTransactions: [date: string, symbol: string, type: keyof typeof activityTypes, amount: number][] = [
  ["2023-05-05", "CASLQ", "PURCHASE", 25001.1470564],
  ["2024-06-20", "CASLQ", "SWITCH_IN", 9162.4928488],
  ["2024-11-18", "CASLQ", "REDEMPTION", 14310.9535],
  ["2023-06-12", "CASBA", "PURCHASE", 50000.003314],
  ["2023-09-25", "CASBA", "DIVIDEND_REINVEST", 1312.461183],
  ["2024-03-26", "CASBA", "DIVIDEND_REINVEST", 1514.3364294],
  ["2024-09-25", "CASBA", "DIVIDEND_REINVEST", 1452.053955],
  ["2023-07-03", "CASCB", "PURCHASE", 99999.9992464],
  ["2023-12-28", "CASCB", "DIVIDEND_PAYOUT", 7276.48],
  ["2024-06-28", "CASCB", "DIVIDEND_PAYOUT", 6848.45],
  ["2024-12-27", "CASCB", "DIVIDEND_PAYOUT", 7019.67],
  ["2023-08-14", "CASON", "PURCHASE", 19999.8407561],
  ["2025-03-10", "CASON", "REDEMPTION", 8168.64625],
];
const activityTypes = {
  PURCHASE: ["BUY", "DEPOSIT"],
  SWITCH_IN: ["BUY", "DEPOSIT"],
  REDEMPTION: ["SELL", "WITHDRAWAL"],
  DIVIDEND_REINVEST: ["DIVIDEND"],
  DIVIDEND_PAYOUT: ["DIVIDEND", "WITHDRAWAL"],
} satisfies Partial<Record<TransactionType, [activity: ActivityType, cash?: ActivityType]>>;
const schemes = statement.folios.flatMap((folio) => folio.schemes);
const expectedActivities = expectedTransactions.flatMap(([date, symbol, type, amount]) => {
  const [activityType, cashType] = activityTypes[type];
  const fund = [date, type, activityType, symbol, "INR", amount];
  if (type !== "DIVIDEND_PAYOUT") {
    const [, , isin] = funds.find(([code]) => code === symbol)!;
    const row = schemes.find((scheme) => scheme.isin === isin)?.transactions.find((row) => row.date === date && row.type === type);
    assert.ok(row?.units != null && row.nav != null, `Expected fixture units and NAV for ${symbol} on ${date}`);
    fund.push(activityType === "SELL" ? Math.abs(Number(row.units)) : Number(row.units), Number(row.nav));
  }
  return cashType ? [fund, [date, type, cashType, "", "INR", amount]] : [fund];
}).sort();

const password = randomBytes(24).toString("hex");
const salt = randomBytes(16);
const hash = argon2Sync("argon2id", {
  message: Buffer.from(password), nonce: salt, memory: 19456, passes: 2, parallelism: 1, tagLength: 32,
});
const base64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");
const profile = await mkdtemp("/var/tmp/wealthfolio-cas-");
const profileEnv = { HOME: profile, XDG_DATA_HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, TMPDIR: profile };
let server: ChildProcessWithoutNullStreams | undefined, stopped: Promise<number | null> | undefined, browser: Browser | undefined;
let serverLog = "";
const browserErrors: string[] = [];

type SearchActivity = Omit<ActivityDetails, "metadata" | "date"> & {
  date: string;
  metadata?: { addons?: { "cas-importer"?: { casparserType?: TransactionType } } };
};
type ActivitySearch = Omit<ActivitySearchResponse, "data"> & { data: SearchActivity[] };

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
  stopped = new Promise((done) => server!.once("close", done));
  server.on("error", (error) => { serverLog += `${error}\n`; });
  for (const output of [server.stdout, server.stderr]) {
    output.setEncoding("utf8").on("data", (chunk) => { serverLog = (serverLog + chunk).slice(-12_000); });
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
  const api = async <T = unknown>(path: string, method: "POST" | "PUT", data: Record<string, unknown>): Promise<T> => {
    const response = await context.request.fetch(`/api/v1/${path}`, { method, data, timeout: 15_000 });
    if (!response.ok()) throw new Error(`${path}: HTTP ${response.status()} ${await response.text()}`);
    return response.json();
  };
  await api("auth/login", "POST", { password });
  await api("settings", "PUT", { onboardingCompleted: true, baseCurrency: "INR", timezone: "UTC" });
  const account = await api<Account>("accounts", "POST", {
    name: accountName, accountType: "INVESTMENT", currency: "INR", trackingMode: "TRANSACTIONS",
    isActive: true, isDefault: false,
  });
  const activities = async () => {
    const { data, meta } = await api<ActivitySearch>("activities/search", "POST", {
      page: 0, pageSize: 100, accountIdFilter: account.id,
    });
    assert.equal(data.length, meta.totalRowCount, "The search returned all the account's activities");
    // The joined asset name can change as Wealthfolio enriches it in the background.
    return data.map(({ assetName, ...activity }) => activity).sort((a, b) => a.id.localeCompare(b.id));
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

  const checks: number[] = [];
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
  const importedActivities = stored.map(({ date, sourceRecordId, metadata, activityType, assetSymbol, currency, amount, quantity, unitPrice }) => {
    assert.match(sourceRecordId!, /^addon:cas-importer:/);
    const type = metadata?.addons?.["cas-importer"]?.casparserType;
    const row = [date.slice(0, 10), type, activityType, assetSymbol, currency, Number(amount)];
    if (activityType === "BUY" || activityType === "SELL" || (activityType === "DIVIDEND" && type === "DIVIDEND_REINVEST")) {
      row.push(Number(quantity), Number(unitPrice));
    }
    return row;
  });
  assert.deepEqual(importedActivities.sort(), expectedActivities, "Wealthfolio stored the expected fund and cash activities");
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
  assert.deepEqual(await activities(), stored, "Rereading left the stored activities as they were");
  console.log("Reread skipped the 13 duplicates and left the 26 waiting");
} catch (error) {
  console.error(serverLog);
  for (const message of browserErrors) console.error(message);
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    const running = () => server?.pid && server.exitCode === null && server.signalCode === null;
    if (running()) {
      server!.kill("SIGTERM");
      await Promise.race([stopped, setTimeout(5_000, undefined, { ref: false })]);
      if (running()) server!.kill("SIGKILL");
    }
    await stopped;
    await rm(profile, { recursive: true, force: true });
  }
}
