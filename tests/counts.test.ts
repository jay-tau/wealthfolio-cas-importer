// Counts of one read in the singular, and other counts in the plural, in the detailed import's
// result and Review screen and the holdings Review screen, and the names the Review screens show. Renders the components with Vite's SSR loader and made-up data.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { type ComponentProps, type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { Account, ActivityImport, ActivityType, AddonContext, StorageAPI, SymbolSearchResult } from "@wealthfolio/addon-sdk";
import { mapStatement, withoutClosed, withReadableNames } from "../src/cas/mapping.ts";
import { dec } from "../src/cas/decimal.ts";
import type { CasData, CasFolio, CasTransaction, DepositoryData, Statement, TransactionType } from "../src/cas/types.ts";
import type { AccountPlan, Choices, Holdings, PlannedPosition, Source, StatementHolding } from "../src/cas/holdings.ts";
import type { MappedTransaction, RowOutcome } from "../src/cas/mapping.ts";
import type { FundUnits, LinkStage, PlannedTransaction, Status } from "../src/cas/plan.ts";
import type { BankPair, Breakdown, FundGroup } from "../src/cas/review.ts";
import type { ImportOutcome } from "../src/components/preview.tsx";
import type { EntryFacts } from "../src/cas/bank-entries.ts";
import { bothOrAll, every, plural } from "../src/lib/plural.ts";
import { bankKey, type ChosenFund, folioKey, readFund, saveFund, sourceKey } from "../src/lib/choices.ts";
import type { FundItem } from "../src/components/fund-choices.tsx";
import type { Ignored } from "../src/components/account-choices.tsx";
import type { AccountOutcome } from "../src/components/holdings-preview.tsx";
import type { BankCheckModel } from "../src/components/review/bank-check.tsx";
import type { EarlierFund, EarlierHeld } from "../src/components/review/detailed-parts.tsx";
import type { FundRow } from "../src/components/review/funds-ready.tsx";
import type { ReadyRow } from "../src/components/review/ready.tsx";
import type { FundsBox } from "../src/components/review/save-to-detailed.tsx";
import type { AutoSearch, ItemSearch, Search } from "../src/components/review/search.ts";
import type { PlanAndOption } from "../src/lib/fund-name.ts";

type Components =
  typeof import("../src/components/preview.tsx") & typeof import("../src/components/fund-choices.tsx") &
  typeof import("../src/components/holdings-preview.tsx") & typeof import("../src/components/review/plan-parts.tsx") &
  typeof import("../src/components/review/asks.tsx") & typeof import("../src/components/review/question.tsx") &
  typeof import("../src/components/review/header.tsx") & typeof import("../src/components/review/ready.tsx") &
  typeof import("../src/components/review/parts.tsx") & typeof import("../src/components/review/not-included.tsx") &
  typeof import("../src/cas/holdings.ts") & typeof import("../src/pages/import-page.tsx") &
  typeof import("../src/pages/holdings-import.tsx") & typeof import("../src/pages/detailed-import.tsx") &
  typeof import("../src/components/review/detailed-parts.tsx") & typeof import("../src/components/review/bank-check.tsx") &
  typeof import("../src/components/review/save-to-detailed.tsx") & typeof import("../src/components/review/save-to.tsx") &
  typeof import("../src/components/review/funds-ready.tsx") & typeof import("../src/components/account-choices.tsx");
type RenderName = "ActivityTable" | "BankCheck" | "DetailedImport" | "FundsReadyTable" | "HoldingsImport" | "ImportResult" |
  "NotIncluded" | "NotIncludedDetailed" | "QuestionCard" | "ReadyTable" | "ResultLabel" | "ReviewHeader" | "SaveTo" |
  "SaveToDetailed" | "SnapshotTable" | "TransactionsSummary";
