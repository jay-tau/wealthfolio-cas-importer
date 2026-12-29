// Detailed and holdings imports of the same fund, in orders that Hegel's stateful testing picks (#388).
// A holdings save that uses the statement's price must keep the listing that detailed imports use
// (#183), and what a holdings save leaves when its import history fails must be saved by its retry.
//
// tests/browser/sandbox.ts runs this in Chromium, after its other checks there, or on its own with
// `node tests/browser/sandbox.ts sequences`. Each example starts the harness's stubbed page afresh: a
// new fake host, whose Workers answer with the parsed statements below in place of Pyodide, so no
// Python starts. The made-up statements have one fund with the same ISIN: a detailed statement that
// buys it once, and a summary statement that prices it on a later date. Each rule reads one of them,
// waits for what it does and writes, and goes back to the file form; the host is checked after it.
//
// It runs 15 examples of up to 6 completed steps each, then two fixed sequences that cover what those may
// miss. For a longer run, set SEQUENCE_EXAMPLES and SEQUENCE_STEPS, such as SEQUENCE_EXAMPLES=200
// SEQUENCE_STEPS=10. A failing generated example prints its steps. Hegel prints a replay string for
// confirmed failures. Replay with SEQUENCE_REPLAY set to that string and the original SEQUENCE_STEPS.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Frame, Locator, Page } from "playwright-core";
import type { CasData } from "../../src/cas/types.ts";
import { type ChosenFund, investorKey, readImported } from "../../src/lib/choices.ts";

const fixture = async (name: string): Promise<CasData> => JSON.parse(await readFile(`tests/fixtures/${name}.json`, "utf8"));
const detailed = await fixture("made-up-sequence-detailed");
const summary = await fixture("made-up-sequence-summary");
/** The parsed statements, by the text of the "PDF" that stands for each, for the harness's stubbed page. */
export const sequenceStatements = { detailed, summary };

const [detailedScheme] = detailed.folios[0].schemes;
const [summaryScheme] = summary.folios[0].schemes;
assert.ok(detailedScheme.isin, "the detailed fixture prints the fund's ISIN");
const isin = detailedScheme.isin;
assert.equal(summaryScheme.isin, isin, "both statements print the fund's ISIN");
const summaryPrice = Number(summaryScheme.valuation.nav);
const summaryUnitCost = Number(summaryScheme.valuation.cost) / Number(summaryScheme.close);
assert.ok(summaryUnitCost > 0 && summaryUnitCost !== summaryPrice, "the summary's cost per unit differs from its price");
const investor = summary.investor_info.name;
// What the fake host finds the fund's listing by, and only by: its code. Its name isn't the statement's.
const code = "0P0001SMB1";
const listingName = "Samplefolk Large Cap Dir Gr";
const listingAsset = `asset-${code}`;
const statementAsset = "statement-fund-388";
const transactionsAccount = { id: "account-1", name: "Mutual funds" };
const holdingsAccount = { id: "holdings-2", name: "Fund folios" };
// The summary's end date, the snapshot's date.
const snapshotDate = "2025-06-30";
assert.equal(summaryScheme.valuation.date, snapshotDate);
// The folio's history and the investor's index entry, from what the summary prints rather than from
// the add-on's reading of it: its folio number without spaces and fund house, and the investor's email.
const [summaryFolio] = summary.folios;
const folio = { id: `folio|${summaryFolio.folio.replace(/\s/g, "")}|amc:${summaryFolio.amc}` };
const holdingsInvestor = summary.investor_info.email;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
// As src/lib/choices.ts keys them: the folio's import history in the account, and the account's index of them.
const historyKey = (source: { id: string }, accountId: string) => `holdings-imported:${sha256(`cas-importer holdings imported ${source.id}|${accountId}`)}`;
const indexKey = (accountId: string) => `holdings-sources:${sha256(`cas-importer holdings sources ${accountId}`)}`;

// The rows the detailed statement's import stores: the purchase of the listing, its stamp duty in its
// tax, and the cash it took, paid in from outside Wealthfolio as no bank account is chosen.
const [purchase] = detailedScheme.transactions;
const expectedActivities = [
  {
    accountId: transactionsAccount.id, activityType: "BUY", date: `${purchase.date}T00:00:00+00:00`, assetId: listingAsset,
    symbol: code, exchangeMic: "XBOM", quantity: purchase.units, unitPrice: purchase.nav, amount: "10000", fee: null, tax: "0.5", currency: "INR",
    charges: [{ category: "tax", label: "Stamp duty", amount: "0.5" }],
  },
  { accountId: transactionsAccount.id, activityType: "DEPOSIT", date: `${purchase.date}T00:00:00+00:00`, assetId: "", amount: "10000", fee: null, currency: "INR" },
];
const projected = (a: Partial<Record<"accountId" | "activityType" | "date" | "assetId" | "symbol" | "exchangeMic" | "quantity" | "unitPrice" | "amount" | "fee" | "tax" | "currency" | "charges", unknown>>) => Object.fromEntries(
  (["accountId", "activityType", "date", "assetId", "symbol", "exchangeMic", "quantity", "unitPrice", "amount", "fee", "tax", "currency", "charges"] as const)
    .filter((key) => a[key] !== undefined && a[key] !== "").map((key) => [key, a[key]]),
);
const sameUnits = (a: string | number, b: string) => Number(a) === Number(b);


// Playwright gives reads such as `evaluate` and `count` no time limit, so a stalled renderer would hang
// the run without a report (#246). These fail after the same 30 s as the tab's waits.
const bounded = <T>(promise: Promise<T>) => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer within 30 s")), 30_000); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/**
 * Checks sequences of detailed and holdings imports. `open` opens a tab that serves the stubbed page at
 * `url`. Returns whether every example passed.
 */