type Props<N extends RenderName> = Partial<Record<keyof ComponentProps<Components[N]>, unknown>>;
type QuestionAction = ComponentProps<Components["QuestionCard"]>["action"];
// Render fixtures omit unused SDK and component fields; casts mark those fake boundaries.
type SearchResult = SymbolSearchResult & { quoteMode?: string };
let server: ViteDevServer;
let components: Components;
before(async () => {
  server = await createServer({
    configFile: false,
    logLevel: "error",
    appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  components = {
    ...(await server.ssrLoadModule("/src/components/preview.tsx")),
    ...(await server.ssrLoadModule("/src/components/fund-choices.tsx")),
    ...(await server.ssrLoadModule("/src/components/holdings-preview.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/plan-parts.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/asks.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/question.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/header.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/ready.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/parts.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/not-included.tsx")),
    ...(await server.ssrLoadModule("/src/cas/holdings.ts")),
    ...(await server.ssrLoadModule("/src/pages/import-page.tsx")),
    ...(await server.ssrLoadModule("/src/pages/holdings-import.tsx")),
    ...(await server.ssrLoadModule("/src/pages/detailed-import.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/detailed-parts.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/bank-check.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/save-to-detailed.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/save-to.tsx")),
    ...(await server.ssrLoadModule("/src/components/review/funds-ready.tsx")),
    ...(await server.ssrLoadModule("/src/components/account-choices.tsx")),
  } as Components; // Vite returns untyped modules; these are the exact modules loaded above.
});
after(() => server?.close());

/** The rendered text, with one space for each tag and run of spaces. */
const text = <N extends RenderName>(name: N, props: Props<N>) =>
  renderToStaticMarkup(createElement(components[name] as ComponentType<Props<N>>, props))
    .replaceAll("<!-- -->", "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replaceAll("&#x27;", "'");

test("plural keeps a count of one singular", () => {
  assert.equal(plural(0, "folio"), "0 folios");
  assert.equal(plural(1, "folio"), "1 folio");
  assert.equal(plural(2, "folio"), "2 folios");
  assert.equal(plural(1, "activity", "activities"), "1 activity");
  assert.equal(plural(2, "activity", "activities"), "2 activities");
});

test("every one of two is both, of three or more all of them, and of one the one", () => {
  assert.equal(bothOrAll(2), "both");
  assert.equal(bothOrAll(3), "all 3");
  assert.equal(bothOrAll(12), "all 12");
  assert.equal(bothOrAll(2, true), "Both");
  assert.equal(bothOrAll(3, true), "All 3");
  assert.equal(every(1, "fund"), "the fund");
  assert.equal(every(2, "fund"), "both funds");
  assert.equal(every(3, "fund"), "all 3 funds");
  assert.equal(every(1, "bank entry", "bank entries"), "the bank entry");
  assert.equal(every(2, "bank entry", "bank entries"), "both bank entries");
  assert.equal(every(3, "bank entry", "bank entries"), "all 3 bank entries");
});

test("the transactions in a statement count each part only when it isn't zero, one in the singular", () => {
  const none = { total: 0, toImport: 0, before: 0, duplicates: 0, answers: 0, earlier: 0, skipped: 0, notImported: 0, unbalanced: 0, leftOut: [] };
  // Only the row type is read by the breakdown; the rest of the outcome is deliberately absent.
  const reversal = (type: TransactionType) => ({ kind: "reversal", reason: "reversed", row: { row: { type } } } as Breakdown["leftOut"][number]);
  const parts = (b: Partial<Breakdown>) => components.breakdownParts({ ...none, ...b });
  assert.deepEqual(parts({ total: 142, toImport: 128, answers: 8, earlier: 4, leftOut: [reversal("PURCHASE"), reversal("REVERSAL")] }), [
    "128 to import", "8 waiting for your answers", "4 waiting for earlier purchases", "2 left out: a purchase and a reversal that may undo it",
  ]);
  assert.deepEqual(parts({ before: 21, duplicates: 1, skipped: 6, notImported: 3, unbalanced: 2 }), [
    "21 imported before, skipped",
    "1 possible duplicate, waiting for your answer",
    "6 in skipped funds",
    "3 in folios not imported",
    "2 waiting for your answer about funds whose rows don't add up",
  ]);
  assert.deepEqual(parts({ duplicates: 2, leftOut: [reversal("REDEMPTION"), reversal("PURCHASE"), { kind: "row", reason: "x", row: { row: { type: "MISC" as const satisfies TransactionType } } as unknown as RowOutcome }] }), [
    "2 possible duplicates, waiting for your answer",
    "3 left out: a sale and a later row that may reverse it, and 1 more listed under “Not included”",
  ]);
  // A sale casparser says a row reverses, and one a purchase with its units and amount may.
  const pairs = (...types: [TransactionType, TransactionType][]) => types.flatMap(([reversed, by]) => [reversal(reversed), reversal(by)]);
  assert.deepEqual(parts({ leftOut: pairs(["REDEMPTION", "REVERSAL"]) }), ["2 left out: a sale and a reversal that may undo it"]);
  assert.deepEqual(parts({ leftOut: pairs(["SWITCH_OUT_MERGER", "REVERSAL"]) }), ["2 left out: a merger row and a reversal that may undo it"]);
  assert.deepEqual(parts({ leftOut: pairs(["SWITCH_OUT_MERGER", "REVERSAL"], ["SWITCH_IN_MERGER", "REVERSAL"]) }), ["4 left out: 2 merger rows and reversals that may undo them"]);
  assert.deepEqual(parts({ leftOut: pairs(["SWITCH_IN", "REVERSAL"]) }), ["2 left out: a switch and a reversal that may undo it"]);
  assert.deepEqual(parts({ leftOut: pairs(["SWITCH_OUT", "REVERSAL"], ["SWITCH_IN", "REVERSAL"]) }), ["4 left out: 2 switches and reversals that may undo them"]);
  assert.deepEqual(parts({ leftOut: pairs(["BONUS", "REVERSAL"]) }), ["2 left out: a bonus allotment and a reversal that may undo it"]);
  // #426: a credit of segregated units, and a transmission either way, with the reversal matched with it.
  assert.deepEqual(parts({ leftOut: pairs(["SEGREGATION", "REVERSAL"]) }), ["2 left out: a credit of segregated units and a reversal that may undo it"]);
  assert.deepEqual(parts({ leftOut: pairs(["TRANSMISSION_IN", "REVERSAL"]) }), ["2 left out: a transmission and a reversal that may undo it"]);
  assert.deepEqual(
    parts({ leftOut: [...pairs(["TRANSMISSION_IN", "REVERSAL"], ["TRANSMISSION_OUT", "REVERSAL"], ["SEGREGATION", "REVERSAL"], ["SEGREGATION", "REVERSAL"]), { kind: "row", reason: "x", row: { row: { type: "TRANSMISSION_OUT" as const satisfies TransactionType } } as unknown as RowOutcome }] }),
    ["9 left out: 2 credits of segregated units and reversals that may undo them and 2 transmissions and reversals that may undo them, and 1 more listed under “Not included”"],
  );
  assert.deepEqual(
    parts({ leftOut: pairs(["BONUS", "REVERSAL"], ["PURCHASE", "REVERSAL"], ["BONUS", "REVERSAL"]) }),
    ["6 left out: a purchase and a reversal that may undo it and 2 bonus allotments and reversals that may undo them"],
  );
  assert.deepEqual(
    parts({ leftOut: pairs(["PURCHASE_SIP", "REVERSAL"], ["REDEMPTION", "REVERSAL"], ["REDEMPTION", "PURCHASE"], ["REDEMPTION", "REVERSAL"]) }),
    ["8 left out: a purchase and a reversal that may undo it, 2 sales and reversals that may undo them and a sale and a later row that may reverse it"],
  );
  // What the answers did: one part each.
  assert.deepEqual(parts({ toImport: 12, importedDuplicates: 1, skippedDuplicates: 2, otherDuplicates: 1, skippedUnbalanced: 4 }), [
    "12 to import",
    "1 possible duplicate, imported by your answer",
    "2 possible duplicates, skipped by your answer",
    "1 possible duplicate, skipped",
    "4 skipped by your answer about funds whose rows don't add up",
  ]);
  assert.deepEqual(parts({ leftOut: [{ kind: "row", reason: "x", row: { row: { type: "MISC" as const satisfies TransactionType } } as unknown as RowOutcome }] }), ["1 left out, listed under “Not included”"]);
  const summary = (b: Partial<Breakdown>) => text("TransactionsSummary", { breakdown: { ...none, ...b }, range: "Apr 2019 to Jun 2026", partId: "t" });
  assert.match(summary({ total: 1, toImport: 1 }), / 1 transaction , Apr 2019 to Jun 2026 1 to import $/);
  // What "Not included" lists matters only to a statement with no transactions.
  for (const notIncluded of [false, true]) {
    assert.equal(components.nothingWords({ ...none, total: 21, before: 21 }, notIncluded), "Nothing new: every transaction on this statement is already in Wealthfolio.");
    assert.equal(components.nothingWords({ ...none, total: 5, before: 3, earlier: 2 }, notIncluded), "Nothing is ready to import. See the transactions left out or waiting above.");
  }
  assert.equal(components.nothingWords({ ...none, total: 0 }, false), "Nothing new: this statement has no transactions.");
  assert.equal(components.nothingWords({ ...none, total: 0 }, true), "This statement has no transactions. See what's not included above.");
});

/** Made-up bank matches for checking the words and names rendered by a bank question. */
// The fake pair omits unused fields; the question also reads the entry's day.
const bankPair = (type: TransactionType, key: string): BankPair => {
  const purchase = type === "PURCHASE";
  return {
    key, day: "2026-01-05", exact: true, strong: true, reason: "Same day · names the fund house",
    t: { transaction: { rows: [{ type }], bank: { date: "2026-01-05", amount: "5000", activityType: purchase ? "TRANSFER_OUT" : "TRANSFER_IN" } } },
    entry: { id: key, date: "2026-01-05T00:00:00Z", amount: "5000", activityType: purchase ? "WITHDRAWAL" : "DEPOSIT", comment: "FICTIVA MF" },
  } as unknown as BankPair;
};
const bankProps = (pairs: BankPair[], label = "A. Investor's funds · Savings account") => ({
  check: { id: label, bankName: label.split(" · ")[1], label, box: label.split(" · ")[0], pairs } as BankCheckModel,
  ticked: new Set(pairs.map((p) => p.key)), facts: new Map<string, EntryFacts>(),
  fundName: () => "Fictiva Fund", place: () => "", headingId: "bank-heading", changeId: "bank-change", pairId: (pair: BankPair) => pair.key,
  onTick() {}, onLink() {}, onNone() {}, onChange() {},
});

test("bank questions describe payout-only and mixed transfers, then the answer's receipt", () => {
  const sale = bankPair("REDEMPTION", "sale");
  const dividend = bankPair("DIVIDEND_PAYOUT", "dividend");
  const payout = bankProps([sale, dividend]);
  const shown = text("BankCheck", payout);
  assert.ok(shown.includes("2 entries already in Savings account look like these payouts"));
  assert.ok(shown.includes("Sale · 5 Jan 2026 · ₹5,000, to Savings account"));
  assert.ok(shown.includes("Cash dividend · 5 Jan 2026 · ₹5,000, to Savings account"));
  assert.ok(shown.includes("Unlinked sales and cash dividends get new transfers to Savings account. If an entry above is that payout, the new transfer would count it twice."));
  assert.equal(components.checkReceipt(payout.check, 0), "Not linked: both payouts get new transfers to Savings account");
  assert.equal(components.checkReceipt(payout.check, 1), "1 of 2 payouts linked to entries already in Savings account; the rest get new transfers");
  assert.equal(components.checkReceipt(payout.check, 2), "Both payouts linked to entries already in Savings account");
  // The answered line and its Change answer say it the same way.
  const linkedBoth = renderToStaticMarkup(createElement(components.BankCheck, { ...payout, answered: 2 }));
  assert.ok(linkedBoth.includes(">Both payouts linked to entries already in Savings account<"), linkedBoth);
  assert.ok(linkedBoth.includes('aria-label="Change answer: Both payouts linked to entries already in Savings account, for A. Investor&#x27;s funds"'), linkedBoth);
  const purchases = bankProps([bankPair("PURCHASE", "first"), bankPair("PURCHASE", "second")]);
  assert.equal(components.checkReceipt(purchases.check, 0), "Not linked: both payments get new transfers from Savings account");
  assert.equal(components.checkReceipt(purchases.check, 2), "Both payments linked to entries already in Savings account");
  assert.ok(text("BankCheck", { ...purchases, answered: 0 }).includes("Not linked: both payments get new transfers from Savings account"));
  const mixedTwo = bankProps([bankPair("PURCHASE", "purchase"), sale]);
  assert.equal(components.checkReceipt(mixedTwo.check, 0), "Not linked: both payments and payouts get new transfers with Savings account");
  assert.equal(components.checkReceipt(mixedTwo.check, 2), "Both payments and payouts linked to entries already in Savings account");
  const mixed = bankProps([bankPair("PURCHASE", "purchase"), sale, dividend]);
  const both = text("BankCheck", mixed);
  assert.ok(both.includes("3 entries already in Savings account look like these purchases and payouts"));
  assert.ok(both.includes("Purchase · 5 Jan 2026 · ₹5,000, from Savings account"));
  assert.ok(both.includes("Unlinked purchases get new transfers from Savings account; unlinked sales and cash dividends get new transfers back to it. If an entry above is that payment or payout, the new transfer would count it twice."));
  assert.equal(components.checkReceipt(mixed.check, 1), "1 of 3 payments and payouts linked to entries already in Savings account; the rest get new transfers");
  assert.ok(text("BankCheck", { ...mixed, answered: 3 }).includes("All 3 payments and payouts linked to entries already in Savings account"));
  assert.equal(components.checkReceipt(mixed.check, 0), "Not linked: all 3 payments and payouts get new transfers with Savings account");
  // One still reads in the singular.
  const one = bankProps([sale]);
  assert.equal(components.checkReceipt(one.check, 0), "Not linked: the payout gets a new transfer to Savings account");
  assert.equal(components.checkReceipt(one.check, 1), "The payout is linked to an entry already in Savings account");
});

test("bank actions and receipts name their investor even when two checks use the same bank", () => {
  for (const investor of ["A", "B"]) {
    const label = `${investor}. Investor's funds · Savings account`;
    const props = bankProps([bankPair("DIVIDEND_PAYOUT", investor)], label);
    const markup = (extra: Partial<ComponentProps<Components["BankCheck"]>> = {}) => renderToStaticMarkup(createElement(components.BankCheck, { ...props, ...extra })).replaceAll("&#x27;", "'");
    assert.ok(markup().includes(`aria-label="Link 1 selected: ${label}"`));
    assert.ok(markup().includes(`aria-label="Create new transfers instead: ${label}"`));
    // Change answer's name is its line, which names the bank once, then the box.
    const receiptName = markup({ answered: 1 }).match(/aria-label="(Change answer:[^"]+)"/)?.[1];
    assert.equal(receiptName, `Change answer: The payout is linked to an entry already in Savings account, for ${investor}. Investor's funds`);
  }
  // A bank whose name another account has too is told apart the same way in its line and Change answer's name.
  const told = bankProps([bankPair("DIVIDEND_PAYOUT", "n")], "A. Investor's funds · Savings account (ending 4821)");
  const answered = renderToStaticMarkup(createElement(components.BankCheck, { ...told, answered: 0 })).replaceAll("&#x27;", "'").replaceAll("<!-- -->", "");
  assert.ok(answered.includes(">Not linked: the payout gets a new transfer to Savings account (ending 4821)</span>"));
  assert.match(answered, /aria-label="Change answer: Not linked: the payout gets a new transfer to Savings account \(ending 4821\), for A\. Investor's funds"/);
});

test("equal bank pairs keep their visible labels and distinct names within and across checks", () => {
  const contexts: string[] = [];
  for (const investor of ["A", "B"]) {
    const label = `${investor}. Investor's funds · Savings account`;
    const pairs = [1, 2].map((n) => bankPair("DIVIDEND_PAYOUT", `${investor}-${n}`));
    const markup = renderToStaticMarkup(createElement(components.BankCheck, bankProps(pairs, label))).replaceAll("&#x27;", "'").replaceAll("<!-- -->", "");
    pairs.forEach((pair, i) => {
      assert.ok(markup.includes(`aria-labelledby="${pair.key}-fund ${pair.key}-movement ${pair.key}-entry ${pair.key}-context"`));
      const context = markup.match(new RegExp(`id="${pair.key}-context"[^>]*>([^<]+)</span>`))?.[1];
      assert.equal(context, `Pair ${i + 1}: ${label}`);
      contexts.push(context!);
    });
  }
  assert.equal(new Set(contexts).size, 4);
});

test("every transaction's second row tells its own statement row from equal ones, by its place and folio", () => {
  const row = (type: TransactionType) => ({ type });
  const activity = (activityType: ActivityType, subtype: string | null = null) => ({ date: "2024-06-03", activityType, subtype, quantity: "10", amount: "500", accountId: "mf" });
  const gave = row("GIFT_OUT"), got = row("GIFT_IN"), out = row("SWITCH_OUT_MERGER"), into = row("SWITCH_IN_MERGER");
  const plan = [
    // A gift between two folios: its received side is in the other folio.
    { transaction: { folio: "11111111", scheme: "Fictiva Liquid Fund", rows: [gave], activity: activity("TRANSFER_OUT"),
      receiving: { folio: "33333333", scheme: "Fictiva Liquid Fund", rows: [got], activity: activity("TRANSFER_IN") } } },
    // A merger: its new fund is in the same folio.
    { transaction: { folio: "11111111", scheme: "Fictiva Old Fund", rows: [out], activity: activity("ADJUSTMENT", "CONVERSION_OUT"),
      arriving: { scheme: "Fictiva New Fund", rows: [into], activity: activity("ADJUSTMENT", "CONVERSION_IN") } } },
  ].map((t) => ({ ...t, status: "new" as const satisfies Status, rows: [] }));
  const which = (r: Pick<CasTransaction, "type">) => ({ place: r === got || r === into ? " (2 of 2)" : "", folio: r === got || r === into });
  const shown = text("ActivityTable", { mapping: { warnings: [] }, plan, sent: () => true, linked: () => false, accountName: (id: string) => id, which, label: "Every transaction" });
  assert.ok(shown.includes(" 2024-06-03 Fictiva Liquid Fund transfer out 10 500 "), shown);
  assert.ok(shown.includes(" 2024-06-03 Fictiva Liquid Fund, folio 33333333 transfer in (2 of 2) 10 500 "), shown);
  assert.ok(shown.includes(" 2024-06-03 Fictiva Old Fund fund conversion out 10 500 "), shown);
  assert.ok(shown.includes(" 2024-06-03 Fictiva New Fund, folio 11111111 fund conversion in (2 of 2) 10 500 "), shown);
});

test("the preview marks only derived NAVs and explains them once, including how charges are taken", async () => {
  const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas-no-price.json", "utf8"));
  const mapping = mapStatement(data, {
    target: (_, scheme) => ({
      accountId: "mf",
      asset: { symbol: scheme.isin ?? scheme.rta_code, quoteCcy: "INR", instrumentType: "MUTUAL_FUND" },
      openingCovered: true,
    }),
    alreadyImported: () => false,
  });
  const plan = mapping.transactions.map((transaction) => ({ transaction, status: "new" as const satisfies Status, rows: [] }));
  const preview = (rows = plan) => text("ActivityTable", {
    mapping, plan: rows, sent: () => true, linked: () => false, accountName: (id: string) => id,
    which: () => ({ place: "", folio: false }), label: "Every transaction",
  });
  const formula = /NAVs marked \* use amount ÷ units\./g;
  const charges = /the amount printed on the statement is treated as before those charges\./g;
  const shown = preview();
  assert.equal(shown.match(formula)?.length, 1);
  assert.equal(shown.match(charges)?.length, 1);
  assert.equal(shown.match(/\(derived\)/g)?.length, plan.filter(({ transaction }) => transaction.activity.unitPrice).length);

  const taxed = plan.find(({ transaction }) => transaction.activity.unitPrice && transaction.activity.tax)!;
  const untaxed = plan.find(({ transaction }) => transaction.activity.unitPrice && !transaction.activity.tax)!;
  taxed!.transaction.rows[0] = { ...taxed!.transaction.rows[0], nav_derived: false };
  assert.doesNotMatch(preview([taxed]), new RegExp(`${formula.source}|\\(derived\\)`));
  const mixed = preview([taxed, untaxed]);
  assert.equal(mixed.match(formula)?.length, 1);
  assert.equal(mixed.match(/\(derived\)/g)?.length, 1);
  assert.doesNotMatch(mixed, charges);
  assert.ok(mixed.includes(`${untaxed!.transaction.activity.unitPrice} * (derived)`));
  delete untaxed!.transaction.rows[0].nav_derived;
  assert.doesNotMatch(preview([taxed, untaxed]), formula);
});

test("earlier-purchase help and Change distinguish equal funds and their separate reasons", () => {
  const earlier = [1, 2].map((n) => ({ key: String(n), name: "Fictiva Fund", units: "10.000 units", waiting: 1 }));
  const props = {
    earlier, unbalanced: earlier.map((fund, i) => ({ id: `unbalanced|${fund.key}`, name: fund.name, label: `${fund.name}, fund ${i + 1}` })),
    skipped: [], notImported: [], duplicates: [], leftOut: [], registrar: "CAMS", open: {}, setOpen() {},
    partId: "not-included", changeId: (key: string) => key, onChange() {}, onReopen() {}, onReopenAsk() {}, changePanel: () => null,
  };
  const markup = renderToStaticMarkup(createElement(components.NotIncludedDetailed, props as unknown as Parameters<typeof components.NotIncludedDetailed>[0]));
  for (const n of [1, 2]) {
    assert.ok(markup.includes(`aria-label="How to fix: Fictiva Fund, fund ${n}"`));
    assert.ok(markup.includes(`aria-label="Change: Fictiva Fund, fund ${n}, earlier purchases needed"`));
    assert.ok(markup.replaceAll("&#x27;", "'").includes(`aria-label="Change: Fictiva Fund, fund ${n}, transactions don't add up"`));
  }
  const shown = text("NotIncludedDetailed", props);
  assert.ok(shown.includes("Earlier purchases needed : Fictiva Fund starts with 10.000 units bought before this statement, so its 1 transaction waits. Change How to fix"));
  assert.ok(shown.includes("Skipped because their transactions don't add up (2) , by your answer: Fictiva Fund · Change Fictiva Fund · Change"));
});

test("a fund waiting for earlier purchases in two accounts says how many units each needs and from which folios", () => {
  const props = (accounts: EarlierFund["accounts"], units: string) => ({
    earlier: [{ key: "1", name: "Fictiva Liquid Fund", units, waiting: 12, accounts }],
    unbalanced: [], skipped: [], notImported: [], duplicates: [], leftOut: [], registrar: "CAMS", open: { "how:1": true }, setOpen() {},
    partId: "not-included", changeId: (key: string) => key, onChange() {}, onReopen() {}, onReopenAsk() {}, changePanel: () => null,
  });
  const two = text("NotIncludedDetailed", props([
    { units: "100.000", account: "Mutual funds", folios: ["7712045"] },
    { units: "200.000", account: "Funds (ending 4821)", folios: ["91234567", "3301"] },
  ], "300.000 units"));
  assert.ok(two.includes(
    "Earlier purchases needed : Fictiva Liquid Fund starts with 300.000 units bought before this statement, so its 12 transactions wait. " +
    "Units needed: 100.000 in Mutual funds, from folio 7712045; 200.000 in Funds (ending 4821), from folios 91234567 and 3301. Change How to fix " +
    "Read an earlier CAMS statement that includes its first purchase, or add the units in Wealthfolio as buys with their cost and date: " +
    "100.000 units in Mutual funds, from folio 7712045; 200.000 units in Funds (ending 4821), from folios 91234567 and 3301. " +
    "Then read this statement again: transactions already imported are skipped.",
  ), two);
  // Only one of its accounts waits: that one is still named.
  const one = text("NotIncludedDetailed", props([{ units: "200.000", account: "Family funds", folios: ["91234567"] }], "200.000 units"));
  assert.ok(one.includes("so its 12 transactions wait. Units needed: 200.000 in Family funds, from folio 91234567. Change How to fix"), one);
  assert.ok(one.includes("or add the units in Wealthfolio as a buy with their cost and date: 200.000 units in Family funds, from folio 91234567. Then"), one);
  // In one account, the line and How to fix say the units as before.
  const plain = text("NotIncludedDetailed", props(undefined, "300.000 units"));
  assert.ok(plain.includes("so its 12 transactions wait. Change How to fix Read an earlier CAMS statement that includes its first purchase, " +
    "or add the 300.000 units in Wealthfolio as a buy with their cost and date. Then read this statement again"), plain);
});

test("a fund waiting for earlier purchases in a new account this import won't create says to create one first", () => {
  const props = (fund: Partial<EarlierFund>) => ({
    earlier: [{ key: "1", name: "Fictiva Liquid Fund", units: "100.000 units", waiting: 3, ...fund }],
    unbalanced: [], skipped: [], notImported: [], duplicates: [], leftOut: [], registrar: "CAMS", open: { "how:1": true }, setOpen() {},
    partId: "not-included", changeId: (key: string) => key, onChange() {}, onReopen() {}, onReopenAsk() {}, changePanel: () => null,
  });
  // In one account.
  const one = text("NotIncludedDetailed", props({ uncreated: [{ account: "Mutual funds", folios: ["7712045"] }] }));
  assert.ok(one.includes(
    "Earlier purchases needed : Fictiva Liquid Fund starts with 100.000 units bought before this statement, so its 3 transactions wait. " +
    "The new account Mutual funds won't be created: nothing ready to import goes into it. Change How to fix " +
    "Read an earlier CAMS statement that includes its first purchase, then this one again. Or, as Mutual funds doesn't exist yet, " +
    "create an account that tracks transactions in Wealthfolio, add the 100.000 units there as a buy with their cost and date, " +
    "then read this statement again and choose that account in “Save to”. Transactions already imported are skipped.",
  ), one);
  // In two accounts, one of them new and not created.
  const accounts = [
    { units: "100.000", account: "Mutual funds", folios: ["7712045"] },
    { units: "200.000", account: "Family funds", folios: ["91234567", "3301"] },
  ];
  const two = text("NotIncludedDetailed", props({ units: "300.000 units", accounts, uncreated: [{ account: "Family funds", folios: ["91234567", "3301"] }] }));
  assert.ok(two.includes(
    "Units needed: 100.000 in Mutual funds, from folio 7712045; 200.000 in Family funds, from folios 91234567 and 3301. " +
    "The new account Family funds won't be created: nothing ready to import goes into it. Change How to fix " +
    "Read an earlier CAMS statement that includes its first purchase, then this one again. Or, as Family funds doesn't exist yet, " +
    "first create an account that tracks transactions in Wealthfolio for its units, then add the units in Wealthfolio as buys with their cost and date: " +
    "100.000 units in Mutual funds, from folio 7712045; 200.000 units in Family funds, from folios 91234567 and 3301. " +
    "Then read this statement again and choose it in “Save to” for folios 91234567 and 3301. Transactions already imported are skipped.",
  ), two);
  // Both new and not created.
  const both = text("NotIncludedDetailed", props({ units: "300.000 units", accounts, uncreated: accounts.map(({ account, folios }) => ({ account, folios })) }));
  assert.ok(both.includes("The new accounts Mutual funds and Family funds won't be created: nothing ready to import goes into them. Change How to fix"), both);
  assert.ok(both.includes(
    "Or, as Mutual funds and Family funds don't exist yet, first create accounts that track transactions in Wealthfolio for their units, " +
    "then add the units in Wealthfolio as buys with their cost and date: " +
    "100.000 units in Mutual funds, from folio 7712045; 200.000 units in Family funds, from folios 91234567 and 3301. " +
    "Then read this statement again and choose them in “Save to” for their folios. Transactions already imported are skipped.",
  ), both);
  // A new account this import creates: as before.
  const created = text("NotIncludedDetailed", props({ uncreated: [] }));
  assert.ok(created.includes("so its 3 transactions wait. Change How to fix Read an earlier CAMS statement that includes its first purchase, " +
    "or add the 100.000 units in Wealthfolio as a buy with their cost and date. Then read this statement again: transactions already imported are skipped."), created);
});

test("a fund waiting for earlier purchases says what each account already has of them, and what to do", () => {
  const props = (accounts: EarlierFund["accounts"]) => ({
    earlier: [{ key: "1", name: "Fictiva Liquid Fund", units: "100.000 units", waiting: 12, accounts }],
    unbalanced: [], skipped: [], notImported: [], duplicates: [], leftOut: [], registrar: "CAMS", from: "1 Apr 2023", open: { "how:1": true }, setOpen() {},
    partId: "not-included", changeId: (key: string) => key, onChange() {}, onReopen() {}, onReopenAsk() {}, changePanel: () => null,
  });
  const mf = (held: EarlierHeld, folios = ["7712045"]) => ({ units: "100.000", account: "Mutual funds", folios, held });
  const shown = (held: EarlierHeld, folios?: string[]) => text("NotIncludedDetailed", props([mf(held, folios)]));
  const line = "Earlier purchases needed : Fictiva Liquid Fund starts with 100.000 units bought before this statement, so its 12 transactions wait. Units needed: 100.000 in Mutual funds, from folio 7712045";
  const then = "Then read this statement again: transactions already imported are skipped.";

  // Some of them: how many it has and how many to add.
  let shows = shown({ kind: "short", has: "50.000", add: "50.000" });
  assert.ok(shows.includes(`${line} (50.000 in this account before 1 Apr 2023, so 50.000 to add). Change How to fix ` +
    "Read an earlier CAMS statement that includes its first purchase, or add the units in Wealthfolio as a buy with their cost and date: " +
    `50.000 units in Mutual funds, from folio 7712045 (50.000 in this account before 1 Apr 2023). ${then}`), shows);
  // More sold than bought.
  shows = shown({ kind: "short", has: "−20.000", add: "120.000" });
  assert.ok(shows.includes(`${line} (−20.000 in this account before 1 Apr 2023, so 120.000 to add). Change How to fix `), shows);
  assert.ok(shows.includes(": 120.000 units in Mutual funds, from folio 7712045 (−20.000 in this account before 1 Apr 2023). Then"), shows);
  // More than its folios start with: how many too many, and to check them rather than add any.
  shows = shown({ kind: "over", has: "150.000", extra: "50.000" });
  assert.ok(shows.includes(`${line} (150.000 in this account before 1 Apr 2023, so 50.000 too many). Change How to fix ` +
    "In Mutual funds, this fund's transactions before 1 Apr 2023 come to 150.000 units, 50.000 more than the 100.000 that folio 7712045 starts with: " +
    `check them in Wealthfolio, and correct or delete the ones that don't belong. ${then}`), shows);
  assert.ok(!shows.includes("Read an earlier"), shows);
  // None can be counted: the split, and what to check, rather than units to add.
  shows = shown({ kind: "uncounted", by: [{ day: "5 Jan 2022", kind: "split" }] });
  assert.ok(shows.includes(`${line} (a split on 5 Jan 2022 in this account keeps the fund's units from being counted). Change How to fix ` +
    "In Mutual funds, the add-on can't count this fund's units across a split on 5 Jan 2022, so it can't check that they come to the 100.000 that folio 7712045 starts with. " +
    `Check it in Wealthfolio: if it's wrong, delete it; if not, add this statement's transactions for this fund from folio 7712045 in Wealthfolio by hand: the add-on will still leave them out. ${then}`), shows);
  assert.ok(!shows.includes("Read an earlier"), shows);
  shows = shown({ kind: "uncounted", by: [{ day: "5 Jan 2022", kind: "split" }, { day: "3 Mar 2022", kind: "split" }, { day: "1 Jun 2022", kind: "option expiry" }] }, ["7712045", "3301"]);
  assert.ok(shows.includes("from folios 7712045 and 3301 (splits on 5 Jan 2022 and 3 Mar 2022 and an option expiry on 1 Jun 2022 in this account keep the fund's units from being counted)."), shows);
  assert.ok(shows.includes("so it can't check that they come to the 100.000 that folios 7712045 and 3301 start with. Check them in Wealthfolio: if they're wrong, delete them;"), shows);

  // Option expiries on their own, singular and plural.
  for (const days of [["1 Jun 2022"], ["1 Jun 2022", "1 Aug 2022"]]) {
    shows = shown({ kind: "uncounted", by: days.map((day) => ({ day, kind: "option expiry" })) });
    assert.ok(shows.includes(days.length === 1 ? "an option expiry on 1 Jun 2022 in this account keeps" : "option expiries on 1 Jun 2022 and 1 Aug 2022 in this account keep"), shows);
    assert.ok(shows.includes("the add-on will still leave them out"), shows);
    assert.ok(!shows.includes("Read an earlier"), shows);
  }

  // Each account in its own way, those to add together.
  shows = text("NotIncludedDetailed", props([
    { units: "100.000", account: "Mutual funds", folios: ["7712045"] },
    { units: "200.000", account: "Family funds", folios: ["91234567"], held: { kind: "short", has: "150.000", add: "50.000" } },
    { units: "250.000", account: "Funds (ending 4821)", folios: ["3301", "3302"], held: { kind: "over", has: "300.000", extra: "50.000" } },
  ]));
  assert.ok(shows.includes("Units needed: 100.000 in Mutual funds, from folio 7712045; 200.000 in Family funds, from folio 91234567 (150.000 in this account before 1 Apr 2023, so 50.000 to add); " +
    "250.000 in Funds (ending 4821), from folios 3301 and 3302 (300.000 in this account before 1 Apr 2023, so 50.000 too many). Change How to fix " +
    "Read an earlier CAMS statement that includes its first purchase, or add the units in Wealthfolio as buys with their cost and date: " +
    "100.000 units in Mutual funds, from folio 7712045; 50.000 units in Family funds, from folio 91234567 (150.000 in this account before 1 Apr 2023). " +
    "In Funds (ending 4821), this fund's transactions before 1 Apr 2023 come to 300.000 units, 50.000 more than the 250.000 that folios 3301 and 3302 start with:"), shows);

  // Check existing history before either reread path; only accounts needing units get buys.
  for (const [held, check] of [
    [{ kind: "short", has: "200.000", add: "50.000" }, ""],
    [{ kind: "over", has: "300.000", extra: "50.000" },
      "In Family funds, this fund's transactions before 1 Apr 2023 come to 300.000 units, 50.000 more than the 250.000 that folio 3301 starts with: " +
      "check them in Wealthfolio, and correct or delete the ones that don't belong. "],
    [{ kind: "uncounted", by: [{ day: "5 Jan 2022", kind: "split" }] },
      "In Family funds, the add-on can't count this fund's units across a split on 5 Jan 2022, so it can't check that they come to the 250.000 that folio 3301 starts with. " +
      "Check it in Wealthfolio: if it's wrong, delete it; if not, add this statement's transactions for this fund from folio 3301 in Wealthfolio by hand: the add-on will still leave them out. "],
  ] satisfies [EarlierHeld, string][]) {
    const mixed = props([
      { units: "100.000", account: "Mutual funds", folios: ["7712045"] },
      { units: "250.000", account: "Family funds", folios: ["3301"], held },
    ]);
    Object.assign(mixed.earlier[0], { units: "350.000 units", uncreated: [{ account: "Mutual funds", folios: ["7712045"] }] });
    shows = text("NotIncludedDetailed", mixed);
    assert.ok(shows.includes("The new account Mutual funds won't be created: nothing ready to import goes into it. Change How to fix " + check +
      "Read an earlier CAMS statement that includes its first purchase, then this one again. Or, as Mutual funds doesn't exist yet, " +
      "first create an account that tracks transactions in Wealthfolio for its units, then add the units in Wealthfolio as " +
      (held.kind === "short" ? "buys" : "a buy") + " with their cost and date: 100.000 units in Mutual funds, from folio 7712045" +
      (held.kind === "short" ? "; 50.000 units in Family funds, from folio 3301 (200.000 in this account before 1 Apr 2023)" : "") +
      ". Then read this statement again and choose it in “Save to” for folio 7712045. Transactions already imported are skipped."), shows);
  }
});

test("a fund waiting for earlier purchases with no transactions on the statement says so, and nothing about reading it again", () => {
  const props = (fund?: Partial<EarlierFund>) => ({
    earlier: [{ key: "1", name: "Fictiva Liquid Fund", units: "10.000 units", waiting: 0, ...fund }],
    unbalanced: [], skipped: [], notImported: [], duplicates: [], leftOut: [], registrar: "CAMS", from: "1 Apr 2023", open: { "how:1": true }, setOpen() {},
    partId: "not-included", changeId: (key: string) => key, onChange() {}, onReopen() {}, changePanel: () => null,
  });
  const shown = (fund?: Partial<EarlierFund>) => text("NotIncludedDetailed", props(fund));
  const line = "Earlier purchases needed : Fictiva Liquid Fund starts with 10.000 units bought before this statement, and the statement has no transactions for it.";
  const never = (shows: string) => ["0 transactions", "wait", "read this statement again", "this one again", "already imported", "by hand", "“Save to”"]
    .forEach((words) => assert.ok(!shows.includes(words), `${words}: ${shows}`));

  // In one account.
  let shows = shown();
  assert.ok(shows.includes(`${line} Change How to fix Read an earlier CAMS statement that includes its first purchase, ` +
    "or add the 10.000 units in Wealthfolio as a buy with their cost and date."), shows);
  never(shows);
  // Some of them already there.
  const mf = (held: EarlierHeld) => [{ units: "10.000", account: "Mutual funds", folios: ["7712045"], held }];
  shows = shown({ accounts: mf({ kind: "short", has: "4.000", add: "6.000" }) });
  assert.ok(shows.includes(`${line} Units needed: 10.000 in Mutual funds, from folio 7712045 (4.000 in this account before 1 Apr 2023, so 6.000 to add). Change How to fix ` +
    "Read an earlier CAMS statement that includes its first purchase, or add the units in Wealthfolio as a buy with their cost and date: " +
    "6.000 units in Mutual funds, from folio 7712045 (4.000 in this account before 1 Apr 2023)."), shows);
  never(shows);
  // Too many: only the check.
  shows = shown({ accounts: mf({ kind: "over", has: "15.000", extra: "5.000" }) });
  assert.ok(shows.includes("Change How to fix In Mutual funds, this fund's transactions before 1 Apr 2023 come to 15.000 units, 5.000 more than the 10.000 that folio 7712045 starts with: " +
    "check them in Wealthfolio, and correct or delete the ones that don't belong."), shows);
  never(shows);
  // None counted: the check, with no transactions to add by hand.
  for (const [by, them] of [[[{ day: "5 Jan 2022", kind: "split" }], "it"], [[{ day: "5 Jan 2022", kind: "split" }, { day: "1 Jun 2022", kind: "option expiry" }], "them"]] satisfies [Extract<EarlierHeld, { kind: "uncounted" }>["by"], string][]) {
    shows = shown({ accounts: mf({ kind: "uncounted", by }) });
    assert.ok(shows.includes("so it can't check that they come to the 10.000 that folio 7712045 starts with. " +
      `Check ${them} in Wealthfolio, and delete ${them} if ${them === "it" ? "it's" : "they're"} wrong.`), shows);
    never(shows);
  }
  // The statement has transactions for the fund in another folio: the one with none is named.
  shows = shown({ noTransactionsIn: { folios: ["3301"], parts: false }, accounts: [{ units: "10.000", account: "Other funds", folios: ["3301"] }] });
  assert.ok(shows.includes("Fictiva Liquid Fund starts with 10.000 units bought before this statement, and the statement has no transactions for it in folio 3301. " +
    "Units needed: 10.000 in Other funds, from folio 3301. Change How to fix Read an earlier CAMS statement that includes its first purchase, " +
    "or add the units in Wealthfolio as a buy with their cost and date: 10.000 units in Other funds, from folio 3301."), shows);
  never(shows);
  shows = shown({ noTransactionsIn: { folios: ["3301", "3302"], parts: false } });
  assert.ok(shows.includes("and the statement has no transactions for it in folios 3301 and 3302."), shows);
  // Another section for this fund in the same folio has transactions.
  shows = shown({ noTransactionsIn: { folios: ["3301"], parts: true } });
  assert.ok(shows.includes("and the statement has no transactions for it in the parts of folio 3301 that start with these units."), shows);
  never(shows);
  // A new account this import won't create, in one account.
  shows = shown({ uncreated: [{ account: "Mutual funds", folios: ["7712045"] }] });
  assert.ok(shows.includes(`${line} The new account Mutual funds won't be created: nothing ready to import goes into it. Change How to fix ` +
    "Read an earlier CAMS statement that includes its first purchase. Or, as Mutual funds doesn't exist yet, " +
    "create an account that tracks transactions in Wealthfolio and add the 10.000 units there as a buy with their cost and date."), shows);
  never(shows);
  // And in two, one of them new and not created.
  shows = shown({
    units: "30.000 units",
    accounts: [{ units: "10.000", account: "Mutual funds", folios: ["7712045"] }, { units: "20.000", account: "Family funds", folios: ["3301"] }],
    uncreated: [{ account: "Family funds", folios: ["3301"] }],
  });
  assert.ok(shows.includes("Change How to fix Read an earlier CAMS statement that includes its first purchase. Or, as Family funds doesn't exist yet, " +
    "first create an account that tracks transactions in Wealthfolio for its units, then add the units in Wealthfolio as buys with their cost and date: " +
    "10.000 units in Mutual funds, from folio 7712045; 20.000 units in Family funds, from folio 3301."), shows);
  never(shows);
});

test("one fund's Ready and Not included Change controls have distinct names", () => {
  const item = { key: "fund", name: "Fictiva Fund", noun: "fund" as const satisfies FundItem["noun"] } as FundItem;
  const ready = createElement(components.FundsReadyTable, {
    ctx: {} as AddonContext, rows: [{ id: "mf|fund", item, items: [item], name: item.name, label: item.name, by: "before" as const satisfies ReadyRow["by"],
      fund: { symbol: "123456", name: item.name, quoteCcy: "INR", providerId: "AMFI" } as ChosenFund,
      group: { sent: 1, before: 0 } as FundGroup, groupTitle: "To Mutual funds", unitsAfter: "10.000", touched: false }],
    wide: true, showAll: false, onShowAll() {}, showAllId: "all",
    handlers: { ids: () => ({ change: "ready-change" }), label: () => item.name, nag: false, onChange() {}, changePanel: () => null },
  });
  const leftOut = {
    earlier: [], skipped: [], notImported: [], unbalanced: [], duplicates: [],
    leftOut: [{ key: item.key, name: item.name, label: item.name, canChange: true, lines: [{ when: "5 Jan 2026", reason: "This row isn't supported." }] }],
    registrar: "CAMS", open: {}, setOpen() {}, partId: "not-included", changeId: () => "left-change",
    onChange() {}, onReopen() {}, onReopenAsk() {}, changePanel: () => null,
  };
  const markup = renderToStaticMarkup(createElement("div", null, ready, createElement(components.NotIncludedDetailed, leftOut as unknown as Parameters<typeof components.NotIncludedDetailed>[0])));
  const names = [...markup.matchAll(/aria-label="(Change:[^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(names, ["Change: Fictiva Fund", "Change: Fictiva Fund, not included"]);
  assert.ok(text("NotIncludedDetailed", leftOut).includes("Fictiva Fund · Change"));
});

test("Rename distinguishes equal new account names by the investor or source they belong to", () => {
  const labels = ["A. Investor's funds", "B. Investor's funds"];
  const markup = renderToStaticMarkup(createElement("div", null, ...labels.map((label, i) =>
    createElement(components.NewAccountLine, {
      key: i, proposed: { id: `new-account:${i}`, name: "Family funds" }, label, created: "import",
      ids: { rename: `rename-${i}`, field: `field-${i}` }, onRename() {}, onDraft() {}, onSave() {}, onCancel() {},
    })))).replaceAll("&#x27;", "'");
  const names = [...markup.matchAll(/aria-label="(Rename[^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(names, labels.map((label) => `Rename the new account Family funds: ${label}`));
  assert.equal((markup.match(/>Rename<\/button>/g) ?? []).length, 2);
});

test("bank choices and folio disclosures distinguish PAN boxes whose investors have the same name", () => {
  const boxes = ["ABCDE1234F", "PQRST5678G"].map((pan) => ({
    key: pan, name: "A. Investor", title: `A. Investor (PAN ${pan})'s funds`, pan: true, folios: [],
  } as unknown as FundsBox));
  const props = {
    boxes, targets: [{ id: "mf", name: "Mutual funds", currency: "INR" } as Account], funds: [{ id: "mf", name: "Mutual funds", currency: "INR" } as Account], labels: new Map([["mf", { text: "Mutual funds", option: "Mutual funds (INR)" }]]),
    proposed: (key: string) => ({ id: `new-account:${key}`, name: "Mutual funds 2" }), newLine: () => null,
    values: Object.fromEntries(boxes.flatMap((box) => [[box.key, "mf"], [`bank-${box.key}`, ""]])),
    ignored: {}, conflicts: new Set(), remembered: new Set(), open: {}, onOpen() {}, onChange() {}, checks: () => null, partId: "save-to",
  };
  const shown = text("SaveToDetailed", props);
  const markup = renderToStaticMarkup(createElement(components.SaveToDetailed, props as unknown as Parameters<typeof components.SaveToDetailed>[0])).replaceAll("&#x27;", "'");
  for (const box of boxes) {
    assert.ok(shown.includes(`Bank account for purchases and payouts (optional) : ${box.title}`));
    assert.ok(markup.includes(`aria-label="Save part of it to another account: ${box.title}"`));
  }
});

test("Save to says when a folio's choice was found under its fund house's former name, and when its names' choices differ", () => {
  const folio = { amc: "Bandhan Mutual Fund", folio: "7712045", PAN: "ABCDE1234F", schemes: [{}] };
  const [own, bank] = [folioKey(folio), bankKey(folioKey(folio))];
  const box = { key: "pan", name: "A. Investor", title: "A. Investor's funds", pan: true, folios: [folio] } as unknown as FundsBox;
  const props = {
    boxes: [box], targets: [{ id: "mf", name: "Mutual funds", currency: "INR" } as Account], funds: [{ id: "mf", name: "Mutual funds", currency: "INR" } as Account], labels: new Map([["mf", { text: "Mutual funds", option: "Mutual funds (INR)" }]]),
    proposed: () => undefined, newLine: () => null,
    values: { pan: "mf", "bank-pan": "", [own]: null, [bank]: "mf" },
    ignored: { [own]: { under: [{ name: "Bandhan Mutual Fund", choice: "Mutual funds" }, { name: "IDFC Mutual Fund", choice: "Don't import" }] } },
    formerNames: { [bank]: "IDFC Mutual Fund" },
    conflicts: new Set(), remembered: new Set(["pan"]), open: { pan: true }, onOpen() {}, onChange() {}, checks: () => null, partId: "save-to",
  };
  const shown = text("SaveToDetailed", props);
  assert.ok(shown.includes("Chosen before under this fund house's names: Mutual funds for Bandhan Mutual Fund and Don't import for IDFC Mutual Fund, so choose again."), shown);
  assert.ok(shown.includes("Chosen before, when this fund house was IDFC Mutual Fund."), shown);
  // Only where there's something to say.
  const plain = text("SaveToDetailed", { ...props, ignored: {}, formerNames: undefined });
  assert.ok(!plain.includes("Chosen before"), plain);
});

test("Save to says where an account's number comes from when nothing else tells two of one name apart, read with each select", async () => {
  const { accountLabels } = await server.ssrLoadModule("/src/lib/account-labels.ts") as typeof import("../src/lib/account-labels.ts");
  const targets = ["a", "b"].map((id) => ({ id, name: "Funds", currency: "INR", trackingMode: "HOLDINGS" } as Account));
  const props = (accounts: Account[]) => ({
    investorName: "A. Investor", investorKey: "pan", sources: [], targets: accounts, labels: accountLabels(accounts), proposed: () => undefined, newLine: () => null,
    values: { pan: "b" }, ignored: {}, named: [], remembered: true, open: false, onOpen() {}, onChange() {}, partId: "save-to",
  });
  const note = "A number after a name, as in Funds (account 1), is the account's place among the accounts of that name in Wealthfolio under Settings → Accounts, counting hidden and archived ones. Giving them different names in Wealthfolio tells them apart.";
  const shown = text("SaveTo", props(targets));
  assert.ok(shown.includes(note), shown);
  assert.ok(shown.includes("Funds (account 2)"), shown);
  // Read before the line under the select that says it was chosen last time.
  assert.match(renderToStaticMarkup(createElement(components.SaveTo, props(targets))), /aria-describedby="save-to-numbered save-to-remembered"/);
  // Told apart by their account numbers, they need no note.
  const numbered = targets.map((a, i) => ({ ...a, accountNumber: `00${i}` }));
  assert.ok(!text("SaveTo", props(numbered)).includes("A number after a name"));
  assert.match(renderToStaticMarkup(createElement(components.SaveTo, props(numbered))), /aria-describedby="save-to-remembered"/);
  assert.ok(!renderToStaticMarkup(createElement(components.SaveTo, props(numbered))).includes("save-to-numbered"));
});

// #292: the note was said only when Save to's lists numbered an account.
test("Save to's note says what a number means whenever the Review screen names a numbered account, not only in its lists", async () => {
  const { accountLabels } = await server.ssrLoadModule("/src/lib/account-labels.ts") as typeof import("../src/lib/account-labels.ts");
  // Two accounts named Mutual funds that only their place tells apart, both tracking transactions, and Demat tracking holdings.
  const all = [
    { id: "mf1", name: "Mutual funds", currency: "INR", trackingMode: "TRANSACTIONS", isActive: true, isArchived: false } as Account,
    { id: "mf2", name: "Mutual funds", currency: "INR", trackingMode: "TRANSACTIONS", isActive: true, isArchived: false } as Account,
    { id: "demat", name: "Demat", currency: "INR", trackingMode: "HOLDINGS", isActive: true, isArchived: false } as Account,
  ];
  const labels = accountLabels(all);
  const note = (example: string) => `A number after a name, as in ${example}, is the account's place among the accounts of that name in Wealthfolio under Settings → Accounts, counting hidden and archived ones. Giving them different names in Wealthfolio tells them apart.`;
  const describes = <N extends "SaveTo" | "SaveToDetailed">(name: N, props: Props<N>) => /aria-describedby="[^"]*save-to-numbered/.test(renderToStaticMarkup(createElement(components[name] as ComponentType<Props<N>>, props)));
  const holdings = (extra?: Partial<ComponentProps<Components["SaveTo"]>>) => ({
    investorName: "A. Investor", investorKey: "pan", sources: [], targets: [all[2]], labels, proposed: () => undefined, newLine: () => null,
    values: { pan: "demat" }, ignored: {}, named: [], remembered: true, open: false, onOpen() {}, onChange() {}, partId: "save-to", ...extra,
  });
  // Save to lists only Demat, and the screen names no other account: no note.
  assert.ok(!text("SaveTo", holdings()).includes("A number after a name"));
  // The screen names Mutual funds (account 1) as holding a fund: the note says what its number means, but
  // the selects, which list no numbered account, aren't described by it.
  const named = text("SaveTo", holdings({ named: ["mf1"] }));
  assert.ok(named.includes(note("Mutual funds (account 1)")), named);
  assert.equal(describes("SaveTo", holdings({ named: ["mf1"] })), false);
  // A remembered account that tracks transactions is named in Save to's own line.
  const ignored = text("SaveTo", holdings({ values: { pan: null }, ignored: { pan: { ids: ["mf2"], name: "Mutual funds (account 2)" } } }));
  assert.ok(ignored.includes("Chosen before: Mutual funds (account 2), which doesn't track holdings."), ignored);
  assert.ok(ignored.includes(note("Mutual funds (account 2)")), ignored);
  // Accounts told apart otherwise need no note, wherever they're named.
  const told = accountLabels(all.map((a, i) => ({ ...a, accountNumber: `00${i}` })));
  assert.ok(!text("SaveTo", holdings({ labels: told, named: ["mf1"] })).includes("A number after a name"));

  // The detailed screen: two hidden accounts named Old funds that only their place tells apart, the second remembered.
  const funds = { id: "funds", name: "Funds", currency: "INR", trackingMode: "TRANSACTIONS", isActive: true, isArchived: false } as Account;
  const hidden = [funds, ...["old1", "old2"].map((id) => ({ id, name: "Old funds", currency: "INR", trackingMode: "TRANSACTIONS", isActive: false, isArchived: false } as Account))];
  const box = { key: "pan", name: "A. Investor", title: "A. Investor's funds", pan: false, folios: [] } as unknown as FundsBox;
  const detailed = (ignoredAccounts: Record<string, Ignored>) => ({
    boxes: [box], targets: [funds], funds: [funds], labels: accountLabels(hidden), proposed: () => undefined, newLine: () => null,
    values: { pan: null, "bank-pan": "" }, ignored: ignoredAccounts, conflicts: new Set(), remembered: new Set(), open: {}, onOpen() {}, onChange() {},
    checks: () => null, partId: "save-to",
  });
  assert.ok(!text("SaveToDetailed", detailed({})).includes("A number after a name"));
  const old = { pan: { ids: ["old2"], name: "Old funds (account 2)", state: "hidden" } };
  const shown = text("SaveToDetailed", detailed(old));
  assert.ok(shown.includes("Chosen before: Old funds (account 2), which is hidden in Wealthfolio, so choose again."), shown);
  assert.ok(shown.includes(note("Old funds (account 2)")), shown);
  assert.equal(describes("SaveToDetailed", detailed(old)), false, "the selects list no numbered account");
  // So is one chosen under another of its fund house's names.
  const under = { pan: { ids: ["funds", "old1"], under: [{ name: "Bandhan Mutual Fund", choice: "Funds" }, { name: "IDFC Mutual Fund", choice: "Old funds (account 1) (hidden in Wealthfolio)" }] } };
  const renamed = text("SaveToDetailed", detailed(under));
  assert.ok(renamed.includes("Chosen before under this fund house's names: Funds for Bandhan Mutual Fund and Old funds (account 1) (hidden in Wealthfolio) for IDFC Mutual Fund"), renamed);
  assert.ok(renamed.includes(note("Old funds (account 1)")), renamed);
});

// #351: the funds' selects leave out credit cards, which the bank selects list.
test("on the detailed Save to, the note on numbered accounts is read with the bank selects alone when only their list numbers one (#351)", async () => {
  const { accountLabels } = await server.ssrLoadModule("/src/lib/account-labels.ts") as typeof import("../src/lib/account-labels.ts");
  const funds = { id: "funds", name: "Funds", currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS", isActive: true, isArchived: false } as Account;
  const cards = ["card1", "card2"].map((id) => ({ ...funds, id, name: "Card", accountType: "CREDIT_CARD" }));
  const all = [funds, ...cards];
  const props = {
    boxes: [{ key: "pan", name: "A. Investor", title: "A. Investor's funds", pan: false, folios: [] } as unknown as FundsBox], targets: all, funds: [funds],
    labels: accountLabels(all), proposed: () => undefined, newLine: () => null, values: { pan: "funds", "bank-pan": "" }, ignored: {},
    conflicts: new Set(), remembered: new Set(), open: {}, onOpen() {}, onChange() {}, checks: () => null, partId: "save-to",
  };
  assert.ok(text("SaveToDetailed", props).includes("A number after a name, as in Card (account 1), is the account's place"));
  const markup = renderToStaticMarkup(createElement(components.SaveToDetailed, props as unknown as Parameters<typeof components.SaveToDetailed>[0]));
  const describedBy = (id: string) => markup.match(new RegExp(`<[^>]*\\sid="${id}"[^>]*>`))![0].match(/aria-describedby="([^"]*)"/)?.[1].split(" ") ?? [];
  assert.deepEqual(describedBy("pan"), ["save-to-0-remembered"]);
  assert.ok(describedBy("bank-pan").includes("save-to-numbered"));
});

/** The markup of the element whose opening tag starts at `start`, up to its closing tag. */
const elementAt = (markup: string, start: number) => {
  const tag = markup.slice(start).match(/^<(\w+)/)![1];
  const tags = new RegExp(`<(/?)${tag}\\b[^>]*>`, "g");
  tags.lastIndex = start;
  let depth = 0;
  for (const match of markup.matchAll(tags)) {
    depth += match[1] ? -1 : 1;
    if (!depth) return markup.slice(start, match.index + match[0].length);
  }
  throw new Error(`<${tag}> at ${start} isn't closed`);
};
/** The innermost bordered box around the element with this id. */
const boxAround = (markup: string, id: string) => {
  const at = markup.indexOf(` id="${id}"`);
  assert.ok(at >= 0, `no element with id ${id}`);
  return [...markup.matchAll(/<div [^>]*rounded-lg border[^>]*>/g)]
    .map((match) => ({ start: match.index, html: elementAt(markup, match.index) }))
    .filter((box) => box.start < at && at < box.start + box.html.length)
    .at(-1)?.html;
};
/** The ids of the elements whose aria-describedby names `id`. */
const describing = (markup: string, id: string) =>
  [...markup.matchAll(/<[^>]*\saria-describedby="([^"]*)"[^>]*>/g)].filter((m) => m[1].split(" ").includes(id)).map((m) => m[0].match(/\sid="([^"]*)"/)?.[1]);
/** Asserts that each id in `markup` is its element's alone, and that each for, aria-labelledby and aria-describedby names one of them. */
const idsHold = (markup: string) => {
  const ids = [...markup.matchAll(/\sid="([^"]*)"/g)].map(([, id]) => id);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], "repeated ids");
  const named = [...markup.matchAll(/\s(?:for|aria-labelledby|aria-describedby)="([^"]*)"/g)].flatMap(([, refs]) => refs.split(" "));
  assert.ok(named.length > 0);
  assert.deepEqual(named.filter((id) => !ids.includes(id)), [], "names of missing ids");
};
/** The text of the one label for the element with this id, and of what each group is labelled by: its title's. */
const labelFor = (markup: string, id: string) => {
  const found = [...markup.matchAll(/<label\b[^>]*\sfor="([^"]*)"[^>]*>/g)].filter(([, target]) => target === id);
  assert.equal(found.length, 1, `${found.length} labels for ${id}`);
  return elementAt(markup, found[0].index).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replaceAll("&#x27;", "'");
};
/** The select each Save to box's group is labelled by: the one its title is the label of. */
const groupSelects = (markup: string) => [...markup.matchAll(/<div role="group" aria-labelledby="([^"]*)"/g)].map(([, id]) =>
  markup.match(new RegExp(`<label\\b[^>]*\\sid="${id}"[^>]*>`))![0].match(/\sfor="([^"]*)"/)![1]);
/** Asserts that each of `parts` is in `html`, in this order. */
const inOrder = (html: string, parts: string[]) => {
  const at = parts.map((part: string) => html.indexOf(part));
  assert.ok(at.every((i: number) => i >= 0), `missing ${parts.filter((_, i: number) => at[i] < 0).join(", ")}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, `out of order: ${parts.join(" < ")}`);
};

// #364: the line was outside the boxes: beside Save part of it to another account, or under every box at once.
test("each Save to box says under its account choice whether it was chosen last time, read with that select alone", async () => {
  const { accountLabels } = await server.ssrLoadModule("/src/lib/account-labels.ts") as typeof import("../src/lib/account-labels.ts");
  const holdingsAccounts = [{ id: "demat", name: "Demat", currency: "INR", trackingMode: "HOLDINGS" } as Account];
  const holdings = (extra?: Partial<ComponentProps<Components["SaveTo"]>>) => ({
    investorName: "A. Investor", investorKey: "pan", sources: [], targets: holdingsAccounts, labels: accountLabels(holdingsAccounts),
    proposed: () => ({ id: "new-account:pan", name: "Fund folios" }), newLine: () => createElement("p", null, "NEW LINE"),
    values: { pan: "demat" }, ignored: {}, named: [], remembered: true, open: false, onOpen() {}, onChange() {}, partId: "save-to", ...extra,
  });
  const remembered = renderToStaticMarkup(createElement(components.SaveTo, holdings() as unknown as Parameters<typeof components.SaveTo>[0]));
  const box = boxAround(remembered, "pan");
  inOrder(box!, [' id="pan"', '<p id="save-to-remembered"', ">Chosen last time.</p>"]);
  // Save part of it to another account is below the box, on its own line.
  assert.ok(!box!.includes('id="save-to-part"'));
  inOrder(remembered, [box!, 'id="save-to-part"']);
  assert.deepEqual(describing(remembered, "save-to-remembered"), ["pan"]);
  // An unavailable remembered account asks the investor to choose again.
  const unavailable = renderToStaticMarkup(createElement(components.SaveTo, holdings({
    values: { pan: null }, ignored: { pan: { name: "Old" } }, remembered: false,
  }) as unknown as Parameters<typeof components.SaveTo>[0])).replaceAll("&#x27;", "'");
  inOrder(boxAround(unavailable, "pan")!, [' id="pan"', "Chosen before: Old, which doesn't track holdings", ">Used again for your next statement.</p>"]);
  const proposed = renderToStaticMarkup(createElement(components.SaveTo, holdings({ values: { pan: "new-account:pan" }, remembered: false }) as unknown as Parameters<typeof components.SaveTo>[0]));
  inOrder(boxAround(proposed, "pan")!, [' id="pan"', "NEW LINE", ">Used again for your next statement.</p>"]);

  // A no-PAN folio's account was found under its fund house's former name. The PAN's is new.
  const accounts = ["mf", "other"].map((id) => ({ id, name: "Mutual funds", currency: "INR", trackingMode: "TRANSACTIONS" } as Account));
  const folio = { amc: "Bandhan Mutual Fund", folio: "123" };
  const folioBox = { key: folioKey(folio), name: "A. Investor", title: "Bandhan Mutual Fund folio 123 (no PAN printed)", pan: false, folios: [] } as unknown as FundsBox;
  const panBox = { key: "two", name: "B. Investor", title: "B. Investor's funds", pan: true, folios: [] } as unknown as FundsBox;
  const detailed = (boxes: FundsBox[], formerNames: Record<string, string> = {}) => renderToStaticMarkup(createElement(components.SaveToDetailed, {
    boxes, targets: accounts, funds: accounts, labels: accountLabels(accounts),
    proposed: (key: string) => ({ id: `new-account:${key}`, name: "Mutual funds 2" }), newLine: (key: string) => createElement("p", null, `NEW LINE ${key}`),
    values: { [folioBox.key]: "mf", [bankKey(folioBox.key)]: "", two: "new-account:two", "bank-two": "" }, ignored: {},
    formerNames, conflicts: new Set(), remembered: new Set([folioBox.key]), open: {}, onOpen() {}, onChange() {},
    checks: () => null, partId: "save-to",
  } as unknown as Parameters<typeof components.SaveToDetailed>[0])).replaceAll("&#x27;", "'");
  const markup = detailed([folioBox, panBox], { [folioBox.key]: "IDFC Mutual Fund" });
  const [one, two] = [folioBox, panBox].map(({ key }) => boxAround(markup, key));
  inOrder(one!, [` id="${folioBox.key}"`, "Chosen before, when this fund house was IDFC Mutual Fund.",
    '<p id="save-to-0-remembered"', ">Chosen last time.</p>", ` id="${bankKey(folioBox.key)}"`]);
  inOrder(two!, [' id="two"', "NEW LINE two", '<p id="save-to-1-remembered"', ">Used again for your next statement.</p>", ' id="bank-two"', ' id="save-to-two-part"']);
  assert.match(one!, /aria-describedby="save-to-numbered save-to-0-former save-to-0-remembered"/);
  assert.match(two!, /aria-describedby="save-to-numbered save-to-1-remembered"/);
  assert.deepEqual(describing(markup, "save-to-0-remembered"), [folioBox.key]);
  assert.deepEqual(describing(markup, "save-to-1-remembered"), [panBox.key]);
  // Nothing under the boxes speaks for all of them.
  assert.ok(markup.endsWith(`${two}</section>`), markup.slice(-300));
  assert.ok(!markup.includes("where there was one"));

  // #418: the parser can return the same folio under both names of its fund house. One box takes both, with one note.
  const statement: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas.json", "utf8"));
  const [current, former] = statement.folios;
  const balanced = current.schemes[2];
  const bond = former.schemes[0];
  statement.folios = [
    { ...current, ...folio, PAN: null, schemes: [{ ...balanced, scheme: balanced.scheme.replace("Fictiva", "Bandhan"), rta_code: "BBADR" }] },
    { ...former, ...folio, amc: "IDFC Mutual Fund", PAN: null, schemes: [{ ...bond, scheme: bond.scheme.replace("Testbridge", "IDFC"), rta: "CAMS", rta_code: "ICBRP" }] },
  ];
  assert.equal(folioKey(statement.folios[1]), folioBox.key);
  const review = renderToStaticMarkup(createElement(components.DetailedImport, detailedReview(statement, {
    accounts, allAccounts: accounts, accountChoices: { [folioBox.key]: "mf" },
  }) as unknown as Parameters<typeof components.DetailedImport>[0]));
  const saveTo = /<section aria-labelledby="([^"]+)-save-to-heading"/.exec(review);
  assert.ok(saveTo);
  const both = elementAt(review, saveTo.index);
  idsHold(both);
  assert.deepEqual(groupSelects(both), [folioBox.key]);
  assert.equal(labelFor(both, folioBox.key), "Bandhan Mutual Fund and IDFC Mutual Fund folio 123 (no PAN printed)");
  const noteId = `${saveTo[1]}-save-to-0-remembered`;
  assert.deepEqual([...both.matchAll(/<p id="([^"]+-save-to-\d+-remembered)"/g)].map(([, id]) => id), [noteId]);
  assert.deepEqual(describing(both, noteId), [folioBox.key]);
  // A name printed again in other case or spacing is said once, as first printed.
  assert.equal(components.foliosName([statement.folios[1], { ...folio, amc: " IDFC  MUTUAL FUND " } as CasFolio, statement.folios[0]]), "IDFC Mutual Fund and Bandhan Mutual Fund folio 123"); // Only the folio name is read.
});

/** Each select's id and the ids of its description, in the order the screen shows the selects. */
const selects = (markup: string) =>
  [...markup.matchAll(/<button [^>]*role="combobox"[^>]*>/g)].map(([tag]) => [tag.match(/\sid="([^"]*)"/)![1], tag.match(/\saria-describedby="([^"]*)"/)?.[1].split(" ") ?? []] as [string, string[]]);
/** The text of the one element with this id. */
const lineText = (markup: string, id: string) => {
  const found = [...markup.matchAll(new RegExp(`<\\w+[^>]*\\sid="${id}"`, "g"))];
  assert.equal(found.length, 1, `${found.length} elements with id ${id}`);
  // As `text` does: React's text separators go, and tags become spaces rather than nothing.
  return elementAt(markup, found[0].index).replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replaceAll("&#x27;", "'");
};
/** Check the visible Chosen before lines in order and that each has exactly one reader. */
const checkChosenBefore = (markup: string, expected: string[]) => {
  const ids = [...markup.matchAll(/<p id="([^"]*)"[^>]*>Chosen before/g)].map(([, id]) => id);
  assert.equal(ids.length, markup.split(">Chosen before").length - 1, "a Chosen before line without an id");
  assert.deepEqual(ids.map((id) => lineText(markup, id)), expected);
  for (const id of ids) assert.equal(describing(markup, id).length, 1, id);
};

// #412: only "Used again for your next statement." described a select whose remembered account was archived.
test("each Save to select is described by its own Chosen before lines, in the order shown, after the bank hint and the note on numbered accounts", async () => {
  const { accountLabels } = await server.ssrLoadModule("/src/lib/account-labels.ts") as typeof import("../src/lib/account-labels.ts");
  // Two accounts of one name, so the note on numbered accounts describes every select first.
  const demats = ["d1", "d2"].map((id) => ({ id, name: "Demat", currency: "INR", trackingMode: "HOLDINGS" } as Account));
  const sources = ["1", "2"].map((n) => ({ id: `folio-${n}`, kind: "folio" as const satisfies Source["kind"], label: `Folio ${n}`, title: `Fictiva Mutual Fund account (folio ${n})`, holdings: [] }));
  const [first, second] = sources.map(sourceKey);
  const holdings = renderToStaticMarkup(createElement(components.SaveTo, {
    investorName: "A. Investor", investorKey: "pan", sources, targets: demats, labels: accountLabels(demats), proposed: () => undefined, newLine: () => null,
    values: { pan: null, [first]: null, [second]: "" }, ignored: { pan: { name: "Old demat", state: "archived" }, [first]: {} },
    named: [], remembered: false, open: true, onOpen() {}, onChange() {}, partId: "save-to",
  } as unknown as Parameters<typeof components.SaveTo>[0]));
  assert.deepEqual(selects(holdings), [
    ["pan", ["save-to-numbered", "save-to-again", "save-to-remembered"]],
    [first, ["save-to-numbered", "save-to-source-0-again"]],
    [second, ["save-to-numbered"]],
  ]);
  const missing = "Chosen before: an account that's no longer available, so choose again.";
  checkChosenBefore(holdings, ["Chosen before: Old demat, which is archived in Wealthfolio, so choose again.", missing]);
  inOrder(holdings, [' id="pan"', ' id="save-to-again"', ' id="save-to-remembered"', ` id="${first}"`, ' id="save-to-source-0-again"', ` id="${second}"`]);

  // #418: a folio printed under both names of a renamed fund house has one box without a PAN, or one
  // row within its PAN's box, with both names.
  const funds = ["mf1", "mf2"].map((id) => ({ id, name: "Mutual funds", currency: "INR", trackingMode: "TRANSACTIONS" } as Account));
  const folio = { amc: "Bandhan Mutual Fund", folio: "123", schemes: [] };
  const entries = [folio, { ...folio, amc: "IDFC Mutual Fund" }];
  const own = folioKey(folio);
  assert.equal(folioKey(entries[1]), own);
  const title = "Bandhan Mutual Fund and IDFC Mutual Fund folio 123 (no PAN printed)";
  const box = { key: own, name: "A. Investor", title, pan: false, folios: entries } as unknown as FundsBox;
  // Two sections of one fund under the two names, and another fund.
  const panFolio = { amc: "Bandhan Mutual Fund", folio: "456", PAN: "ABCDE1234F", schemes: [{ isin: "INFZ90A01017" }, { isin: "INFZ90A01025" }] };
  // A differently capitalized printed name can share the key while a saved choice under the old spelling is still found.
  const panFormer = { ...panFolio, amc: "IDFC Mutual fund", schemes: [{ isin: "INFZ90A01017" }] };
  const part = folioKey(panFolio);
  assert.equal(folioKey(panFormer), part);
  const panBox = { key: "pan", name: "A. Investor", title: "A. Investor's funds", pan: true, folios: [panFolio, panFormer] } as unknown as FundsBox;
  const detailed = renderToStaticMarkup(createElement(components.SaveToDetailed, {
    boxes: [box, panBox], targets: funds, funds, labels: accountLabels(funds), proposed: () => undefined, newLine: () => null,
    values: { [own]: null, [bankKey(own)]: null, pan: "mf1", "bank-pan": null, [part]: null, [bankKey(part)]: "" },
    ignored: {
      [own]: { name: "Old funds", state: "archived" },
      [bankKey(own)]: { under: [{ name: "Bandhan Mutual Fund", choice: "Savings" }, { name: "IDFC Mutual Fund", choice: "None" }] },
      "bank-pan": {},
      [part]: { name: "Old funds", state: "hidden" },
    },
    formerNames: { [part]: "IDFC Mutual Fund", [bankKey(part)]: "IDFC Mutual Fund" },
    conflicts: new Set(), remembered: new Set(["pan"]), open: { pan: true }, onOpen() {}, onChange() {}, checks: () => null, partId: "save-to",
  } as unknown as Parameters<typeof components.SaveToDetailed>[0])).replaceAll("&#x27;", "'");
  idsHold(detailed);
  assert.deepEqual(selects(detailed), [
    [own, ["save-to-numbered", "save-to-0-again", "save-to-0-remembered"]],
    [bankKey(own), ["save-to-0-bank-hint", "save-to-numbered", "save-to-0-bank-again"]],
    ["pan", ["save-to-numbered", "save-to-1-remembered"]],
    ["bank-pan", ["save-to-1-bank-hint", "save-to-numbered", "save-to-1-bank-again"]],
    [part, ["save-to-numbered", "save-to-1-folio-0-again", "save-to-1-folio-0-former"]],
    [bankKey(part), ["save-to-1-folio-0-bank-hint", "save-to-numbered", "save-to-1-folio-0-bank-former"]],
  ]);
  // Each select's label, and each box's group's, is its own.
  assert.deepEqual(groupSelects(detailed), [own, "pan"]);
  const name = "Bandhan Mutual Fund and IDFC Mutual fund folio 456";
  assert.deepEqual(selects(detailed).map(([id]) => labelFor(detailed, id)), [
    title, `Bank account for purchases and payouts (optional) : ${title}`,
    "A. Investor's funds", "Bank account for purchases and payouts (optional) : A. Investor's funds",
    `${name} · 2 funds`, `Bank account for ${name}`,
  ]);
  const archived = "Chosen before: Old funds, which is archived in Wealthfolio, so choose again.";
  const different = "Chosen before under this fund house's names: Savings for Bandhan Mutual Fund and None for IDFC Mutual Fund, so choose again.";
  const hidden = "Chosen before: Old funds, which is hidden in Wealthfolio, so choose again.";
  const former = "Chosen before, when this fund house was IDFC Mutual Fund.";
  checkChosenBefore(detailed, [archived, different, missing, hidden, former, former]);
  // The box's lines are in it, under the select they describe.
  inOrder(boxAround(detailed, "save-to-0-again")!, [` id="${own}"`, ' id="save-to-0-again"', ' id="save-to-0-remembered"',
    ` id="${bankKey(own)}"`, ' id="save-to-0-bank-again"', ' id="save-to-0-bank-hint"']);
  assert.equal(lineText(detailed, "save-to-0-remembered"), "Used again for your next statement.");
  inOrder(detailed, [' id="bank-pan"', ' id="save-to-1-bank-again"', ' id="save-to-1-bank-hint"',
    name, ' id="save-to-1-folio-0-again"', ' id="save-to-1-folio-0-former"', ' id="save-to-1-folio-0-bank-former"', ' id="save-to-1-folio-0-bank-hint"']);
  for (const [, ids] of selects(detailed)) {
    if (ids[0].endsWith("-hint")) assert.equal(lineText(detailed, ids[0]), components.BANK_HINT);
  }
});

// #417: the warning under a bank choice that's also the funds' account wasn't in the select's description,
// and the select wasn't marked invalid.
test("a bank choice that's also the funds' account reads its own warning last and is marked invalid, and no other choice is", async () => {
  const { accountLabels } = await server.ssrLoadModule("/src/lib/account-labels.ts") as typeof import("../src/lib/account-labels.ts");
  // Two accounts of one name, so the note on numbered accounts describes every select.
  const funds = ["mf1", "mf2"].map((id) => ({ id, name: "Mutual funds", currency: "INR", trackingMode: "TRANSACTIONS" } as Account));
  // #418: both names of a renamed fund house give one box without a PAN, and one row in a PAN box.
  const folio = { amc: "Bandhan Mutual Fund", folio: "123", schemes: [] };
  const own = folioKey(folio);
  assert.equal(folioKey({ ...folio, amc: "IDFC Mutual Fund" }), own);
  const box = { key: own, name: "A. Investor", title: "Bandhan Mutual Fund and IDFC Mutual Fund folio 123 (no PAN printed)", pan: false, folios: [folio, { ...folio, amc: "IDFC Mutual Fund" }] } as unknown as FundsBox;
  const panFolio = { amc: "Bandhan Mutual Fund", folio: "456", PAN: "ABCDE1234F", schemes: [{ isin: "INFZ90A01017" }] };
  const part = folioKey(panFolio);
  assert.equal(folioKey({ ...panFolio, amc: "IDFC Mutual Fund" }), part);
  const panBox = { key: "pan", name: "B. Investor", title: "B. Investor's funds", pan: true, folios: [panFolio, { ...panFolio, amc: "IDFC Mutual Fund" }] } as unknown as FundsBox;
  // The box without a PAN puts its funds and bank transfers in one account. The PAN box's bank account
  // is another, but its folio's row takes its funds' account as its own.
  const render = (conflicts: ReadonlySet<string>) => renderToStaticMarkup(createElement(components.SaveToDetailed, {
    boxes: [box, panBox], targets: funds, funds, labels: accountLabels(funds), proposed: () => undefined, newLine: () => null,
    values: { [own]: "mf1", [bankKey(own)]: "mf1", pan: "mf1", "bank-pan": "mf2", [part]: "", [bankKey(part)]: "mf1" },
    ignored: {}, formerNames: { [bankKey(own)]: "IDFC Mutual Fund" },
    conflicts, remembered: new Set(), open: { pan: true }, onOpen() {}, onChange() {}, checks: () => null, partId: "save-to",
  } as unknown as Parameters<typeof components.SaveToDetailed>[0])).replaceAll("&#x27;", "'");
  const markup = render(new Set([bankKey(own), bankKey(part)]));
  const plain = render(new Set());
  idsHold(markup);
  idsHold(plain);
  /** Each select's aria-invalid, in the order the screen shows the selects. */
  const invalid = (markup: string) => [...markup.matchAll(/<button [^>]*role="combobox"[^>]*>/g)].map(([tag]) => tag.match(/\saria-invalid="([^"]*)"/)?.[1] ?? null);
  const warnings = ["save-to-0-bank-conflict", "save-to-1-folio-0-bank-conflict"];
  // Each rendered choice shows its own warning, with an ID of its own, which only its select reads.
  assert.deepEqual([...markup.matchAll(/<p id="([^"]*)"[^>]*>This is also the account for the funds/g)].map(([, id]) => id), warnings);
  assert.equal(markup.split("This is also the account for the funds").length - 1, warnings.length, "a warning without an id");
  for (const id of warnings) {
    assert.equal(lineText(markup, id), components.BANK_CONFLICT);
    assert.equal(describing(markup, id).length, 1, id);
  }
  // Read last, after the bank hint, the note on numbered accounts and any Chosen before line.
  assert.deepEqual(selects(markup)[1], [bankKey(own), ["save-to-0-bank-hint", "save-to-numbered", "save-to-0-bank-former", "save-to-0-bank-conflict"]]);
  // Each conflicting select adds only its own warning to the description it has without one, and is
  // marked invalid. The funds' selects and the PAN box's bank choice are neither.
  const conflicting = new Map([[1, warnings[0]], [5, warnings[1]]]);
  assert.deepEqual(selects(markup), selects(plain).map(([id, ids], i) => [id, conflicting.has(i) ? [...ids, conflicting.get(i)] : ids]));
  assert.deepEqual(selects(markup).map(([id]) => id), [own, bankKey(own), "pan", "bank-pan", part, bankKey(part)]);
  assert.deepEqual(invalid(markup), selects(markup).map((_, i) => (conflicting.has(i) ? "true" : null)));
  assert.deepEqual(selects(markup)[3], ["bank-pan", ["save-to-1-bank-hint", "save-to-numbered"]]);
  // Without a conflict there's no warning, and no select is invalid.
  assert.ok(!plain.includes("This is also the account for the funds"));
  assert.deepEqual(invalid(plain), invalid(plain).map(() => null));
  // Each warning is in its choice, under the select and any Chosen before line, above the bank hint.
  inOrder(boxAround(markup, "save-to-0-bank-conflict")!, [` id="${bankKey(own)}"`, ' id="save-to-0-bank-former"', ' id="save-to-0-bank-conflict"', ' id="save-to-0-bank-hint"']);
  inOrder(markup, [' id="bank-pan"', ' id="save-to-1-bank-hint"',
    "Bandhan Mutual Fund and IDFC Mutual Fund folio 456", ` id="${bankKey(part)}"`, ' id="save-to-1-folio-0-bank-conflict"', ' id="save-to-1-folio-0-bank-hint"']);
});

/** A search state with nothing searched yet, and searches that do nothing, for rendering a question. */
const idle = { text: "" };
const searches = { get: () => idle, retry() {}, search() {}, setText() {}, pick() {}, settle() {}, interact() {} };

// #292: an NPS scheme is searched by name, so a search that finds nothing asked to check a code it hasn't got.
test("a typed search that finds nothing says to check the name for an NPS scheme and the code for the others", () => {
  const nps = { kind: "nps" as const satisfies Source["kind"], name: "SBI Pension Fund Scheme E - Tier I", isin: null, rta: null, rtaCode: null, code: "NPS-SBI-E-I", units: "10", price: "2", value: "20", cost: null };
  const fund = { kind: "fund" as const satisfies StatementHolding["kind"], name: "Fictiva Flexi Cap Fund - Direct Plan - Growth", isin: "INFZ90A01017", rta: null, rtaCode: null, units: "10", price: "2", value: "20", cost: null };
  const holdings = { date: "2025-03-31", sources: [
    { id: "nps|1", kind: "nps" as const satisfies Source["kind"], label: "NPS", holdings: [nps] },
    { id: "folio|1", kind: "folio" as const satisfies Source["kind"], label: "Folio", holdings: [fund] },
  ] } as unknown as Holdings;
  const said = components.holdingItems(holdings).map((item, i) => {
    const search = { text: "SBI Scheme E", typed: { status: "done" as const satisfies Search["status"], text: "SBI Scheme E", results: [] } };
    const props = { item, label: item.name, units: "10 units", search, searches, base: `q${i}`, amfiOn: false, headingId: `h${i}`, action: "save", onAnswer() {} };
    const words = components.nothingFound(item, "SBI Scheme E");
    assert.ok(text("QuestionCard", props).includes(words), item.noun);
    return [item.noun, words];
  });
  assert.deepEqual(said, [
    ["NPS scheme", "Nothing found for “SBI Scheme E”. Check the name."],
    ["fund", "Nothing found for “SBI Scheme E”. Check the code."],
  ]);
});

test("controls distinguish equal holding names", () => {
  const share = (isin: string) => ({ kind: "share" as const satisfies StatementHolding["kind"], name: "Example Share", isin, rta: null, rtaCode: null, units: "10", price: "2", value: "20", cost: null });
  const first = share("INEZ90A01017");
  const holdings = { date: "2025-03-31", sources: [
    { id: "demat|1", kind: "demat" as const satisfies Source["kind"], label: "Made-up demat", holdings: [first, { ...share("INEZ90B01015"), name: "Example  Share" }] },
  ] } as unknown as Holdings;
  // Each question's controls end with the holding's name, numbered.
  const items = components.holdingItems(holdings);
  items.forEach((item, i) => {
    const label = `${item.name.replace(/\s+/g, " ")}, share ${i + 1}`;
    const props = { item, label, units: "10 shares", search: idle, searches, base: `q${i}`, amfiOn: false, headingId: `h${i}`, action: "save", onAnswer() {} };
    const markup = renderToStaticMarkup(createElement(components.QuestionCard, props as unknown as Parameters<typeof components.QuestionCard>[0])).replace(/\s+/g, " ");
    assert.ok(text("QuestionCard", props).includes(`Search by ISIN for ${label}`), label);
    for (const name of [`Search for ${label}`, `Use the price on the statement for ${label}`, `Skip this holding: ${label}`]) {
      assert.ok(markup.includes(`aria-label="${name}"`) || text("QuestionCard", props).includes(name), name);
    }
  });
  // Ready rows: each Change, Add cost and Edit names its row, numbered when names repeat.
  const fund = { symbol: "INEZ90A01017", exchangeMic: "XBOM", quoteCcy: "INR", name: "Example Share", providerId: "YAHOO" } as ChosenFund;
  const row = (i: number, cost?: ReadyRow["cost"]) => ({
    id: `a|${i}`, accountId: "a", accountName: "Demat", item: items[0], items: [items[0]], fund, by: "auto" as const satisfies ReadyRow["by"], name: "Example Share", label: `Example Share, holding ${i}`,
    units: "10 shares", cost, notes: [], touched: false, position: { key: String(i), ref: String(i), lines: [], value: "20", notes: [], include: true, order: i } as unknown as PlannedPosition,
  } as ReadyRow); // The fake row omits unused position fields.
  const handlers = {
    ids: (r: ReadyRow) => ({ change: `c${r.id}`, cost: `k${r.id}`, field: `f${r.id}` }), label: (r: ReadyRow, item: FundItem) => `${item.name} in ${r.accountName}`, nag: false, changePanel: () => null,
    onChange() {}, onCost() {}, onDraft() {}, onSaveCost() {}, onCancelCost() {},
  };
  const ready = renderToStaticMarkup(createElement(components.ReadyTable, {
    ctx: {} as AddonContext, rows: [row(1), row(2, { total: "100", from: "typed" as const satisfies NonNullable<ReadyRow["cost"]>["from"] })], date: "2025-03-31", wide: true, showAll: false, onShowAll() {}, showAllId: "all", handlers,
  } as unknown as Parameters<typeof components.ReadyTable>[0])).replace(/\s+/g, " ");
  for (const name of ["Change: Example Share, holding 1", "Change: Example Share, holding 2", "Add cost: Example Share, holding 1", "Edit: purchase cost of Example Share, holding 2"]) {
    assert.ok(ready.includes(`aria-label="${name}"`), name);
  }
  // A question's answers each name what they act on, after their visible labels, the safe one first;
  // Why am I asked? names its question.
  const ask = (n: number) => renderToStaticMarkup(createElement(components.AskCard, {
    headingId: `h${n}`, title: "Old Fund isn't on this statement", target: `Old Fund in Demat, holding ${n}`, children: "Demat holds 5.000 units of it.",
    main: { label: "Keep 5.000 units", name: `Keep 5.000 units: Old Fund in Demat, holding ${n}`, onClick() {} },
    other: { label: "Set it to zero on 31 Mar", name: `Set it to zero on 31 Mar: Old Fund in Demat, holding ${n}`, onClick() {} },
    why: { text: "Why.", open: false, onOpenChange() {} },
  })).replace(/\s+/g, " ").replaceAll("&#x27;", "'");
  for (const n of [1, 2]) {
    for (const name of [`Keep 5.000 units: Old Fund in Demat, holding ${n}`, `Set it to zero on 31 Mar: Old Fund in Demat, holding ${n}`, `Why am I asked? Old Fund isn't on this statement: Old Fund in Demat, holding ${n}`]) {
      assert.ok(ask(n).includes(`aria-label="${name}"`), name);
    }
    // Answered, Change answer's name is its line, which names the question once, with what tells
    // equal lines apart.
    const answered = renderToStaticMarkup(createElement(components.AskAnswered, {
      text: "Old Fund: 5.000 units kept in Demat", name: `Old Fund: 5.000 units kept in Demat, account ${n}`, buttonId: `answer-${n}`, onChange() {},
    }));
    assert.ok(answered.includes(`aria-label="Change answer: Old Fund: 5.000 units kept in Demat, account ${n}"`));
    assert.ok(answered.includes(">Old Fund: 5.000 units kept in Demat</span>"));
  }
  const single = renderToStaticMarkup(createElement(components.AskAnswered, { text: "Old Fund: 5.000 units kept in Demat", buttonId: "answer", onChange() {} }));
  assert.ok(single.includes(`aria-label="Change answer: Old Fund: 5.000 units kept in Demat"`));
  assert.match(ask(1), /<h4 id="h1" tabindex="-1"[^>]*>Old Fund isn't on this statement<\/h4>/);
  // Nothing is chosen yet, so neither answer looks chosen: both are outline buttons, the safe one first.
  assert.deepEqual([...ask(1).matchAll(/<button[^>]*data-variant="([^"]+)"[^>]*aria-label="([^":]+):/g)].map((m) => [m[2], m[1]]),
    [["Keep 5.000 units", "outline"], ["Set it to zero on 31 Mar", "outline"], ["Why am I asked? Old Fund isn't on this statement", "link"]]);
  // A caution is said under the buttons and tied to the other answer, which it's about.
  const cautioned = renderToStaticMarkup(createElement(components.AskCard, {
    headingId: "h3", title: "Folio 1 now goes to Funds", target: "Old Fund in Demat", children: "Demat holds 5.000 units of Old Fund that this folio added.",
    main: { label: "Keep them in Demat", name: "Keep them in Demat: Old Fund in Demat", onClick() {} },
    other: { label: "Remove them from Demat", name: "Remove them from Demat: Old Fund in Demat", onClick() {} },
    caution: "Remove them only if all of them came from this folio.",
  })).replaceAll("&#x27;", "'");
  const caution = cautioned.match(/<p id="([^"]+)"[^>]*>Remove them only if all of them came from this folio\.<\/p>/);
  assert.ok(caution);
  assert.match(cautioned, new RegExp(`aria-label="Remove them from Demat: Old Fund in Demat" aria-describedby="${caution[1]}"`));
  assert.doesNotMatch(cautioned, new RegExp(`aria-label="Keep them in Demat: Old Fund in Demat" aria-describedby=`));
});

test("ready rows in different accounts still fold until Show all, keeping rows that need attention", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: `row-${i}`, accountId: i < 4 ? "a" : "b", accountName: i < 4 ? "Demat" : "Fund folios",
    name: `Holding ${i + 1}`, label: `Holding ${i + 1}`, item: { noun: "share" as const satisfies FundItem["noun"], name: `Holding ${i + 1}` } as FundItem, items: [{ noun: "share" as const satisfies FundItem["noun"], name: `Holding ${i + 1}` } as FundItem],
    fund: { symbol: `EXAMPLE${i}`, name: `Holding ${i + 1}`, quoteCcy: "INR", providerId: "YAHOO" } as ChosenFund,
    by: "before" as const satisfies ReadyRow["by"], units: "10 shares", cost: i === 4 ? undefined : { total: "100", from: "typed" as const satisfies NonNullable<ReadyRow["cost"]>["from"] },
    notes: [], touched: i === 5, position: { value: "200", lines: [] } as unknown as PlannedPosition,
  }));
  const handlers = {
    ids: (r: ReadyRow, item = r.item) => ({ change: `c-${r.id}-${item.key ?? "first"}`, cost: `k-${r.id}`, field: `f-${r.id}` }),
    label: (r: ReadyRow, item: FundItem) => `${item.name} in ${r.accountName}`, nag: false, changePanel: () => null,
    onChange() {}, onCost() {}, onDraft() {}, onSaveCost() {}, onCancelCost() {},
  };
  const props = { ctx: {} as AddonContext, rows, date: "2025-03-31", showAll: false, onShowAll() {}, showAllId: "all", handlers };
  const shown = (extra: Partial<Parameters<typeof components.ReadyTable>[0]>) => renderToStaticMarkup(createElement(components.ReadyTable, { ...props, ...extra } as unknown as Parameters<typeof components.ReadyTable>[0]));
  const names = (markup: string) => [...markup.matchAll(/aria-label="Change: Holding (\d+)"/g)].map((match) => Number(match[1]));
  for (const wide of [true, false]) {
    const folded = shown({ wide });
    assert.deepEqual(names(folded), [1, 2, 3, 5, 6]);
    assert.ok(folded.includes("To Demat") && folded.includes("To Fund folios"));
    assert.match(text("ReadyTable", { ...props, wide }), /Show all 8 \(3 more, nothing to check\)/);
    const all = shown({ wide, showAll: true });
    assert.deepEqual(names(all), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(!all.includes("Show all"));
  }
  const direct = "Example Fund - Direct Plan - Growth";
  const regular = "Example Fund - Regular Plan - Growth";
  const merged = {
    ...rows[0], name: "Example Fund", label: "Example Fund", units: "20.000 units",
    item: { key: "direct", noun: "fund" as const satisfies FundItem["noun"], name: direct } as FundItem,
    items: [{ key: "direct", noun: "fund" as const satisfies FundItem["noun"], name: direct } as FundItem, { key: "regular", noun: "fund" as const satisfies FundItem["noun"], name: regular } as FundItem],
    fund: { ...rows[0].fund, name: direct },
    position: { value: "400", lines: [direct, regular].map((name) => ({ holding: { kind: "fund" as const satisfies StatementHolding["kind"], name } })) } as unknown as PlannedPosition,
  };
  assert.ok(text("ReadyTable", { ...props, rows: [merged], wide: true }).includes(
    "Statement: Regular · Growth. Chosen: Direct · Growth. Different plan.",
  ));
  for (const wide of [true, false]) {
    const markup = shown({ rows: [merged], wide });
    assert.ok(text("ReadyTable", { ...props, rows: [merged], wide }).includes(`On your statement: ${regular}`));
    assert.ok(markup.includes(`aria-label="Change: ${regular} in Demat"`));
    assert.ok(markup.includes('id="c-row-0-regular"'));
  }
  const noPlan = { key: "unknown", noun: "fund" as const satisfies FundItem["noun"], name: "Example Fund" } as FundItem;
  const unnamed = {
    ...merged, item: noPlan, items: [noPlan],
    fund: { ...merged.fund, symbol: "0P0000UNNAMED.BO", name: "0P0000UNNAMED.BO", providerId: "YAHOO" },
    position: { value: "400", lines: [{ holding: { kind: "fund" as const satisfies StatementHolding["kind"], name: noPlan.name } }] } as unknown as PlannedPosition,
  };
  assert.ok(text("ReadyTable", { ...props, rows: [unnamed], wide: true }).includes("Chosen listing's plan and option are unknown."));
});

test("a row with a warning or a note to check stays shown when Ready to save or Ready to import is folded", () => {
  const fund = (n: number, plan = "Direct Plan - Growth") => `Fictiva Fund ${n} - ${plan}`;
  const item = (n: number) => ({ key: `fund-${n}`, noun: "fund" as const satisfies FundItem["noun"], name: fund(n) } as FundItem);
  const names = (markup: string) => [...markup.matchAll(/aria-label="Change: Fictiva Fund (\d+)"/g)].map((match) => Number(match[1]));
  const plan = "Statement: Direct · Growth. Chosen: Regular · Growth. Different plan.";
  const option = "Statement: Direct · Growth. Chosen: Direct · IDCW. Different option.";
  const currency = "The statement's prices and amounts are in rupees, but this asset is quoted in USD. Check that it's the right listing.";
  const listed = { quoteCcy: "INR", providerId: "AMFI" };
  // Seven funds with printed costs, none changed in this review; the fifth is each case in turn.
  const fifth = {
    plan: { fund: { ...listed, symbol: "100004", name: fund(5, "Regular Plan - Growth") } as ChosenFund, says: plan },
    option: { fund: { ...listed, symbol: "100004", name: fund(5, "Direct Plan - IDCW") } as ChosenFund, says: option },
    "unknown plan and option": {
      fund: { ...listed, symbol: "0P0000UNNAMED.BO", name: "0P0000UNNAMED.BO", providerId: "YAHOO" } as ChosenFund,
      says: "Chosen listing's plan and option are unknown.",
    },
    currency: { fund: { symbol: "EXAMPLE5.L", name: fund(5), quoteCcy: "USD", providerId: "YAHOO" } as ChosenFund, says: currency },
  };

  const readyHandlers = {
    ids: (r: ReadyRow, it = r.item) => ({ change: `c-${r.id}-${it.key}`, cost: `k-${r.id}`, field: `f-${r.id}` }),
    label: (r: ReadyRow, it: FundItem) => it.name, nag: false, changePanel: () => null,
    onChange() {}, onCost() {}, onDraft() {}, onSaveCost() {}, onCancelCost() {},
  };
  const readyRows = (change: Partial<ReadyRow> = {}) => Array.from({ length: 7 }, (_, i) => ({
    id: `a|${i}`, accountId: "a", accountName: "Fund folios", name: `Fictiva Fund ${i + 1}`, label: `Fictiva Fund ${i + 1}`,
    item: item(i + 1), items: [item(i + 1)], fund: { ...listed, symbol: `10000${i}`, name: fund(i + 1) } as ChosenFund,
    by: "before" as const satisfies ReadyRow["by"], units: "10.000 units", cost: { total: "1000", from: "statement" as const satisfies NonNullable<ReadyRow["cost"]>["from"] }, notes: [], touched: false,
    position: { value: "2000", lines: [{ holding: { kind: "fund" as const satisfies StatementHolding["kind"], name: fund(i + 1) } }] } as unknown as PlannedPosition,
    ...(i === 4 && change),
  }));
  const statementPriced = components.statementAsset({ kind: "fund" as const satisfies StatementHolding["kind"], isin: "INF000000005", name: fund(5) } as unknown as StatementHolding)!; // Only these fields are read.
  const readyCases = {
    ...fifth,
    "a cost for only some lines": {
      cost: { total: "1000", from: "wealthfolio" as const satisfies NonNullable<ReadyRow["cost"]>["from"] },
      notes: ["The statement prints a cost for only some of its lines for this holding."],
      says: "The statement prints a cost for only some of its lines for this holding.",
    },
    "no statement price": {
      fund: statementPriced,
      notes: ["Priced by hand, but the statement prints no price for it. Enter its price for this date on its asset page after saving."],
      says: "Enter its price for this date on its asset page after saving.",
    },
    "a price saved and another account holding it": {
      fund: statementPriced,
      notes: [`Priced by hand: saving ${components.SAVES_PRICE}`, "Other funds also holds it."],
      says: "Other funds also holds it.",
    },
  };
  for (const wide of [true, false]) {
    const props = { ctx: {} as AddonContext, date: "2025-03-31", wide, showAll: false, onShowAll() {}, showAllId: "all", handlers: readyHandlers };
    for (const [name, { says, ...change }] of Object.entries(readyCases)) {
      const shown = { ...props, rows: readyRows(change) };
      assert.deepEqual(names(renderToStaticMarkup(createElement(components.ReadyTable, shown as unknown as Parameters<typeof components.ReadyTable>[0]))), [1, 2, 3, 5], name);
      const words = text("ReadyTable", shown);
      assert.ok(words.includes(says), `${name}: ${words}`);
      assert.match(words, /Show all 7 \(3 more, nothing to check\)/, name);
    }
    // Saving the statement's price as the holding's price is what saving does: nothing to check.
    for (const action of ["saving", "importing this row"]) {
      const saves = { ...props, rows: readyRows({ fund: statementPriced, notes: [`Priced by hand: ${action} ${components.SAVES_PRICE}`] }) };
      assert.deepEqual(names(renderToStaticMarkup(createElement(components.ReadyTable, saves as unknown as Parameters<typeof components.ReadyTable>[0]))), [1, 2, 3], action);
      assert.match(text("ReadyTable", saves), /Show all 7 \(4 more, nothing to check\)/, action);
    }
    assert.deepEqual(names(renderToStaticMarkup(createElement(components.ReadyTable, { ...props, rows: readyRows() } as unknown as Parameters<typeof components.ReadyTable>[0]))), [1, 2, 3]);
  }

  const fundRows = (change: Partial<FundRow> = {}) => Array.from({ length: 7 }, (_, i) => ({
    id: `mf|${i}`, group: { sent: 2, before: 0 } as FundGroup, groupTitle: "A. Investor → Mutual funds",
    item: item(i + 1), items: [item(i + 1)], fund: { ...listed, symbol: `10000${i}`, name: fund(i + 1) } as ChosenFund,
    by: "before" as const satisfies ReadyRow["by"], name: `Fictiva Fund ${i + 1}`, label: `Fictiva Fund ${i + 1}`, unitsAfter: "10.000", touched: false,
    ...(i === 4 && change),
  }));
  const fundHandlers = { ids: (r: FundRow, it = r.item) => ({ change: `c-${r.id}-${it.key}` }), label: (r: FundRow, it: FundItem) => it.name, nag: false, onChange() {}, changePanel: () => null };
  for (const wide of [true, false]) {
    const props = { ctx: {} as AddonContext, wide, showAll: false, onShowAll() {}, showAllId: "all", handlers: fundHandlers };
    for (const [name, { says, ...change }] of Object.entries(fifth)) {
      const shown = { ...props, rows: fundRows(change) };
      assert.deepEqual(names(renderToStaticMarkup(createElement(components.FundsReadyTable, shown as unknown as Parameters<typeof components.FundsReadyTable>[0]))), [1, 2, 3, 5], name);
      const words = text("FundsReadyTable", shown);
      assert.ok(words.includes(says), `${name}: ${words}`);
      assert.match(words, /Show all 7 \(3 more, nothing to check\)/, name);
    }
    assert.deepEqual(names(renderToStaticMarkup(createElement(components.FundsReadyTable, { ...props, rows: fundRows() } as unknown as Parameters<typeof components.FundsReadyTable>[0]))), [1, 2, 3]);
  }
});

test("rows left out so that units aren't counted twice say why, each with its Change", () => {
  const shown = text("NotIncluded", {
    tracked: [], counted: [], skipped: [], unsaved: [], lines: [], open: {}, setOpen() {}, onSaveBoth() {}, onDontSave() {}, onReview() {}, partId: "n",
    defaulted: [
      { key: "a", name: "Example Fund", notes: ["Demat keeps Example Fund (OLD) for now, by your answer above."], change: createElement("button", null, "Change") },
      { key: "b", name: "Other Fund", notes: [], change: createElement("button", null, "Change"), panel: createElement("div", null, "Change panel") },
    ],
  });
  assert.ok(shown.includes("Left out, so units aren't counted twice (2) Example Fund Change Demat keeps Example Fund (OLD) for now, by your answer above. Other Fund Change Change panel"));
});

test("the read-only snapshot keeps an existing cost's currency while statement costs stay in rupees", () => {
  const prior = (ref: string, cost: string | null) => ({ assetId: ref, symbol: ref, ref, name: ref, units: "10", cost, currency: "USD" });
  const kept = { key: "kept", ref: "kept", name: "Kept dollar fund", include: true, lines: [], notes: [], existing: prior("kept", "100") };
  const statement = (key: string, include: boolean, cost: string | null) => ({
    key, ref: key, name: key, include, notes: [], units: "20", value: "300", cost: { total: "200", from: "statement" as const satisfies NonNullable<ReadyRow["cost"]>["from"] },
    lines: [{ source: { label: "Example folio" }, holding: { name: key } }], existing: prior(key, cost),
  });
  const shown = text("SnapshotTable", {
    plan: { date: "2025-03-31", positions: [kept, statement("excluded", false, "75"), statement("included", true, "50")], existing: { date: "2025-02-28", cash: {} } } as unknown as AccountPlan,
    choices: { flipped: new Set(), costs: new Map() }, account: "Example account",
  });
  assert.ok(shown.includes("USD 100"), shown);
  assert.ok(shown.includes("USD 75"), shown);
  assert.ok(shown.includes("₹200"), shown);
  assert.ok(!shown.includes("₹100") && !shown.includes("₹75"), shown);
});

test("the read-only snapshot shows the statement's value only beside its units, when they're saved", () => {
  // Demat holds 1,500 units; the statement lists 1,600, left out because Mutual funds tracks them from transactions.
  const existing = { assetId: "flexi", symbol: "INFZ90K01FC8", ref: "INFZ90K01FC8@XBOM", name: "Fictiva Flexi Cap Fund", units: "1500", cost: null, currency: "INR" };
  const row = {
    key: "flexi", ref: existing.ref, name: existing.name, include: false, notes: [], units: "1600", value: "320000",
    lines: [{ source: { label: "Folio 7712045" }, holding: { kind: "fund" as const satisfies StatementHolding["kind"], name: existing.name } }], existing,
  };
  type SnapshotRow = Omit<typeof row, "existing" | "lines"> & {
    existing?: typeof row.existing;
    lines: readonly (typeof row.lines)[number][];
    misread?: readonly (typeof row.lines)[number][];
    removable?: readonly Partial<Source>[];
    replacedBy?: PlannedPosition["replacedBy"];
  };
  const shown = (choices?: Partial<Choices>, position: SnapshotRow = row) => text("SnapshotTable", {
    plan: { date: "2025-03-31", positions: [position], existing: { date: "2025-02-28", cash: {} } } as unknown as AccountPlan, choices: { flipped: new Set(), costs: new Map(), ...choices }, account: "Demat",
  });
  const left = shown();
  assert.ok(left.includes(" Fictiva Flexi Cap Fund Folio 7712045 1,500.000 Unknown Left out "), left);
  assert.ok(!left.includes("₹3,20,000"), left);
  // Included after all: the statement's units and their value.
  assert.ok(shown({ flipped: new Set(["flexi"]) }).includes(" 1,500.000 → 1,600.000 ₹3,20,000 "));
  assert.ok(shown({}, { ...row, existing: undefined, include: true }).includes(" ₹3,20,000 Unknown New "));
  for (const [more, choices, badge] of [
    [{ misread: row.lines }, {}, "Kept"],
    [{ misread: row.lines, lines: [], include: true }, {}, "Kept"],
    [{ misread: row.lines, existing: undefined }, {}, "Left out"],
    [{ lines: [], include: true }, {}, "Kept"],
    [{ lines: [], include: false }, {}, "Removed"],
    [{ lines: [], include: false, replacedBy: "other" }, {}, "Replaced"],
    [{ removable: [{}] }, {}, "Needs an answer"],
    [{ removable: [{}] }, { keep: new Map([[row.key, false]]) }, "Removed"],
  ] as const) {
    const result = shown(choices, { ...row, ...more });
    assert.ok(result.includes(` ${badge} `), result);
    assert.ok(!result.includes("₹3,20,000"), result);
  }
  // Shares are counted as printed.
  const share = { ...row, include: true, units: "120", value: "24000", lines: [{ ...row.lines[0], holding: { kind: "share" as const satisfies StatementHolding["kind"], name: "Fictiva Industries Ltd" } }], existing: { ...existing, units: "100" } };
  const shares = text("SnapshotTable", { plan: { date: "2025-03-31", positions: [share], existing: { date: "2025-02-28", cash: {} } } as unknown as AccountPlan, choices: { flipped: new Set(), costs: new Map() }, account: "Demat" });
  assert.ok(shares.includes(" 100 → 120 ₹24,000 "), shares);
});

test("a question whose units are unknown, as a line of it may have been misread, gives none", () => {
  const holdings = { date: "2025-03-31", sources: [{
    id: "folio|1", kind: "folio" as const satisfies Source["kind"], label: "Folio 7712045", holdings: [],
    misread: [{ kind: "fund" as const satisfies StatementHolding["kind"], name: "Fictiva Liquid Fund - Direct Plan - Growth", isin: "INFZ90K01LQ6", rta: null, rtaCode: null, units: "1000", price: "0", value: "25000", cost: null }],
  }] } as unknown as Holdings;
  const [item] = components.holdingItems(holdings);
  const where = "a line may have been misread, so the import leaves its holding as it is, or doesn't add one";
  const card = text("QuestionCard", { item, label: item.name, where, search: idle, searches, base: "q", amfiOn: false, headingId: "h", action: "save", onAnswer() {} });
  assert.ok(card.includes(`On your statement: Fictiva Liquid Fund - Direct Plan - Growth · Direct plan · Growth · ${where} `), card);
  assert.ok(!card.includes("units"), card);
});

test("the read-only snapshot's name reads naturally for an account named for its holdings", () => {
  const markup = renderToStaticMarkup(createElement(components.SnapshotTable, {
    plan: { date: "2026-03-31", positions: [], existing: { date: "2026-02-28", cash: {} } } as unknown as AccountPlan,
    choices: { flipped: new Set(), costs: new Map() }, account: "CDSL holdings",
  } as unknown as Parameters<typeof components.SnapshotTable>[0]));
  assert.ok(markup.includes('aria-label="Holdings in CDSL holdings on 31 Mar 2026 after saving"'), markup);
  assert.ok(!markup.includes("holdings&#x27;s"), markup);
});

test("an account's holdings that weren't saved are named without a possessive", () => {
  const { accountWords } = components;
  const outcome = { key: "a", name: "CDSL holdings", date: "2026-03-31", holdings: 3, state: "failed" as const satisfies AccountOutcome["state"] } as AccountOutcome; // The fake omits isNew, which the words don't read.
  assert.equal(accountWords(outcome), "3 holdings in CDSL holdings on 31 Mar weren't saved.");
  assert.equal(accountWords({ ...outcome, holdings: 1 }), "1 holding in CDSL holdings on 31 Mar wasn't saved.");
});

test("tracked fund actions distinguish equal names and comparison links name each account separately", () => {
  for (const names of [["First funds", "Second funds"], ["Funds, account 1", "Funds, account 2"]]) {
    const accounts = names.map((name, i) => ({ id: `a${i}`, name }));
    const group = names.join(", ");
    const funds = [1, 2].map((n) => ({
      key: `fund${n}`, name: "Example Fund", label: `Example Fund, fund ${n}`, units: "20.000 units", canSave: true, included: false,
      comparison: n === 1 ? { kind: "differ", theirs: "9.000 units", ours: "20.000", accountName: group, accounts } : { kind: "match" },
    }));
    const props = {
      tracked: [{ accounts: group, funds }], counted: [], skipped: [], unsaved: [], defaulted: [], lines: [],
      open: { [`show:${group}`]: true }, setOpen() {}, onSaveBoth() {}, onDontSave() {}, onReview() {}, partId: "not-included",
    };
    const markup = renderToStaticMarkup(createElement(components.NotIncluded, props as unknown as Parameters<typeof components.NotIncluded>[0]));
    for (const n of [1, 2]) assert.ok(markup.includes(`aria-label="Save in both accounts: Example Fund, fund ${n}"`));
    const shown = text("NotIncluded", props);
    for (const name of names) {
      assert.ok(shown.includes(`Review its transactions in ${name}`), shown);
    }
    assert.ok(!shown.includes(`Review its transactions in ${group}`), shown);
    const counted = renderToStaticMarkup(createElement(components.NotIncluded, {
      ...props, tracked: [], counted: funds.map(({ key, name, label }) => ({ key, name, label })),
    } as unknown as Parameters<typeof components.NotIncluded>[0])).replaceAll("&#x27;", "'");
    for (const n of [1, 2]) assert.ok(counted.includes(`aria-label="Don't save it here: Example Fund, fund ${n}"`));
  }
});

test("tracked funds that match this statement say so: it, both, all of them, or how many", () => {
  const shown = (kinds: readonly ("match" | "differ")[]) => text("NotIncluded", {
    tracked: [{
      accounts: "Mutual funds",
      funds: kinds.map((kind, i: number) => ({
        key: `fund${i}`, name: `Example Fund ${i}`, label: `Example Fund ${i}`, units: "20.000 units", canSave: true, included: false,
        comparison: kind === "match"
          ? { kind }
          : { kind: "differ", theirs: "9.000 units", ours: "20.000", accountName: "Mutual funds", accounts: [{ id: "mf", name: "Mutual funds" }] },
      })),
    }],
    counted: [], skipped: [], unsaved: [], defaulted: [], lines: [], open: {}, setOpen() {}, onSaveBoth() {}, onDontSave() {}, onReview() {}, partId: "not-included",
  });
  for (const [kinds, words] of [
    [["match"], "It matches"],
    [["match", "match"], "Both match"],
    [["match", "match", "match"], "All 3 match"],
    [["match", "differ"], "1 matches"],
    [["match", "match", "differ"], "2 match"],
  ] as const) {
    const line = shown(kinds);
    assert.ok(line.includes(` ✓ ${words} this statement. `), line);
  }
});

test("separately compared funds keep their accounts' global labels in headings and links", () => {
  const groups = [2, 1].map((n) => {
    const name = `Funds, account ${n}`;
    return {
      accounts: name,
      funds: [{
        key: `fund${n}`, name: `Example Fund ${n}`, label: `Example Fund ${n}`, units: "20.000 units", canSave: true, included: false,
        comparison: { kind: "differ", theirs: "10.000 units", ours: "20.000", accountName: name, accounts: [{ id: `a${n}`, name }] },
      }],
    };
  });
  const shown = text("NotIncluded", {
    tracked: groups, counted: [], skipped: [], unsaved: [], defaulted: [], lines: [], open: {},
    setOpen() {}, onSaveBoth() {}, onDontSave() {}, onReview() {}, partId: "not-included",
  });
  for (const n of [1, 2]) {
    assert.ok(shown.includes(`Already tracked in Funds, account ${n} (1)`), shown);
    assert.ok(shown.includes(`Review its transactions in Funds, account ${n}`), shown);
  }
});

/** The detailed import's result, with made-up outcomes: unless said, the bank entries chosen are those of its links. */
const importResult = (props: Props<"ImportResult">) => text("ImportResult", {
  imported: ((props.outcomes ?? []) as Pick<ImportOutcome, "imported">[]).reduce((n, a) => n + a.imported, 0),
  chosen: (props.links as unknown[] | undefined)?.length ?? 0,
  result: { activities: [], summary: { success: true, total: 0, imported: 0, duplicates: 0, assetsCreated: 0 } },
  sent: [], total: 1, outcomes: [], closing: undefined, links: [], transactions: [], fundName: (t: PlannedTransaction) => t.transaction.scheme, place: () => "",
  unitsFund: (f: FundUnits) => ({ key: f.asset.symbol, name: f.schemes[0].scheme, label: f.schemes[0].scheme }), accountName: () => "the bank account", base: "r",
  onRetryAccount() {}, onRetryLink() {}, onCheckAgain() {}, onOpenAccount() {}, ...props,
});
const outcome = (fields: Partial<ImportOutcome>) => ({ key: "k", name: "Mutual funds", isNew: false, imported: 0, waiting: 0, state: "imported" as const satisfies ImportOutcome["state"], ...fields });

test("the import result counts transactions, each account's, the funds added and the bank entries linked", () => {
  const link = (id: string) => ({ transaction: {}, bankRow: { id }, facts: {}, changes: [], warnings: [] });
  const one = importResult({
    result: { activities: [], summary: { success: true, total: 1, imported: 1, duplicates: 0, assetsCreated: 1 } },
    outcomes: [outcome({ imported: 1 })], links: [link("bank-1")],
  });
  assert.match(one, /^ 1 transaction imported ✓ 1 transaction imported into Mutual funds Wealthfolio added 1 fund\. /);
  assert.match(one, / ✓ Linked the bank entry you chose with its transaction\. /);
  const two = importResult({
    result: { activities: [], summary: { success: true, total: 2, imported: 2, duplicates: 0, assetsCreated: 2 } },
    total: 2, outcomes: [outcome({ imported: 2, isNew: true })], links: [link("bank-1"), link("bank-2")],
  });
  assert.match(two, /^ 2 transactions imported ✓ 2 transactions imported into Mutual funds \(new\) Wealthfolio added 2 funds\. /);
  assert.match(two, / ✓ Linked both bank entries you chose with their transactions\. /);
  const three = importResult({ total: 3, outcomes: [outcome({ imported: 3 })], links: [link("bank-1"), link("bank-2"), link("bank-3")] });
  assert.match(three, / ✓ Linked all 3 bank entries you chose with their transactions\./);
  // An entry whose trade Wealthfolio refused before linking has no link, but was chosen.
  const refused = importResult({ total: 2, outcomes: [outcome({ imported: 1 })], links: [link("bank-1")], chosen: 2 });
  assert.match(refused, / ✓ Linked 1 of 2 bank entries you chose with their transactions\./);
  // With none linked, there's no line to say so.
  assert.ok(!importResult({ total: 2, outcomes: [outcome({ imported: 1 })], chosen: 2 }).includes("Linked"));
});

test("the import result says per account what wasn't imported, each with Try again", () => {
  const partial = importResult({
    total: 47,
    outcomes: [
      outcome({ key: "a", imported: 6 }),
      outcome({ key: "b", name: "Mutual funds (B. Investor)", isNew: true, who: "B. Investor's", waiting: 41, state: "not-created" as const satisfies ImportOutcome["state"] }),
    ],
  });
  assert.equal(partial.trim(), "6 of 47 transactions imported ✓ 6 transactions imported into Mutual funds " +
    "✗ Mutual funds (B. Investor) couldn't be created, so B. Investor's 41 transactions weren't imported. Try again : Mutual funds (B. Investor)");
  const failed = importResult({ total: 1, outcomes: [outcome({ waiting: 1, state: "failed" as const satisfies ImportOutcome["state"] })] });
  assert.equal(failed.trim(), "No transactions were imported ✗ 1 transaction for Mutual funds wasn't imported. Try again : Mutual funds");
  const some = importResult({ total: 5, outcomes: [outcome({ imported: 3, waiting: 2, state: "failed" as const satisfies ImportOutcome["state"] })] });
  assert.match(some, /^ 3 of 5 transactions imported ✗ 2 of 5 transactions for Mutual funds weren't imported\. Try again /);
  const rejected = importResult({ total: 1, outcomes: [outcome({})] });
  assert.match(rejected, / ✗ None of the transactions for Mutual funds were imported; the rows below say why\. $/);
});

test("rejected rows explain that their whole transactions stayed out", () => {
  const shown = importResult({ result: { activities: [{ lineNumber: 1, date: "2025-03-31", activityType: "BUY" as const satisfies ActivityType, errors: { general: ["Made-up refusal."] } }], summary: {} } });
  assert.match(shown, /Wealthfolio rejected rows These transactions weren't imported\. The rows below say why:/);
  assert.doesNotMatch(shown, /may now lack their purchase, sale or cash/);
  // A row of no reviewed transaction, which isn't expected, still says what, when and where.
  assert.match(shown, / Purchase on 31 Mar 2025, in the bank account: Made-up refusal\. /);
});

/**
 * Made-up reviewed transactions of Fictiva Liquid Fund for the result's rejected and skipped rows:
 * two equal purchases in folio 111, an equal one in folio 222, each with its transfer from Savings, a
 * reinvested dividend, and a gift from folio 111 to B. Investor's folio 333 in another account.
 */
function rowsFixture() {
  let line = 0;
  const row = (activityType: ActivityType, accountId: string, fields: Partial<ActivityImport> = {}) => ({ lineNumber: ++line, activityType, accountId, date: "2023-05-05", ...fields } as ActivityImport); // Fake import flags are unused.
  const transaction = (folio: string, rows: ActivityImport[], statement: Pick<CasTransaction, "date" | "type" | "amount">, extra: Partial<MappedTransaction> = {}): PlannedTransaction => ({
    transaction: { folio, scheme: "Fictiva Liquid Fund - Direct Plan - Growth", rows: [statement], activity: rows[0], cash: rows[1], bank: rows[2], ...extra },
    rows: [...rows, extra.receiving?.activity].filter(Boolean).map((activity) => ({ activity, errors: [], warnings: [], flagged: false })),
    status: "new" as const satisfies Status,
  } as unknown as PlannedTransaction); // These reviewed transactions omit unused fields.
  const purchase = (folio: string) => transaction(folio, [
    row("BUY", "mf", { symbol: "INFZ90K01LQ6", amount: "24998.75" }), row("TRANSFER_IN", "mf", { amount: "25000" }), row("TRANSFER_OUT", "bank", { amount: "25000" }),
  ], { date: "2023-05-05", type: "PURCHASE" as const satisfies TransactionType, amount: "24998.75" });
  const [first, second, other] = [purchase("111"), purchase("111"), purchase("222")];
  const dividend = transaction("111", [row("DIVIDEND", "mf", { subtype: "DRIP", amount: "1234.5", date: "2023-12-28" })],
    { date: "2023-12-28", type: "DIVIDEND_REINVEST" as const satisfies TransactionType, amount: "1234.50" });
  const giving = row("TRANSFER_OUT", "mf", { quantity: "10", date: "2024-06-03" });
  const gift = transaction("111", [giving], { date: "2024-06-03", type: "GIFT_OUT" as const satisfies TransactionType, amount: "-500" },
    { receiving: { folio: "333", scheme: "Fictiva Liquid Fund - Direct Plan - Growth", rows: [], activity: row("TRANSFER_IN", "mf-b", { quantity: "10", date: "2024-06-03" }) } });
  // A merger: the old fund's conversion out, and the new fund's conversion in, its own scheme.
  const merger = transaction("111", [row("ADJUSTMENT", "mf", { subtype: "CONVERSION_OUT", date: "2024-07-01" })],
    { date: "2024-07-01", type: "SWITCH_OUT_MERGER" as const satisfies TransactionType, amount: "-10000" },
    { scheme: "Fictiva Old Fund - Direct Plan - Growth", arriving: { scheme: "Fictiva New Fund - Direct Plan - Growth", rows: [{ date: "2024-07-01", type: "SWITCH_IN_MERGER" as const satisfies TransactionType, amount: "10000" } as unknown as CasTransaction], activity: row("ADJUSTMENT", "mf", { subtype: "CONVERSION_IN", date: "2024-07-01" }) } });
  merger.rows.push({ activity: merger.transaction.arriving!.activity, errors: [], warnings: [], flagged: false });
  const transactions = [first, second, other, dividend, gift, merger];
  // As the Review screen names them: equal purchases by their place in their folio, and with their
  // folio, as the fund has an equal one in another.
  const places = new Map<PlannedTransaction, string>([[first, " (1 of 2)"], [second, " (2 of 2)"]]);
  const props = {
    transactions,
    fundName: (t: PlannedTransaction) => (t.transaction.rows[0].type === "PURCHASE" ? `Fictiva Liquid Fund, folio ${t.transaction.folio}` : t.transaction.scheme.split(" - ")[0]),
    place: (t: PlannedTransaction) => places.get(t) ?? "",
    accountName: (id: string) => ({ mf: "Mutual funds", "mf-b": "Mutual funds (B. Investor)", bank: "Savings" } as Record<string, string>)[id] ?? "?",
  };
  return { first, second, other, dividend, gift, merger, props };
}
/** What Wealthfolio answered for a row, with these errors. */
const answer = (activity: ActivityImport, errors?: ActivityImport["errors"]) => ({ ...activity, isValid: !errors, ...(errors && { errors }) });
const ANOTHER = "Another row of this transaction was rejected, so none of it was imported.";

test("rejected rows name their transaction as a bank entry's line does, a line each, with each row's account and reasons", () => {
  const { first, other, dividend, gift, props } = rowsFixture();
  const rowsOf = (t: PlannedTransaction) => t.rows.map((r) => r.activity);
  const [buy, cash, bank] = rowsOf(first);
  const [, , otherBank] = rowsOf(other);
  const activities = [
    answer(buy, { symbol: ["The fund could not be created"] }), answer(cash, { general: [ANOTHER] }), answer(bank, { general: [ANOTHER] }),
    ...rowsOf(other).map((r) => answer(r, r === otherBank ? { general: ["Made-up bank refusal."], amount: ["Made-up amount refusal."] } : { general: [ANOTHER] })),
    answer(rowsOf(dividend)[0], { symbol: ["The fund could not be created"] }),
    answer(rowsOf(gift)[0], { general: [ANOTHER] }), answer(rowsOf(gift)[1], { symbol: ["Made-up recipient refusal."] }),
  ];
  const lines = components.rowsLines(activities, props.transactions, props.fundName, props.place, props.accountName, components.rejection);
  assert.deepEqual(lines.map(({ text, rows }) => [text, rows]), [
    ["Purchase (1 of 2) of Fictiva Liquid Fund, folio 111 on 5 May 2023, ₹24,998.75:", [
      "The purchase in Mutual funds: The fund could not be created",
      `The transfer into Mutual funds and the transfer out of Savings: ${ANOTHER}`,
    ]],
    ["Purchase of Fictiva Liquid Fund, folio 222 on 5 May 2023, ₹24,998.75:", [
      `The purchase in Mutual funds and the transfer into Mutual funds: ${ANOTHER}`,
      "The transfer out of Savings: Made-up bank refusal. Made-up amount refusal.",
    ]],
    // One row, or one reason for all of them: one line.
    ["Reinvested dividend of Fictiva Liquid Fund on 28 Dec 2023, ₹1,234.50, in Mutual funds: The fund could not be created", []],
    // A gift between two accounts: each side in its own account.
    ["Transfer out of Fictiva Liquid Fund on 3 Jun 2024, ₹500:", [
      `The transfer out of Mutual funds: ${ANOTHER}`,
      "The transfer into Mutual funds (B. Investor): Made-up recipient refusal.",
    ]],
  ]);
  // A merger's two rows name their funds, as the Review screen does.
  const fixture = rowsFixture();
  const [out, into] = rowsOf(fixture.merger);
  const conversion = components.rowsLines([answer(out, { general: [ANOTHER] }), answer(into, { symbol: ["Made-up new fund refusal."] })],
    fixture.props.transactions, fixture.props.fundName, fixture.props.place, fixture.props.accountName, components.rejection);
  assert.deepEqual(conversion.map(({ text, rows }) => [text, rows]), [["Fund conversion out of Fictiva Old Fund on 1 Jul 2024, ₹10,000:", [
    `The fund conversion out of Fictiva Old Fund in Mutual funds: ${ANOTHER}`,
    "The fund conversion into Fictiva New Fund in Mutual funds: Made-up new fund refusal.",
  ]]]);
  // One reason for every row: one line, naming each row.
  const same = components.rowsLines(rowsOf(first).map((r) => answer(r, { general: ["Made-up refusal."] })),
    props.transactions, props.fundName, props.place, props.accountName, components.rejection);
  assert.deepEqual(same.map(({ text, rows }) => [text, rows]), [[
    "Purchase (1 of 2) of Fictiva Liquid Fund, folio 111 on 5 May 2023, ₹24,998.75, the purchase in Mutual funds, the transfer into Mutual funds and the transfer out of Savings: Made-up refusal.", [],
  ]]);
  // As shown: each transaction a list item, its rows a list under it.
  const html = renderToStaticMarkup(createElement(components.ImportResult, {
    ...props, result: { activities, summary: { success: false } }, sent: [], total: 5, imported: 0, outcomes: [], closing: undefined, links: [], chosen: 0,
    unitsFund: () => ({}), base: "r", onRetryAccount() {}, onRetryLink() {}, onCheckAgain() {}, onOpenAccount() {},
  } as unknown as Parameters<typeof components.ImportResult>[0])).replaceAll("&#x27;", "'");
  assert.ok(html.includes("<li>Purchase (1 of 2) of Fictiva Liquid Fund, folio 111 on 5 May 2023, ₹24,998.75:<ul class=\"list-disc ps-4\"><li>The purchase in Mutual funds: The fund could not be created</li>"), html);
  assert.ok(!/2023-05-05|24998|INFZ90K01LQ6|Direct Plan/.test(html), html);
});

test("skipped rows name their transaction, its amount, and each row skipped with its account", () => {
  const { first, second, other, props } = rowsFixture();
  const [buy, cash] = first.rows.map((r) => r.activity);
  const [, secondCash, secondBank] = second.rows.map((r) => r.activity);
  const [otherBuy] = other.rows.map((r) => r.activity);
  const skipped = (a: ActivityImport) => ({ ...a, isValid: true, duplicateOfId: "existing" });
  const shown = importResult({
    ...props,
    result: { activities: [skipped(buy), skipped(cash), skipped(secondCash), skipped(secondBank), skipped(otherBuy)], summary: { success: true } },
  });
  assert.ok(shown.includes(" Wealthfolio skipped rows the preview didn't expect Their transactions may now lack their purchase, sale or cash. Check these in Wealthfolio: " +
    "Purchase (1 of 2) of Fictiva Liquid Fund, folio 111 on 5 May 2023, ₹24,998.75: the purchase in Mutual funds and the transfer into Mutual funds " +
    "Purchase (2 of 2) of Fictiva Liquid Fund, folio 111 on 5 May 2023, ₹24,998.75: the transfer into Mutual funds and the transfer out of Savings " +
    "Purchase of Fictiva Liquid Fund, folio 222 on 5 May 2023, ₹24,998.75, in Mutual funds "), shown);
  // A row imported anyway, by the user's answer, isn't a surprise.
  const forced = importResult({ ...props, sent: [{ ...otherBuy, forceImport: true }], result: { activities: [skipped(otherBuy)], summary: { success: true } } });
  assert.doesNotMatch(forced, /Wealthfolio skipped rows/);
});

test("the import result's units check: couldn't run, every fund matching, or units that differ", () => {
  assert.match(importResult({ closing: "failed" }), / Saved, but the units couldn't be checked in Wealthfolio\. Check again : the units in Wealthfolio $/);
  const fund = (scheme: string, statement: string, held: string | undefined, accountId = "account-1") => ({
    accountId, asset: { symbol: scheme }, schemes: [{ scheme }], statement: dec(statement), held: held === undefined ? undefined : dec(held),
  });
  const accountName = (id: string) => (id === "account-1" ? "Mutual funds" : "?");
  assert.match(importResult({ closing: [fund("A", "10", "10")], accountName }), / ✓ Checked in Wealthfolio: units match the statement for the fund\. $/);
  assert.match(importResult({ closing: [fund("A", "10", "10"), fund("B", "5", "5")], accountName }), / ✓ Checked in Wealthfolio: units match the statement for both funds\. $/);
  assert.match(importResult({ closing: [fund("A", "10", "10"), fund("B", "5", "5"), fund("C", "3", "3")], accountName }),
    / ✓ Checked in Wealthfolio: units match the statement for all 3 funds\. $/);
  // Every fund checked differs: the fund, both funds or all of them; some do: how many of how many.
  for (const [closing, words] of [
    [[fund("A", "10", "9")], "the fund"],
    [[fund("A", "10", "9"), fund("B", "5", "4")], "both funds"],
    [[fund("A", "10", "9"), fund("B", "5", "4"), fund("C", "3", undefined)], "all 3 funds"],
    [[fund("A", "10", "10"), fund("B", "5", "4")], "1 of 2 funds"],
  ] as const) {
    const sentence = `Checked in Wealthfolio: units differ for ${words}.`;
    assert.ok(importResult({ closing, accountName }).includes(` ${sentence} `), words);
  }
  const differ = importResult({ closing: [fund("A", "10", "10"), fund("B", "1234.5", "1224.5"), fund("C", "3", undefined)], accountName });
  assert.ok(differ.includes(" Checked in Wealthfolio: units differ for 2 of 3 funds. " +
    "B: Wealthfolio has 1,224.500 units, the statement says 1,234.500. Open Mutual funds " +
    "C: its units need a look in Wealthfolio, after a split or an option's expiry. Open Mutual funds "), differ);
});

test("units that differ name each fund as the Review screen does, by its label there when another goes by the same name", () => {
  const fund = (scheme: string, symbol: string, accountId = "account-1") => ({ accountId, asset: { symbol }, schemes: [{ scheme }], statement: dec("10"), held: dec("9") });
  const accountName = (id: string) => ({ "account-1": "Mutual funds", "account-2": "Mutual funds (B. Investor)" })[id];
  // The Review screen's names: its chosen listing's, without plan and option.
  const named = {
    "Fictiva Flexi Cap Fund - Direct Plan - Growth": { key: "isin:FLEXI-G", name: "Fictiva Flexi Cap Fund" },
    "Fictiva Flexi Cap Fund - Direct Plan - IDCW": { key: "isin:FLEXI-I", name: "Fictiva Flexi Cap Fund" },
    "Fictiva Liquid Fund - Direct Plan - Growth": { key: "isin:LIQUID", name: "Fictiva Liquid Fund" },
  };
  const unitsFund = (f: FundUnits) => ({ ...(named as Record<string, { key: string; name: string }>)[f.schemes[0].scheme], label: f.schemes[0].scheme });
  const liquid = "Fictiva Liquid Fund - Direct Plan - Growth";
  const one = importResult({ closing: [fund(liquid, "LIQUID")], unitsFund, accountName });
  assert.ok(one.includes(" Fictiva Liquid Fund: Wealthfolio has 9.000 units, the statement says 10.000. Open Mutual funds "), one);
  assert.ok(!one.includes("Direct Plan"), one);
  // The same fund in two accounts: one name, each line opening its account.
  const twice = importResult({ closing: [fund(liquid, "LIQUID"), fund(liquid, "LIQUID", "account-2")], unitsFund, accountName });
  assert.ok(twice.includes(" Fictiva Liquid Fund: Wealthfolio has 9.000 units, the statement says 10.000. Open Mutual funds " +
    "Fictiva Liquid Fund: Wealthfolio has 9.000 units, the statement says 10.000. Open Mutual funds (B. Investor) "), twice);
  // Two funds the screen names the same: each by its label there.
  const twins = importResult({
    closing: [fund("Fictiva Flexi Cap Fund - Direct Plan - Growth", "FLEXI-G"), fund("Fictiva Flexi Cap Fund - Direct Plan - IDCW", "FLEXI-I"), fund(liquid, "LIQUID")],
    unitsFund, accountName,
  });
  assert.ok(twins.includes(" Fictiva Flexi Cap Fund - Direct Plan - Growth: Wealthfolio has 9.000 units, the statement says 10.000. Open Mutual funds " +
    "Fictiva Flexi Cap Fund - Direct Plan - IDCW: Wealthfolio has 9.000 units, the statement says 10.000. Open Mutual funds " +
    "Fictiva Liquid Fund: Wealthfolio has 9.000 units"), twins);
});

test("the import result names each bank entry the add-on changed, and says how far a failed one got", () => {
  const transaction = { transaction: { activity: { date: "2023-05-05", activityType: "BUY" as const satisfies ActivityType }, scheme: "Fictiva Liquid Fund - Direct Plan - Growth" } };
  // Two purchases of the fund on that day, each its own activity with its own line number, as mapStatement gives them.
  const [first, second] = [1, 2].map((lineNumber) =>
    ({ transaction: { ...transaction.transaction, activity: { ...transaction.transaction.activity, lineNumber } } }));
  // The fund goes by its name on the Review screen, and the bank entry's amount and day as its review card gives them.
  const fundName = (t: typeof transaction) => ([transaction, first, second].includes(t) ? "Fictiva Liquid Fund" : "?");
  const bankRow = (id: string, activityType: ActivityType, comment?: string) =>
    ({ id, accountId: "bank-1", activityType, amount: "25000.00", date: "2023-05-04T00:00:00+00:00", comment });
  const links = [
    { transaction, bankRow: bankRow("a", "WITHDRAWAL", "NEFT"), day: "2023-05-04", facts: {}, changes: ["Its split across 2 spending categories was deleted."], warnings: ["Couldn't remove its spending category: Error: refused. A transfer isn't spending: remove it in Wealthfolio."] },
    { transaction, bankRow: bankRow("b", "TRANSFER_OUT"), day: "2023-05-04", facts: {}, changes: [], warnings: [] },
    { transaction, bankRow: bankRow("c", "WITHDRAWAL"), day: "2023-05-04", facts: {}, error: "Added the fund account's transfer, but couldn't link it.", stage: "link", changes: [], warnings: ["Its spending category wasn't removed because linking failed. After linking the transfers, remove it in Wealthfolio."] },
  ];
  const shown = importResult({ total: 3, outcomes: [outcome({ imported: 3 })], links, fundName, accountName: (id: string) => (id === "bank-1" ? "Savings" : "?") });
  assert.match(shown, / ✓ Linked 2 of 3 bank entries you chose with their transactions\. /);
  assert.ok(shown.includes(
    " ✗ Purchase of Fictiva Liquid Fund on 5 May 2023: The trade and the fund account's transfer are in Wealthfolio; the bank entry of 4 May 2023 wasn't linked. Try again : link the bank entry of 4 May 2023 with the purchase of Fictiva Liquid Fund on 5 May 2023 ",
  ), shown);
  assert.ok(shown.includes(
    "What changed in the bank entries you chose Check these in Wealthfolio: " +
      "The withdrawal of ₹25,000 on 4 May 2023 in Savings (NEFT), for the purchase of Fictiva Liquid Fund on 5 May 2023: Its split across 2 spending categories was deleted. Couldn't remove its spending category: Error: refused. A transfer isn't spending: remove it in Wealthfolio. " +
      "The withdrawal of ₹25,000 on 4 May 2023 in Savings, for the purchase of Fictiva Liquid Fund on 5 May 2023: Its spending category wasn't removed because linking failed. After linking the transfers, remove it in Wealthfolio.",
  ), shown);
  assert.ok(!shown.includes("transfer out of ₹25,000"), "a bank entry with nothing else changed isn't listed");
  assert.ok(!/25000|2023-05-0|Direct Plan/.test(shown), shown);
  // Each step that can fail says what happened before it; a trade that didn't go in has no Try again.
  const failedAt = (stage: LinkStage) => importResult({ links: [{ ...links[2], stage }], fundName });
  assert.ok(failedAt("trade").includes(": The trade wasn't imported, so the bank entry of 4 May 2023 was left as it is. "));
  assert.ok(!failedAt("trade").includes("Try again"));
  assert.ok(failedAt("transfer").includes(": The trade is in Wealthfolio, but the fund account's transfer wasn't added, so the bank entry of 4 May 2023 wasn't linked. Try again"));
  // Wealthfolio may have the transfer already: the user checks it there, and nothing says the cash is missing.
  assert.ok(failedAt("exists").includes(": The trade is in Wealthfolio, but Wealthfolio refused the fund account's transfer as a duplicate: it may already have one for the bank entry of 4 May 2023, from an earlier try. Check the fund account's transfers, then link the bank entry in Wealthfolio. "), failedAt("exists"));
  assert.ok(!failedAt("exists").includes("Try again"));
  assert.ok(!failedAt("exists").includes("wasn't added"));
  // A transaction Wealthfolio now has all or part of, saved elsewhere while an import ran, says what to do, with its bank entry if one was chosen.
  const found = importResult({ found: [{ transaction: first }, { transaction: second, entryDay: "2023-05-04" }], fundName });
  assert.ok(found.includes(
    " ✗ Purchase of Fictiva Liquid Fund on 5 May 2023: Wealthfolio now has all or part of it, saved elsewhere while the import ran, so it wasn't imported again. Check it in Wealthfolio, then read the statement again to import anything missing. " +
      "✗ Purchase of Fictiva Liquid Fund on 5 May 2023: Wealthfolio now has all or part of it, saved elsewhere while the import ran, so it wasn't imported again, nor linked with the bank entry of 4 May 2023. Check it in Wealthfolio, then read the statement again to import anything missing. ",
  ), found);
  assert.ok(failedAt("convert").includes(": The trade and the fund account's transfer are in Wealthfolio; the bank entry of 4 May 2023 wasn't changed into a transfer or linked. Try again"));
});

/** The detailed Review screen as first shown, before any search answers. */
const detailedReview = (statement: CasData, extra: Partial<ComponentProps<Components["DetailedImport"]>> = {}) => ({
  ctx: { api: {} } as AddonContext, statement, data: withoutClosed(withReadableNames(statement)), fileName: "made-up.pdf", accounts: [], allAccounts: [],
  accountChoices: {}, unavailable: {}, fundChoices: {},
  amfi: { status: "unknown", searches: 0, checking: false, outcome: "", check() {}, openSettings() {} },
  visit: {}, busy: "", setBusy() {}, onRemember() {}, onAnother() {}, ...extra,
});

test("the detailed Review screen's heading names the period, statement, investor and file, and counts its funds", async () => {
  const cams: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas.json", "utf8"));
  const shown = text("DetailedImport", detailedReview(cams));
  assert.ok(shown.includes(" Transactions, 1 Apr 2023 to 31 Mar 2025 "), shown.slice(0, 200));
  assert.ok(shown.includes(" CAMS statement · ANANYA R TESTWALA · made-up.pdf "));
  // Closed schemes are left out: 7 schemes, 2 of them closed.
  assert.ok(shown.includes(" 5 funds "));
  // With no account that tracks transactions, Save to proposes a new one, created on import.
  assert.ok(!shown.includes("No account"), shown);
  assert.ok(shown.includes(" ANANYA R TESTWALA's funds New: Mutual funds "), shown);
  assert.ok(shown.includes(" New · Wealthfolio account, created when you import · Rename "), shown);
  assert.ok(!shown.includes("created when you save"), shown);
  const accounts = [{ id: "mf", name: "Mutual funds", currency: "INR", trackingMode: "TRANSACTIONS", isActive: true, isArchived: false } as Account];
  const one = text("DetailedImport", detailedReview(cams, { accounts, allAccounts: accounts }));
  assert.ok(one.includes(" ANANYA R TESTWALA's funds "));
  assert.ok(one.includes(" Bank account for purchases and payouts (optional) : ANANYA R TESTWALA's funds "));
  assert.ok(one.includes(" Purchases transfer from this account; sales and cash dividends transfer back to it. "));
  assert.ok(one.includes(" Used again for your next statement. "));
});

/** The Review screen as first shown, before any search answers. */
const review = (statement: Statement, extra: Partial<ComponentProps<Components["HoldingsImport"]>> = {}) => ({
  ctx: { api: {} } as AddonContext, statement, holdings: components.readHoldings(statement), fileName: "made-up.pdf", accounts: [], allAccounts: [],
  accountChoices: {}, unavailable: {}, fundChoices: {},
  amfi: { status: "unknown", searches: 0, checking: false, outcome: "", check() {}, openSettings() {} },
  visit: {}, busy: "", setBusy() {}, onRemember() {}, onAnother() {}, ...extra,
});

test("the Review screen's heading names the statement, its investor and file, and counts its holdings", async () => {
  const nsdl: DepositoryData = JSON.parse(await readFile("tests/fixtures/made-up-nsdl.json", "utf8"));
  const shown = text("HoldingsImport", review(nsdl));
  assert.ok(shown.includes(" Holdings on 31 Mar 2025 "), shown.slice(0, 200));
  assert.ok(shown.includes(" NSDL statement · ANANYA R TESTWALA · made-up.pdf "));
  assert.ok(shown.includes(" Saves what you held on 31 Mar 2025, not your purchases and sales. "));
  const count = components.holdingItems(components.readHoldings(nsdl)).length;
  assert.ok(shown.includes(` ${count} holdings `), String(count));
  // With no account that tracks holdings, Save to proposes a new one, created on saving.
  assert.ok(!shown.includes("No account"), shown);
  assert.ok(shown.includes(" ANANYA R TESTWALA's holdings New: NSDL Demat "), shown);
  assert.ok(shown.includes(" New · Wealthfolio account, created when you save · Rename "), shown);
  const summary: CasData = JSON.parse(await readFile("tests/fixtures/made-up-summary-cams.json", "utf8"));
  assert.ok(text("HoldingsImport", review(summary)).includes(" CAMS summary statement · "));
});

test("casparser's warnings are said in plain words on both Review screens, naming funds without control characters", async () => {
  const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas-mismatch.json", "utf8"));
  // casparser quotes a name as Python's repr does, so the control characters a CDSL statement prints
  // in some names come as escapes.
  const [warning] = data.parse_warnings;
  data.folios[0].schemes[0].scheme = "Fictiva\u0002 Flexi Cap Fund - Direct Plan - Growth\u007f";
  data.parse_warnings = [warning.replace("'Fictiva Flexi Cap Fund - Direct Plan - Growth'", String.raw`'Fictiva\x02 Flexi Cap Fund - Direct Plan - Growth\x7f'`)];
  assert.notEqual(data.parse_warnings[0], warning);
  const line = " Fictiva Flexi Cap Fund: after the SIP purchase on 10 Oct 2023, its rows add up to 1,831.591 units, but the statement prints 1,925.629. A row may be missing or misread. ";
  for (const [component, props, before] of [
    ["DetailedImport", detailedReview(data), "importing"],
    ["HoldingsImport", review(data), "saving"],
  ] as const) {
    const rendered = renderToStaticMarkup(createElement(components[component] as ComponentType<Record<string, unknown>>, props));
    assert.ok(!/[\x00-\x1f\x7f]/.test(rendered), component); // eslint-disable-line no-control-regex -- The PDF can contain literal controls.
    const shown = text(component, props);
    assert.ok(shown.includes(` Check these against the PDF before ${before} ${line.trim()} `), shown);
    assert.ok(!shown.includes("casparser") && !shown.includes("TransactionType"), component);
  }
});

test("the detailed Review screen leaves a closing balance warning to the question about its fund", async () => {
  const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas-mismatch.json", "utf8"));
  const [gap] = data.parse_warnings;
  // Flexi Cap's rows add up to less than its closing balance, so its question asks about the difference.
  const closing = "'Fictiva Flexi Cap Fund - Direct Plan - Growth' [FFCDG]: closing unit balance mismatch — computed 2798.066 but statement printed 2892.104 (Δ=-94.038); a transaction row may be missing or mis-parsed";
  data.parse_warnings = [closing];
  assert.ok(!text("DetailedImport", detailedReview(data)).includes("Check these against the PDF"));
  data.parse_warnings = [gap, closing];
  const shown = text("DetailedImport", detailedReview(data));
  assert.ok(shown.includes(" Fictiva Flexi Cap Fund: after the SIP purchase on 10 Oct 2023, "), shown);
  assert.ok(!shown.includes("closing balance is"), shown);
  // The holdings Review screen asks no such question, so it keeps it.
  assert.ok(text("HoldingsImport", review(data)).includes(" Fictiva Flexi Cap Fund: its rows add up to 2,798.066 units, but the statement's closing balance is 2,892.104. "));
});

test("the holdings Review screen names a depository statement's fund by its holding, and keeps a warning it doesn't recognise to copy", async () => {
  const nsdl: DepositoryData = JSON.parse(await readFile("tests/fixtures/made-up-nsdl.json", "utf8"));
  nsdl.parse_warnings = ["MF holdings INFZ90K01BA1: no closing nav/value pair; inferred from max tail", "Something new\u0002 in a later casparser"];
  const props = review(nsdl);
  const shown = text("HoldingsImport", props);
  assert.ok(
    shown.includes(
      " Check these against the PDF before saving Fictiva Balanced Advantage Fund: its NAV and value couldn't be read from its line, so the largest amount on that line was taken as its value. Check its NAV, value and cost against the PDF. ",
    ),
    shown,
  );
  const rendered = renderToStaticMarkup(createElement(components.HoldingsImport, props as unknown as Parameters<typeof components.HoldingsImport>[0]));
  assert.ok(rendered.includes("casparser found something it couldn&#x27;t read cleanly. To report it, copy its message: <code class=\"select-all\">Something new in a later casparser</code>"), rendered);
});

test("the Review screen names CDSL demat funds without their fund house, short name or control characters", async () => {
  const data: DepositoryData = JSON.parse(await readFile("tests/fixtures/made-up-cdsl.json", "utf8"));
  const items = components.holdingItems(components.readHoldings(data));
  const named = Object.fromEntries(items.map((i) => [i.isin, i.name]));
  const isins = ["INFZ90K01BG8", "INFZ90K01GS2", "INFZ91T01GR3"];
  assert.deepEqual(isins.map((isin) => named[isin]), [
    "FICTIVA BALANCED ADVANTAGE FUND-DIRECT PLAN-GROWTH",
    "FICTIVA TESTBRIDGE GLOBAL PLACEHOLDERS SAMPLES FUND - DIRECT GROW",
    "TESTBRIDGE GILT FUND",
  ]);
  for (const item of items) assert.equal(item.statementAsset?.name, item.name);
  for (const item of items.filter((i) => isins.includes(i.isin!))) {
    const props = { item, label: item.name, units: "1 unit", search: idle, searches, base: "q", amfiOn: false, headingId: "h", action: "save", onAnswer() {} };
    assert.ok(!/[\x00-\x1f\x7f]/.test(renderToStaticMarkup(createElement(components.QuestionCard, props as unknown as Parameters<typeof components.QuestionCard>[0])))); // eslint-disable-line no-control-regex -- The PDF can contain literal controls.
    const card = text("QuestionCard", props);
    assert.ok(card.includes(` ${item.name} `), item.isin!);
    for (const printed of ["ASSET MGMT", "LTD#", "MF-", "FICTIVAMF"]) assert.ok(!card.includes(printed), printed);
  }
  const shown = text("HoldingsImport", review(data));
  assert.ok(!/[\x00-\x1f\x7f]/.test(renderToStaticMarkup(createElement(components.HoldingsImport, review(data) as unknown as Parameters<typeof components.HoldingsImport>[0])))); // eslint-disable-line no-control-regex -- The PDF can contain literal controls.
  for (const printed of ["ASSET MGMT", "LTD#", "FICTIVAMF"]) assert.ok(!shown.includes(printed), printed);

  // A statement-price choice remembered with the name as printed, as version 3.0.0 saved it, goes by
  // the readable name. Another remembered choice goes by its listing's name, without the plan and option.
  const [fund] = items.filter((i) => i.isin === "INFZ90K01BG8");
  const printed = data.accounts[0].mutual_funds.find((f) => f.isin === fund.isin)!.name;
  const priced = { ...fund.statementAsset!, name: printed! };
  const listed = { symbol: "0P0000FBAD", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "MUTUALFUND", name: "Fictiva Balanced Advantage Fund - Direct Plan - Growth" };
  assert.equal(components.shownName(fund, priced), "FICTIVA BALANCED ADVANTAGE FUND-DIRECT PLAN-GROWTH");
  assert.equal(components.shownName(fund, listed), "Fictiva Balanced Advantage Fund");
  assert.equal(components.pricesFrom(fund, priced), "Prices from the statement");
  assert.equal(components.pricesFrom(fund, listed), "Price source unknown");
});

test("a detailed statement's funds are named without control characters", async () => {
  const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas.json", "utf8"));
  const [scheme] = data.folios[0].schemes;
  const name = scheme.scheme;
  scheme.scheme = `\u0002${name.replace(" - ", "\u0002 - ")}\u0002`;
  const items = components.fundItems(withoutClosed(withReadableNames(data)));
  assert.equal(items[0].name, name);
});

test("a result says in words whether its plan and option match the statement's", () => {
  const { matchWords, planConflict } = components;
  const listing = (name: string, providerId = "AMFI") => ({ symbol: "100123", quoteCcy: "INR", name, providerId } as ChosenFund); // The fake omits instrumentType, which the words don't read.
  const direct = { plan: "Direct", option: "Growth" } satisfies PlanAndOption;
  assert.deepEqual(matchWords(listing("Fictiva Midcap Fund - Direct Plan - Growth"), direct), { warn: false, text: "Plan and option match your statement" });
  assert.deepEqual(matchWords(listing("Fictiva Midcap Fund - Regular Plan - Growth"), direct), { warn: true, text: "Different plan: your statement says Direct" });
  assert.deepEqual(matchWords(listing("Fictiva Midcap Fund - Regular Plan - IDCW"), direct), {
    warn: true, text: "Different plan: your statement says Direct. Different option: your statement says Growth",
  });
  assert.deepEqual(matchWords(listing("Fictiva Midcap Fund - Direct Plan"), direct), { warn: false, text: "Plan matches your statement; its name gives no option" });
  assert.deepEqual(matchWords(listing("Fictiva Midcap Fund"), direct), { warn: false, text: "Its name gives no plan or option" });
  // A listing its provider didn't name: its plan and option are unknown.
  assert.deepEqual(matchWords({ ...listing("0P0000FMC1.BO", "YAHOO"), symbol: "0P0000FMC1.BO" }, direct), { warn: true, text: "Plan and option unknown" });
  // Nothing to say for a statement name without them.
  assert.equal(matchWords(listing("Fictiva Midcap Fund - Direct Plan - Growth"), {}), undefined);
  // A deliberate choice of another plan keeps its warning on the row.
  assert.equal(planConflict(listing("Fictiva Gilt Fund - Direct Plan - IDCW"), { plan: "Regular", option: "IDCW" }),
    "Statement: Regular · IDCW. Chosen: Direct · IDCW. Different plan.");
  assert.equal(planConflict(listing("Fictiva Gilt Fund - Regular Plan - IDCW"), { plan: "Regular", option: "IDCW" }), undefined);
  assert.equal(planConflict({ ...listing("FICTIVA.BO", "YAHOO"), symbol: "FICTIVA.BO" }, direct), "Chosen listing's plan and option are unknown.");
  assert.equal(planConflict({ ...listing("FICTIVA.BO", "YAHOO"), symbol: "FICTIVA.BO" }, {}), "Chosen listing's plan and option are unknown.");
  assert.equal(planConflict({ ...listing("Fictiva Gilt Fund - Direct Plan - IDCW"), statementPrices: true }, { plan: "Regular", option: "IDCW" }), undefined);
});

test("an existing asset's market pricing takes precedence over its remembered statement-price choice", () => {
  const item = { noun: "fund" as const satisfies FundItem["noun"] } as const;
  const statement = { symbol: "100123", quoteCcy: "INR", name: "Example Fund", statementPrices: true } as ChosenFund;
  assert.equal(components.pricesFrom(item, statement), "Prices from the statement");
  assert.equal(components.pricesFrom(item, statement, true), "Prices from the statement");
  assert.equal(components.pricesFrom(item, statement, false), "Price source unknown");
  assert.equal(components.pricesFrom(item, { ...statement, manual: false }), "Price source unknown");
  assert.equal(components.pricesFrom(item, { ...statement, providerId: "AMFI" }, false), "Prices from AMFI");
  const listed = { ...statement, statementPrices: undefined, providerId: "YAHOO", exchangeMic: "XNSE" };
  assert.equal(components.pricesFrom({ noun: "share" as const satisfies FundItem["noun"] }, listed, false), "Prices from NSE on Yahoo Finance");
  assert.equal(components.pricesFrom(item, listed, true), "Prices entered by hand");
});

test("a saved listing set to Auto is priced from Wealthfolio's default source and shows the ticker Wealthfolio gives it (#371)", async () => {
  const { toFund, pricesFrom } = components;
  // As Wealthfolio 3.13.1 lists a saved Yahoo listing whose ticker needed no override: market pricing,
  // no preferred provider or provider ticker, and its symbol with the exchange's suffix.
  const result = {
    symbol: "0P0000ZZZZ.BO", canonicalSymbol: "0P0000ZZZZ", canonicalExchangeMic: "XBOM", exchangeMic: "XBOM", exchange: "BSE",
    currency: "INR", quoteType: "EQUITY", typeDisplay: "EQUITY", shortName: "Fictiva Liquid Dir Gr", longName: "Fictiva Liquid Dir Gr",
    quoteMode: "MARKET", isExisting: true, existingAssetId: "auto-asset", index: "", score: 100,
  };
  const fund = toFund(result);
  // Imports and remembered choices keep the canonical symbol and no provider.
  assert.deepEqual(fund, {
    assetId: "auto-asset", symbol: "0P0000ZZZZ", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY",
    providerId: undefined, providerSymbol: undefined, name: "Fictiva Liquid Dir Gr", manual: false,
    defaultSource: true, displaySymbol: "0P0000ZZZZ.BO",
  });
  const item = { key: "isin:INFZ90K01LQ6", isin: "INFZ90K01LQ6", name: "Fictiva Liquid Fund - Direct Plan - Growth", noun: "fund" as const satisfies FundItem["noun"] };
  const statement = { plan: "Direct", option: "Growth" } satisfies PlanAndOption;
  const label = (fund: ChosenFund, it: FundItem = item) => text("ResultLabel", { item: it, fund, statement });
  assert.match(label(fund), / Wealthfolio's default source · 0P0000ZZZZ\.BO /);
  const blankTicker = toFund({ ...result, providerSymbol: " " });
  assert.equal(blankTicker.providerSymbol, " ");
  assert.match(label(blankTicker), / Wealthfolio's default source · 0P0000ZZZZ\.BO /);
  // A suffix-only name already looked unnamed in older remembered choices.
  assert.equal(toFund({ ...result, longName: result.symbol, shortName: result.symbol }).name, result.symbol);
  // Wealthfolio can return a saved display code as the name when the asset has none.
  const unnamed = toFund({ ...result, symbol: "LIQUID-BSE", shortName: "LIQUID-BSE", longName: "LIQUID-BSE" });
  assert.match(label(unnamed), /^ Unnamed listing Wealthfolio's default source · LIQUID-BSE · plan and option unknown $/);
  const stored = new Map<string, string>();
  const storage = { get: async (key: string) => stored.get(key), set: async (key: string, value: string) => stored.set(key, value) } as unknown as StorageAPI; // The fake returns raw Map values and never deletes.
  await saveFund(storage, item.key, unnamed);
  const remembered = await readFund(storage, item.key);
  assert.equal(components.shownName(item, remembered), components.shownName(item, unnamed));
  assert.equal(components.planConflict(remembered!, statement), "Chosen listing's plan and option are unknown.");
  assert.equal(pricesFrom(item, fund), "Prices from Wealthfolio's default source");
  assert.equal(pricesFrom({ noun: "share" as const satisfies FundItem["noun"] }, fund), "Prices from BSE on Wealthfolio's default source");
  assert.match(label(fund, { ...item, noun: "share" as const satisfies FundItem["noun"] }), /^ Bombay Stock Exchange \(BSE\) Fictiva Liquid Dir Gr · Wealthfolio's default source · 0P0000ZZZZ\.BO /);
  // One with a preferred provider is priced from it; one priced by hand says so.
  const preferred = toFund({ ...result, providerId: "YAHOO", dataSource: "YAHOO" });
  assert.equal(preferred.defaultSource, undefined);
  assert.match(label(preferred), / Yahoo Finance · 0P0000ZZZZ\.BO /);
  const byHand = toFund({ ...result, quoteMode: "MANUAL", dataSource: "MANUAL" } as SearchResult);
  assert.equal(byHand.defaultSource, undefined);
  assert.match(label(byHand), / Priced by hand · 0P0000ZZZZ\.BO /);
  // Without its pricing mode, where its prices come from is unknown.
  assert.match(label(toFund({ ...result, quoteMode: undefined } as SearchResult)), / Unknown source · 0P0000ZZZZ\.BO /);
  // A provider's result shows its own ticker, and its provider.
  const listing = toFund({ ...result, isExisting: undefined, existingAssetId: undefined, quoteMode: undefined, providerId: "YAHOO", providerSymbol: "0P0000ZZZZ.BO" } as SearchResult);
  assert.equal(listing.defaultSource, undefined);
  assert.equal(listing.displaySymbol, undefined);
  assert.match(label(listing), / Yahoo Finance · 0P0000ZZZZ\.BO /);
  const search = { ...idle, auto: { status: "done" as const satisfies Search["status"], results: [fund], amfi: false, addsAsset: false } };
  const card = (search: ItemSearch, action: QuestionAction) => text("QuestionCard", { item, label: item.name, search, searches, base: "q", amfiOn: true, headingId: "h", action, onAnswer() {} });
  assert.match(card(search, "import"), / Found by the ISIN printed for it\. /);
  // AMFI's new listing beside it adds another asset when the Review screen imports or saves (#374).
  const scheme = toFund({ symbol: "123456", providerId: "AMFI", providerSymbol: "123456", currency: "INR", quoteType: "MUTUALFUND", longName: "Fictiva Liquid Dir Gr" } as unknown as SymbolSearchResult); // The fake omits unused result fields.
  const beside = { ...idle, auto: { status: "done" as const satisfies Search["status"], results: [fund, scheme], amfi: true, addsAsset: true } };
  const addsAnother = (action: QuestionAction) => `Wealthfolio already has this fund, and using AMFI's new listing adds another asset for it when you ${action}. `;
  assert.ok(card(beside, "import").includes(addsAnother("import")));
  assert.ok(card(beside, "save").includes(addsAnother("save")));
  const savedScheme = { ...scheme, assetId: "amfi-asset", providerSymbol: undefined, instrumentType: "EQUITY" };
  assert.match(card({ ...beside, auto: { ...beside.auto, results: [fund, savedScheme], addsAsset: false } }, "import"), / Several results fit the ISIN printed for it\. /);
});


test("results beside AMFI's new listing say which one reuses a saved asset and which adds one (#376)", () => {
  const { toFund } = components;
  const item = { key: "isin:INFZ90K01LQ6", isin: "INFZ90K01LQ6", name: "Fictiva Liquid Fund - Direct Plan - Growth", noun: "fund" as const satisfies FundItem["noun"] };
  const statement = { plan: "Direct", option: "Growth" };
  // A BSE listing saved in Wealthfolio and switched to AMFI, as the search lists it, and AMFI's scheme.
  const switched = toFund({
    symbol: "0P0001ZLQ6.BO", canonicalSymbol: "0P0001ZLQ6", canonicalExchangeMic: "XBOM", exchangeMic: "XBOM", exchange: "BSE",
    currency: "INR", quoteType: "EQUITY", typeDisplay: "EQUITY", shortName: "Fictiva Liquid Dir Gr", longName: "Fictiva Liquid Dir Gr",
    quoteMode: "MARKET", isExisting: true, existingAssetId: "switched", providerId: "AMFI", index: "", score: 100,
  } as SearchResult);
  const scheme = toFund({ symbol: "123456", providerId: "AMFI", providerSymbol: "123456", currency: "INR", quoteType: "MUTUALFUND", longName: "Fictiva Liquid Dir Gr" } as unknown as SymbolSearchResult); // The fake omits unused result fields.
  const label = (fund: ChosenFund, saved?: boolean) => text("ResultLabel", { item, fund, statement, saved });
  assert.match(label(switched, true), /^ Fictiva Liquid Dir Gr Direct Growth AMFI · 0P0001ZLQ6\.BO Saved in Wealthfolio: using it reuses this asset Plan and option match your statement $/);
  assert.match(label(scheme, false), /^ Fictiva Liquid Dir Gr Direct Growth AMFI · 123456 New listing: using it adds an asset Plan and option match your statement $/);
  for (const fund of [switched, scheme]) assert.doesNotMatch(label(fund), /Saved in Wealthfolio|New listing/);
  const card = (auto: AutoSearch, action: QuestionAction) => text("QuestionCard", { item, label: item.name, search: { ...idle, auto }, searches, base: "q", amfiOn: true, headingId: "h", action, onAnswer() {} });
  const beside = { status: "done" as const satisfies Search["status"], results: [switched, scheme], amfi: true, addsAsset: false, saved: [true, false] };
  for (const action of ["import", "save"] as const) {
    const shown = card(beside, action);
    assert.ok(shown.includes(` Choose the saved asset to reuse it. Choosing AMFI's new listing adds an asset when you ${action}. `), shown);
    assert.match(shown, /0P0001ZLQ6\.BO Saved in Wealthfolio: using it reuses this asset .*123456 New listing: using it adds an asset /);
  }
  const twoSaved = card({ ...beside, results: [switched, { ...switched, assetId: "other" }, scheme], saved: [true, true, false] }, "import");
  assert.ok(twoSaved.includes(" Choose a saved asset to reuse it. Choosing AMFI's new listing adds "));
  // Beside a saved asset with another provider, the warning stays as it was, and the results are marked too.
  const yahoo = { ...switched, providerId: "YAHOO" };
  const addsAnother = card({ ...beside, results: [yahoo, scheme], addsAsset: true }, "import");
  assert.ok(addsAnother.includes(" Wealthfolio already has this fund, and using AMFI's new listing adds another asset for it when you import. To switch "));
  assert.match(addsAnother, /Saved in Wealthfolio: using it reuses this asset .*New listing: using it adds an asset /);
  // Without the new listing, nothing is marked.
  const savedOnly = card({ ...beside, results: [switched, { ...switched, assetId: "other" }], saved: undefined }, "import");
  assert.match(savedOnly, / Several results on AMFI fit the ISIN printed for it\. /);
  assert.doesNotMatch(savedOnly, /Saved in Wealthfolio|New listing/);
});

test("held and refused account results explain the next step without an ineffective retry", () => {
  const waiting = importResult({ total: 5, outcomes: [outcome({
    imported: 4, waiting: 1, state: "failed" as const satisfies ImportOutcome["state"], retryable: false, waitingFor: "Other funds",
  })] });
  assert.match(waiting, /1 of 5 transactions for Mutual funds weren't imported\. Try again for Other funds\./);
  assert.doesNotMatch(waiting, /Try again : Mutual funds/);
  const refused = importResult({ total: 1, outcomes: [outcome({ waiting: 1, state: "failed" as const satisfies ImportOutcome["state"], retryable: false })] });
  assert.match(refused, /1 transaction for Mutual funds wasn't imported\. The rows below say why\./);
  assert.doesNotMatch(refused, /Try again : Mutual funds/);
});


test("leaving an unfinished result asks even when no review answers changed", () => {
  const calls: string[] = [];
  const props = { ids: {}, title: "Import", lines: [], changes: 0, unfinished: true, discard: false,
    onDiscard: () => calls.push("ask"), onAnother: () => calls.push("leave") };
  const header = components.ReviewHeader(props as unknown as Parameters<typeof components.ReviewHeader>[0]); // The fake omits unused IDs and handlers.
  header.props.children[0].props.children[1].props.onClick();
  assert.deepEqual(calls, ["ask"]);
  assert.match(text("ReviewHeader", { ...props, discard: true }), /Leave this unfinished import and choose another file\?/);
  components.ReviewHeader({ ...props, unfinished: false } as unknown as Parameters<typeof components.ReviewHeader>[0]).props.children[0].props.children[1].props.onClick();
  assert.deepEqual(calls, ["ask", "leave"]);
});

test("leaving an unfinished result says what leaving gives up, and its buttons say what they do", () => {
  const props = { ids: { keep: "keep" }, title: "Import", lines: [], discard: true, onDiscard() {}, onAnother() {}, onKeep() {} };
  const unfinished = text("ReviewHeader", { ...props, changes: 0, unfinished: true });
  assert.ok(unfinished.includes(" Leave this unfinished import and choose another file? " +
    "Leaving gives up any retries available here and the answers they need. What's already saved stays in Wealthfolio. " +
    "Stay Leave and choose another file "), unfinished);
  assert.doesNotMatch(unfinished, /Keep reviewing|Discard/);
  // Stay is the main choice, and has the focus when the question opens.
  const html = renderToStaticMarkup(createElement(components.ReviewHeader, { ...props, changes: 0, unfinished: true } as unknown as Parameters<typeof components.ReviewHeader>[0]));
  assert.match(html, /<button[^>]*id="keep"[^>]*>Stay<\/button>/);
  // An ordinary review's question keeps its words.
  const review = text("ReviewHeader", { ...props, changes: 3 });
  assert.ok(review.includes(" Discard your 3 changes and choose another file? Keep reviewing Discard and choose another file "), review);
  assert.doesNotMatch(review, /Leaving|Stay|already saved/);
});