export async function checkImportSequences({ open, url }: { open: () => Promise<Page>; url: string }) {
  const examples = Number(process.env.SEQUENCE_EXAMPLES ?? 15);
  const stepCount = Number(process.env.SEQUENCE_STEPS ?? 6);
  const { seed, derandomize } = hegel.resolveSettings();
  console.log(`  import sequences: ${examples} examples, up to ${stepCount} steps, seed ${seed ?? (derandomize ? "derived from the test's identity" : "random")}`);
  const tab = await open();
  tab.setDefaultTimeout(30_000);
  let frame: Frame | undefined;
  const attempted: string[] = [];
  const runtimeRequests: string[] = [];
  const workers: string[] = [];
  tab.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/assets/runtime/")) runtimeRequests.push(request.url());
  });
  tab.on("worker", (worker) => workers.push(worker.url()));
  type Evaluation<Arg, R> = Parameters<typeof tab.evaluate<R, Arg>>[0];
  const hosted: <R, Arg = undefined>(
    fn: Evaluation<Arg, R>,
    ...args: undefined extends Arg ? [arg?: Arg] : [arg: Arg]
  ) => Promise<Awaited<R>> = <R, Arg>(fn: Evaluation<Arg, R>, arg?: Arg) => bounded(frame!.evaluate(fn, arg!));
  // The add-on's writes to the portfolio since `from`, the length of `host.writes` before them.
  const written = () => hosted(() => window.host.writes.length);
  const writesSince = (from: number) => hosted((from) => window.host.writes.slice(from), from);

  // A fresh fake host on a fresh page, the import page's file form showing.
  const start = async () => {
    frame = undefined;
    attempted.length = 0;
    runtimeRequests.length = 0;
    workers.length = 0;
    await tab.goto(url);
    await tab.waitForFunction(() => window.result?.stubbed === true);
    frame = tab.frames()[1];
    await bounded(tab.evaluate(() => {
      Object.assign(document.querySelector("iframe")!.style, { width: "1000px", height: "900px" });
    }));
    await hosted(([code, name, isin, statementAsset]) => {
      const host = window.host;
      host.noDefaultSearchResults = true;
      host.holdingsFromActivities = true;
      host.answers[code] = [{ ...host.make.listing(code), providerId: "YAHOO", longName: name, shortName: name }];
      host.assetIds[isin] = statementAsset;
    }, [code, listingName, isin, statementAsset]);
    await frame!.getByRole("button", { name: "Read statement", exact: true }).waitFor();
  };
  // Waits until every host call the add-on made has been answered, and React has rendered after.
  const settled = async () => {
    await frame!.waitForFunction(() => window.host.diagnostics.inflight.size === 0);
    await hosted(() => new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await frame!.waitForFunction(() => window.host.diagnostics.inflight.size === 0);
  };
  const anotherFile = () => frame!.getByRole("button", { name: "Use another file", exact: true });
  // Leaves a review or its result for the file form.
  const leave = async () => {
    await anotherFile().click();
    const confirmation = frame!.getByRole("button", { name: /^(Discard|Leave) and choose another file$/ });
    if (await bounded(confirmation.count())) {
      assert.equal(await confirmation.innerText(), "Discard and choose another file", "the import is finished");
      await confirmation.click();
    }
    await anotherFile().waitFor({ state: "detached" });
    await settled();
  };
  const read = async (which: keyof typeof sequenceStatements) => {
    await frame!.locator("#cas-file").setInputFiles({ name: `made-up-sequence-${which}.pdf`, mimeType: "application/pdf", buffer: Buffer.from(which) });
    await frame!.getByRole("button", { name: "Read statement", exact: true }).click();
    await frame!.getByRole("heading", { name: which === "detailed" ? /^Transactions, / : /^Holdings on / }).waitFor();
    await frame!.getByText(/^(Searching…|Looking up \d+ (funds?|holdings?)…)$/).first().waitFor({ state: "detached" });
    await settled();
  };
  const pick = async (select: Locator, option: string) => {
    await select.click();
    await frame!.getByRole("option", { name: option, exact: true }).click();
    await settled();
  };
  const statementPrice = (scope: Locator) => scope.getByRole("button", { name: /^(None of these: use|Use) the price on the statement for / });

  type Model = { detailed: boolean; holdings: boolean };
  // Rules. Each takes the model of what was saved, and does one import from the file form.
  const steps = {
    /** Reads the detailed statement, confirms the listing by its code, and imports into the account with no bank account. */
    async importDetailed(model: Model) {
      await read("detailed");
      const card = frame!.getByRole("region", { name: "Which fund is this?", exact: true });
      await card.getByRole("textbox", { name: /^Search by fund code for / }).fill(code);
      await card.getByRole("button", { name: /^Search for / }).click();
      await card.getByRole("button", { name: `Use this fund: ${listingName}, for ${detailedScheme.scheme}`, exact: true }).click();
      await card.waitFor({ state: "detached" });
      await pick(frame!.getByRole("combobox", { name: `${investor}'s funds`, exact: true }), `${transactionsAccount.name} (INR)`);
      await pick(frame!.getByRole("combobox", { name: `Bank account for purchases and payouts (optional): ${investor}'s funds`, exact: true }), "None: don't add bank transfers");
      const row = frame!.getByRole("row").filter({ has: frame!.getByRole("button", { name: `Change: ${listingName}`, exact: true }) });
      await row.getByText(/^Prices from Yahoo Finance · chosen by you · Change$/).waitFor();
      // A row gives the statement's name too only when its listing's name, as the review shows it, differs.
      await row.getByText(`On your statement: ${detailedScheme.scheme}`, { exact: true }).waitFor();
      await frame!.getByRole("button", { name: "Import 1 transaction", exact: true }).click();
      await frame!.locator("[id$='-result-title']").getByText("1 transaction imported", { exact: true }).waitFor();
      await frame!.getByText("Checked in Wealthfolio: units match the statement for the fund.").waitFor();
      await settled();
      await leave();
      model.detailed = true;
    },

    /**
     * Reads the summary statement and saves the fund at the statement's price in the holdings account.
     * With `historyFault`, storage refuses the first write of its import history after the snapshot is
     * saved: the result says so, and Try again saves it.
     */
    async saveHoldings(model: Model, historyFault?: boolean) {
      await read("summary");
      await pick(frame!.getByRole("combobox", { name: `${investor}'s holdings`, exact: true }), `${holdingsAccount.name} (INR)`);
      const question = frame!.getByRole("region", { name: "Which fund is this?", exact: true });
      if (model.detailed) {
        // The listing confirmed for detailed imports, which the transactions account already holds:
        // saved here too, and then changed to the statement's price, a distinct asset.
        assert.equal(await bounded(question.count()), 0, "the detailed import's listing is chosen before");
        await frame!.getByRole("button", { name: "Show it", exact: true }).click();
        await frame!.getByRole("button", { name: `Save in both accounts: ${listingName}`, exact: true }).click();
        await settled();
        await frame!.getByRole("button", { name: `Change: ${listingName}`, exact: true }).click();
        await statementPrice(frame!.getByRole("row")).click();
      } else {
        await statementPrice(question).click();
        await question.waitFor({ state: "detached" });
      }
      await settled();
      const row = frame!.getByRole("row").filter({ has: frame!.getByRole("button", { name: /^Change: Samplefolk Bluechip Fund$/ }) });
      await row.getByText(/^Prices from the statement · chosen by you · Change$/).waitFor();
      if (historyFault) await hosted(() => { window.host.failSetPrefix = "holdings-imported:"; });
      await frame!.getByRole("button", { name: "Save holdings", exact: true }).click();
      await frame!.getByText(`Saved 1 holding in ${holdingsAccount.name} on 30 Jun.`, { exact: true }).waitFor();
      await settled();
      if (historyFault) {
        const retry = frame!.getByRole("button", { name: "Try again: save the import history", exact: true });
        await retry.waitFor();
        const host = await hostState();
        assert.equal(host.failedSets.length, 1, "one history write was refused");
        assert.match(host.failedSets[0].key, /^holdings-imported:/);
        assert.equal(host.failedSets[0].saves, 1, "the history write is refused after the snapshot is saved");
        checkSnapshot(host);
        await checkHistory(host, false);
        await hosted(() => { window.host.failSetPrefix = ""; });
        const before = await written();
        await retry.click();
        await frame!.getByText("The import history was saved.", { exact: true }).first().waitFor();
        await settled();
        // `host.writes` leaves out the add-on's storage, where the import history goes.
        assert.deepEqual(await writesSince(before), [], "Try again saves only the import history: no snapshot, quote or profile");
        await checkHistory(await hostState(), true);
      }
      await leave();
      model.holdings = true;
    },

    /** Reads the detailed statement again: nothing new for the listing, and Finish imports nothing. */
    async rereadDetailed() {
      const before = { writes: await written(), activities: (await hostState()).activities };
      await read("detailed");
      assert.equal((await frame!.getByRole("combobox", { name: `${investor}'s funds`, exact: true }).innerText()).trim(), `${transactionsAccount.name} (INR)`);
      await frame!.getByRole("heading", { name: "Ready to import (0)", exact: true }).waitFor();
      const lines = await bounded(frame!.getByText(/^Nothing new for /).allTextContents());
      const nothingNew = lines.map((text) => text.replace(/\s+/g, " ").replace(/\s*Change$/, ""));
      assert.deepEqual(nothingNew, [`Nothing new for ${listingName}.`]);
      await frame!.getByRole("button", { name: "Finish", exact: true }).click();
      await frame!.getByText("Finished: nothing from made-up-sequence-detailed.pdf was imported.", { exact: true }).waitFor();
      await settled();
      assert.deepEqual(await writesSince(before.writes), [], "the reread and Finish write nothing to the portfolio, no import included");
      assert.deepEqual((await hostState()).activities, before.activities, "the reread leaves the activities as they were");
    },

    /** Reads the summary statement again: the statement's price is chosen before, and leaving saves nothing. */
    async rereadSummary() {
      const before = await written();
      await read("summary");
      const row = frame!.getByRole("row").filter({ has: frame!.getByRole("button", { name: /^Change: Samplefolk Bluechip Fund$/ }) });
      await row.getByText(/^Prices from the statement · chosen before · Change$/).waitFor();
      await leave();
      assert.deepEqual(await writesSince(before), [], "the reread and leaving write nothing to the portfolio, no snapshot included");
    },
  };

  const hostState = () => hosted(() => {
    const host = window.host;
    return {
      activities: host.activities,
      snapshots: host.snapshots,
      assets: host.assets,
      quotes: host.quotes,
      pricingModes: host.pricingModes,
      storage: Object.fromEntries(host.storage),
      failedSets: host.failedSets,
      writeFailures: host.writeFailures,
    };
  });

  // The snapshot in the holdings account on the summary's date: the summary's units of the
  // statement-priced asset, with the summary's cost and price and the ISIN in its profile.
  type HostState = Awaited<ReturnType<typeof hostState>>;
  const checkSnapshot = (host: HostState) => {
    assert.deepEqual(Object.keys(host.snapshots), [holdingsAccount.id], "only the holdings account has a snapshot");
    assert.deepEqual(Object.keys(host.snapshots[holdingsAccount.id]), [snapshotDate], "on the summary's date");
    const asset = host.assets[statementAsset];
    assert.equal(asset?.symbol, isin, "the host made the statement-priced asset under the ISIN");
    assert.equal(asset.exchangeMic, null);
    const { holdings, cash } = host.snapshots[holdingsAccount.id][snapshotDate];
    // The account had no snapshot, so no cash to keep.
    assert.deepEqual(cash, {}, "the snapshot adds no cash");
    assert.equal(holdings.length, 1);
    const [holding] = holdings;
    assert.equal(holding.symbol, isin);
    assert.equal(holding.currency, "INR", "the snapshot's holding is in rupees");
    assert.equal(holding.exchangeMic ?? null, null);
    assert.equal(holding.assetId ?? statementAsset, statementAsset);
    assert.ok(sameUnits(holding.quantity, summaryScheme.close), `units ${holding.quantity}`);
    assert.equal(Number(holding.averageCost), summaryUnitCost, "its cost per unit is the summary's");
    assert.equal(host.pricingModes[isin], "MANUAL");
    const quotes = (host.quotes[statementAsset] ?? []).filter((q) => q.timestamp.startsWith(snapshotDate));
    assert.deepEqual(quotes.map((q) => [q.dataSource, q.currency, q.close]), [["MANUAL", "INR", summaryPrice]], "its price on the date is the summary's");
    assert.equal(asset.metadata?.casStatement?.isin, isin);
  };

  // The folio's import history in the holdings account on the snapshot's date, read as the add-on
  // reads it, and the account's index of it under the investor: both there once `saved`, else neither.
  const checkHistory = async (host: HostState, saved: boolean) => {
    // This read uses only storage.get and the folio's ID.
    const storage = { get: async (key: string) => host.storage[key] ?? null } as Parameters<typeof readImported>[0];
    const { remembered, ids } = await readImported(storage, folio as Parameters<typeof readImported>[1], holdingsAccount.id, snapshotDate);
    const key = historyKey(folio, holdingsAccount.id);
    const index = host.storage[indexKey(holdingsAccount.id)];
    if (!saved) {
      assert.equal(remembered.size, 0, "no import history after the partial save");
      assert.deepEqual(Object.keys(host.storage).filter((key) => key.startsWith("holdings-imported:")), []);
      assert.equal(index, undefined, "no source index after the partial save");
      return;
    }
    const dateEntries = JSON.parse(host.storage[key] ?? "{}").dates ?? {};
    assert.deepEqual(Object.keys(dateEntries), [snapshotDate], "the folio's history is stored on the snapshot's date");
    assert.equal(remembered.size, 1, "the history has the holding");
    const [[ref, securities]] = remembered;
    assert.ok(securities.includes(isin), `the history has the printed ISIN: ${securities}`);
    assert.equal(ids.get(ref), statementAsset, "the history has the saved asset's ID");
    assert.deepEqual(JSON.parse(index ?? "{}"), { [investorKey(holdingsInvestor)]: [key] }, "the account's index lists the folio's history");
  };

  // What the host must have after each step, from what the model says was saved.
  const checkHost = async (model: Model) => {
    const host = await hostState();
    assert.deepEqual(runtimeRequests, [], "no packaged parser files were requested");
    assert.deepEqual(workers, [], "no browser Worker started");
    assert.deepEqual(host.writeFailures, [], "every activity write keeps the fake host's write rules (#389)");
    const activities = host.activities.map(projected);
    if (!model.detailed) {
      assert.deepEqual(activities, [], "no activities before the detailed import");
    } else {
      assert.deepEqual(activities, expectedActivities.map(projected));
      const units = host.activities.filter((a) => a.assetId).reduce((sum, a) => sum + (a.activityType === "SELL" ? -1 : 1) * Number(a.quantity), 0);
      assert.ok(sameUnits(units, detailedScheme.close), `the fund's units add up to the statement's: ${units}`);
    }
    if (!model.holdings) {
      assert.deepEqual(host.snapshots, {}, "no snapshot before the holdings save");
    } else {
      checkSnapshot(host);
      await checkHistory(host, true);
    }
    // The fund's choice: the listing for detailed imports, beside the statement-priced asset for holdings imports.
    const choice: (ChosenFund & { transactions?: ChosenFund }) | undefined = host.storage[`isin:${isin}`] && JSON.parse(host.storage[`isin:${isin}`]);
    const listing = { symbol: code, exchangeMic: "XBOM", name: listingName };
    const fields = (fund: Pick<ChosenFund, "symbol" | "exchangeMic" | "name" | "statementPrices"> | undefined) => fund && { symbol: fund.symbol, exchangeMic: fund.exchangeMic, name: fund.name, statementPrices: fund.statementPrices };
    if (model.holdings) {
      assert.deepEqual(fields(choice), { symbol: isin, exchangeMic: undefined, name: summaryScheme.scheme, statementPrices: true });
      assert.deepEqual(fields(choice!.transactions), model.detailed ? fields(listing) : undefined, "the detailed import's listing is kept beside it");
    } else {
      assert.deepEqual(fields(choice), model.detailed ? fields(listing) : undefined);
    }
  };

  type Step = [rule: keyof typeof steps, historyFault?: boolean];
  const runStep = (rule: Step[0], model: Model, ...args: [historyFault?: boolean]) => {
    attempted.push(`${rule}(${args.join(", ")})`);
    return steps[rule](model, ...args);
  };
  const machine: hegel.stateful.StateMachine<Model> = {
    rules: {
      importDetailed: async (tc, model) => {
        tc.assume(!model.detailed);
        await runStep("importDetailed", model);
      },
      saveHoldings: async (tc, model) => {
        tc.assume(!model.holdings);
        await runStep("saveHoldings", model, tc.draw(gs.booleans(), "historyFault"));
      },
      rereadDetailed: async (tc, model) => {
        tc.assume(model.detailed);
        await runStep("rereadDetailed", model);
      },
      rereadSummary: async (tc, model) => {
        tc.assume(model.holdings);
        await runStep("rereadSummary", model);
      },
    },
    invariants: {
      hostMatchesModel: { alwaysCheck: true, check: (_tc, model) => checkHost(model) },
    },
  };

  // The calls and page text the host saw last, for a failing example's report.
  const diagnostics = async () => {
    try {
      return JSON.stringify(await hosted(() => ({
        calls: window.host.diagnostics.calls.slice(-30),
        inflight: [...window.host.diagnostics.inflight],
        text: document.body.innerText.replace(/\s+/g, " ").slice(0, 1500),
      })), null, 1);
    } catch (error) {
      return `unavailable: ${(error as { message: string }).message.split("\n")[0]}`;
    }
  };

  let passed = true;
  const body = async (tc: hegel.TestCase) => {
    try {
      await start();
      await hegel.stateful.runAsync(tc, machine, { detailed: false, holdings: false }, { stepCount });
    } catch (error) {
      // Hegel can report an unconfirmed failure without printing that case's notes.
      if (error instanceof Error) error.stack += `\n  Attempted actions: ${attempted.join(" → ") || "start"}`;
      tc.note(`Host and page when it failed: ${await diagnostics()}`);
      throw error;
    }
  };
  const settings = { testCases: examples, suppressHealthCheck: [hegel.HealthCheck.TooSlow] };
  const replay = process.env.SEQUENCE_REPLAY;
  try {
    if (replay) await new hegel.Hegel(body).settings(settings).reproduceFailure(replay).run();
    else await hegel.testAsync(body, settings);
  } catch (error) {
    passed = false;
    console.log(`  FAILED: import sequences ${(error as { stack?: string }).stack}`);
  }
  if (replay) {
    await tab.close();
    return passed;
  }

  // Short fixed sequences of the same steps, for what the examples may miss: both orders of the two
  // saves, each followed by both rereads, a holdings save without the fault, and one with it.
  const fixed: Record<string, Step[]> = {
    "detailed, then holdings": [["importDetailed"], ["saveHoldings", false], ["rereadSummary"], ["rereadDetailed"]],
    "holdings with a history failure, then detailed": [["saveHoldings", true], ["importDetailed"], ["rereadSummary"], ["rereadDetailed"]],
  };
  for (const [name, sequence] of Object.entries(fixed)) {
    const model = { detailed: false, holdings: false };
    try {
      await start();
      await checkHost(model);
      for (const [rule, ...args] of sequence) {
        await runStep(rule, model, ...args);
        await checkHost(model);
      }
    } catch (error) {
      passed = false;
      console.log(`  FAILED: import sequence "${name}" at ${attempted.join(" → ") || "start"}: ${(error as { stack?: string }).stack}`);
      console.log("  Host and page:", await diagnostics());
    }
  }
  await tab.close();
  return passed;
}
