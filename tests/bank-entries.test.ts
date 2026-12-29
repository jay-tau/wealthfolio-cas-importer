// What reusing a bank account's entry for a fund's cash changes in it, checked against a fake of
// Wealthfolio 3.13.0's Spending: its settings, its search of cash activities in accounts in
// Spending, and removing a category.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Account, ActivityDetails, ActivitySplit, ActivityTaxonomyAssignment, ActivityType, AddonContext, CashActivitySearchRequest, SpendCategoryKind } from "@wealthfolio/addon-sdk";
import {
  type EntryFacts,
  entryNotes,
  OUTSIDE_SPENDING,
  outsideSpending,
  readEntryFacts,
  recheckEntries,
  recheckLink,
  reuseBankEntry,
} from "../src/cas/bank-entries.ts";
import { mapStatement } from "../src/cas/mapping.ts";
import { fundRefs, indexActivities, type LinkProgress, planImport, type PlannedTransaction, rowsOf } from "../src/cas/plan.ts";
import type { CasData, CasTransaction, TransactionType } from "../src/cas/types.ts";

const ACCOUNT = "account-1";
const BANK = "bank-1";

const tx = (date: string, type: TransactionType, amount: string | null, units: string | null = null, nav: string | null = null): CasTransaction =>
  ({ date, description: type, amount, units, nav, balance: null, type, dividend_rate: null, gift_folio: null });
const statement = (transactions: CasTransaction[]): CasData => ({
  statement_period: { from: "01-Apr-2023", to: "31-Mar-2025" },
  folios: [{
    folio: "F1", amc: "Made-up Mutual Fund", name: null, PAN: "ABCDE1234F", KYC: null, PANKYC: null,
    schemes: [{
      scheme: "A", advisor: "DIRECT", rta_code: "A", rta: "CAMS", type: "N/A", isin: "INF-A", amfi: null, nominees: [],
      open: "0", close: "0", close_calculated: "0", valuation: { date: "2025-03-31", nav: "10", cost: null, value: "0" }, transactions,
    }],
  }],
  investor_info: { name: "", email: "", address: "", mobile: "" },
  cas_type: "DETAILED",
  file_type: "CAMS",
  parse_warnings: [],
});

const asset = { symbol: "a", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "MUTUALFUND" };
/** A new transaction with its cash to and from the bank account. */
const transaction = (transactions: CasTransaction[]) => {
  const data = statement(transactions);
  const funds = fundRefs([asset], new Map());
  const mapping = mapStatement(data, {
    target: () => ({ accountId: ACCOUNT, asset, openingCovered: true, bankAccountId: BANK }),
    alreadyImported: indexActivities([], funds).has,
  });
  const [t] = planImport(mapping, [], rowsOf(mapping).map((row) => ({ ...row })), funds);
  assert.equal(t.status, "new");
  return t;
};
// ₹5,000 paid on 2023-04-10, the printed ₹4,999.75 and ₹0.25 stamp duty; ₹3,000 paid in on 2023-06-01.
const purchase = transaction([tx("2023-04-10", "PURCHASE_SIP", "4999.75", "103.088", "48.5000"), tx("2023-04-10", "STAMP_DUTY_TAX", "0.25")]);
const sale = transaction([tx("2023-06-01", "REDEMPTION", "-3000.00", "-61.000", "49.1803")]);

let id = 0;
/** A bank entry as Wealthfolio's `activities.getAll` returns it. */
type Entry = Omit<ActivityDetails, "date"> & { date: Date | string };
// Fake host entries omit fields the tests don't read; their date deliberately varies across SDK versions.
const entry = (activityType: ActivityType, amount: string, date: string, extra: Partial<Entry> = {}): ActivityDetails => (({
  id: `entry-${++id}`, accountId: BANK, activityType, subtype: null, status: "POSTED", date: `${date}T00:00:00+00:00`,
  quantity: null, unitPrice: null, amount, fee: null, currency: "INR", needsReview: false, comment: "ACH D- FUND HOUSE",
  assetId: "", assetSymbol: "", isUserModified: false, ...extra,
} satisfies Partial<Entry>) as unknown as ActivityDetails);
const split = (activityId: string, categoryId: string, taxonomyId = "spending_categories"): ActivitySplit =>
  ({ id: `split-${++id}`, activityId, taxonomyId, categoryId, amount: "1", sortOrder: 0, createdAt: "", updatedAt: "" });
const assignment = (activityId: string, taxonomyId: string, categoryId = "category"): ActivityTaxonomyAssignment =>
  ({ id: `assignment-${++id}`, activityId, taxonomyId, categoryId, weight: 1, source: "manual", createdAt: "", updatedAt: "" });

const CASH: ActivityType[] = ["DEPOSIT", "WITHDRAWAL", "TRANSFER_IN", "TRANSFER_OUT", "FEE", "TAX", "INTEREST", "CREDIT"];
type SpendingOptions = { enabled?: boolean; accountIds?: string[]; rows?: Entry[]; splits?: ActivitySplit[]; assignments?: ActivityTaxonomyAssignment[]; pageSize?: number; fail?: { context?: boolean; search?: boolean; unassign?: SpendCategoryKind[] } };
type Call = ["getContext"] | ["search", CashActivitySearchRequest] | ["unassign", string, SpendCategoryKind];
type Spending = Pick<AddonContext["api"]["spending"], "getContext" | "searchCashActivities" | "unassignCategory"> & { calls: Call[] };
type SpendingFixture = Pick<Spending, "getContext" | "unassignCategory"> & { calls: Call[]; searchCashActivities(request: CashActivitySearchRequest): Promise<unknown> };

/**
 * Wealthfolio 3.13.0's Spending: a search returns nothing outside `accountIds`, or with Spending off,
 * filters by type, inclusive dates and absolute amounts, newest first, `pageSize` a page (50 by
 * default). Removing a category is refused outside Spending.
 */
function spendingApi({ enabled = true, accountIds = [BANK], rows = [], splits = [], assignments = [], pageSize = 50, fail = {} }: SpendingOptions = {}): Spending {
  const calls: Call[] = [];
  const time = (date: Date | string) => new Date(date).getTime();
  const api = {
    calls,
    getContext: async () => {
      calls.push(["getContext"]);
      if (fail.context) throw new Error("no settings");
      return { enabled, accountIds, excludedCategoryIds: [] };
    },
    searchCashActivities: async (request: CashActivitySearchRequest) => {
      calls.push(["search", request]);
      if (fail.search) throw new Error("no search");
      const scope = enabled ? accountIds : [];
      const items = rows
        .filter((a) => scope.includes(a.accountId) && (request.accountIds ?? scope).includes(a.accountId) &&
          (request.activityTypes ?? CASH).includes(a.activityType) &&
          (!request.startDate || time(a.date) >= time(request.startDate)) && (!request.endDate || time(a.date) <= time(request.endDate)) &&
          (request.minAmount === undefined || Math.abs(Number(a.amount)) >= request.minAmount) &&
          (request.maxAmount === undefined || Math.abs(Number(a.amount)) <= request.maxAmount))
        .sort((a, b) => time(b.date) - time(a.date));
      const offset = request.offset ?? 0;
      return {
        items: items.slice(offset, offset + (request.limit ?? pageSize)).map((a) => ({
          ...a, splits: splits.filter((s) => s.activityId === a.id), assignments: assignments.filter((s) => s.activityId === a.id),
        })),
        totalCount: items.length,
      };
    },
    unassignCategory: async (activityId: string, kind: SpendCategoryKind) => {
      calls.push(["unassign", activityId, kind]);
      const row = rows.find((a) => a.id === activityId)!;
      if (!enabled || !accountIds.includes(row?.accountId)) throw new Error("Activity account is not opted into spending tracking");
      if (fail.unassign?.includes(kind)) throw new Error("refused");
    },
  };
  // Cash activities use a different SDK shape; this fake only supplies the fields Spending reads.
  return (api satisfies SpendingFixture) as unknown as Spending;
}

type AccountFixture = Pick<Account, "id" | "name" | "provider" | "providerAccountId">;
const accounts: AccountFixture[] = [{ id: BANK, name: "Savings" }, { id: ACCOUNT, name: "Mutual funds" }];
/** Spending's reads, and Wealthfolio's accounts as `accounts.getAll(true)` lists them. */
const reads = (spending: Spending, list: AccountFixture[]) => ({
  spending,
  accounts: { getAll: async (includeArchived?: boolean) => (assert.equal(includeArchived, true), list as Account[]) },
});
const synced = [{ id: BANK, name: "Savings", provider: "SNAPTRADE", providerAccountId: "connect-1" }];
const SYNCED = "Savings is synced. Once linked, later corrections to this entry from the sync won't change it.";
const UNKNOWN = [
  "Couldn't check whether this entry is split across spending categories; changing it into a transfer deletes any split.",
  "Couldn't check this entry's category; a spending or income one is removed, a savings one stays.",
];
const notes = (facts: ReadonlyMap<string, EntryFacts>, row: ActivityDetails) => entryNotes(facts.get(row.id), "Savings");

describe("before an entry is offered", () => {
  test("with Spending off or the bank account outside it: no search, the note above the matches, the synced note still shown", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const transfer = entry("TRANSFER_OUT", "5000.00", "2023-04-09");
    for (const settings of [{ enabled: false }, { accountIds: ["other"] }]) {
      const spending = spendingApi({ ...settings, rows: [withdrawal, transfer], splits: [split(withdrawal.id, "food")] });
      const facts = await readEntryFacts(reads(spending, synced), [withdrawal, transfer]);
      assert.deepEqual(spending.calls, [["getContext"]]);
      assert.deepEqual(facts.get(withdrawal.id), { converts: true, inSpending: false, spending: undefined, synced: true });
      assert.deepEqual(notes(facts, withdrawal), [SYNCED]);
      assert.equal(outsideSpending(facts.get(withdrawal.id)), true);
      // A transfer keeps its type, so it keeps any split.
      assert.equal(outsideSpending(facts.get(transfer.id)), false);
      assert.deepEqual(notes(facts, transfer), [SYNCED]);
    }
    assert.equal(OUTSIDE_SPENDING, "Changing a withdrawal or deposit into a transfer deletes any split across spending categories, also one saved before Spending was turned off for its account.");
  });

  test("an entry with a split, one without, one found only on the second page, and splits that can't be read", async () => {
    const splitRow = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const plain = entry("WITHDRAWAL", "5000.00", "2023-04-10");
    const later = entry("WITHDRAWAL", "5000.02", "2023-04-12");
    const rows = [splitRow, plain, later, entry("WITHDRAWAL", "5000.01", "2023-04-11")];
    const splits = [split(splitRow.id, "food"), split(splitRow.id, "rent"), split(splitRow.id, "food")];
    const spending = spendingApi({ rows, splits, assignments: [assignment(splitRow.id, "spending_categories")], pageSize: 2 });
    const facts = await readEntryFacts(reads(spending, accounts), [splitRow, plain]);
    assert.deepEqual(notes(facts, splitRow), [
      "This entry is split across 2 spending categories. Changing it into a transfer deletes the split.",
      "Its spending category is removed: a transfer isn't spending.",
    ]);
    assert.deepEqual(notes(facts, plain), []);
    // One search for the account, a day and a paisa around the entries, read on until both are found.
    const searches = spending.calls.filter(([call]) => call === "search").map(([, request]) => request as CashActivitySearchRequest);
    assert.deepEqual(searches.map((r) => r.offset), [0, 2]);
    assert.deepEqual(searches[0], {
      accountIds: [BANK], activityTypes: ["DEPOSIT", "WITHDRAWAL", "TRANSFER_IN", "TRANSFER_OUT"],
      startDate: "2023-04-07T00:00:00.000Z", endDate: "2023-04-11T00:00:00.000Z", minAmount: 4999.99, maxAmount: 5000.01, offset: 0,
    });
    // Not returned, or not readable: unknown.
    const missing = entry("WITHDRAWAL", "5000.00", "2023-04-09");
    for (const options of [{ rows }, { rows: [missing], fail: { search: true } }]) {
      const unknown = await readEntryFacts(reads(spendingApi(options), accounts), [missing]);
      assert.deepEqual(unknown.get(missing.id), { converts: true, inSpending: true, spending: undefined, synced: false });
      assert.deepEqual(notes(unknown, missing), UNKNOWN);
    }
    // Without Spending's settings, nothing is searched, and neither the split nor the category is known.
    const noContext = spendingApi({ rows, splits, fail: { context: true } });
    const unknown = await readEntryFacts(reads(noContext, accounts), [splitRow]);
    assert.deepEqual(noContext.calls, [["getContext"]]);
    assert.deepEqual(unknown.get(splitRow.id)!.inSpending, undefined);
    assert.deepEqual(notes(unknown, splitRow), UNKNOWN);
    assert.equal(outsideSpending(unknown.get(splitRow.id)), false);
  });

  test("spending and income categories are noted, savings ones not, and an entry already a transfer has no notes about either", async () => {
    const deposit = entry("DEPOSIT", "3000.00", "2023-06-01");
    const savings = entry("WITHDRAWAL", "5000.00", "2023-04-10");
    const transfer = entry("TRANSFER_OUT", "5000.00", "2023-04-11");
    const spending = spendingApi({
      rows: [deposit, savings, transfer],
      splits: [split(deposit.id, "salary", "income_sources"), split(deposit.id, "bonus", "income_sources"), split(transfer.id, "food")],
      assignments: [
        assignment(deposit.id, "income_sources"), assignment(savings.id, "savings_categories"),
        assignment(transfer.id, "spending_categories"), assignment(savings.id, "custom_tags"),
      ],
    });
    const facts = await readEntryFacts(reads(spending, accounts), [deposit, savings, transfer]);
    assert.deepEqual(notes(facts, deposit), [
      "This entry is split across 2 income categories. Changing it into a transfer deletes the split.",
      "Its income category is removed: a transfer isn't income.",
    ]);
    assert.deepEqual(facts.get(savings.id)!.spending, { splitCategories: 0, splitKind: undefined, kinds: ["saving"] });
    assert.deepEqual(notes(facts, savings), []);
    assert.deepEqual(facts.get(transfer.id), {
      converts: false, inSpending: true, spending: { splitCategories: 1, splitKind: "expense", kinds: ["expense"] }, synced: false,
    });
    assert.deepEqual(notes(facts, transfer), []);
  });

  test("a synced bank account, and an entry it already doesn't correct", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-10");
    const edited = entry("WITHDRAWAL", "5000.00", "2023-04-11", { isUserModified: true });
    const read = (list: AccountFixture[]) => readEntryFacts(reads(spendingApi({ enabled: false }), list), [withdrawal, edited]);
    assert.deepEqual([...(await read(synced)).values()].map((f) => f.synced), [true, false]);
    assert.deepEqual([...(await read([{ id: BANK, name: "Savings", providerAccountId: "connect-1" }])).values()].map((f) => f.synced), [true, false]);
    assert.deepEqual([...(await read(accounts)).values()].map((f) => f.synced), [false, false]);
  });
});

describe("linking a ticked entry", () => {
  /** The add-on's activities calls, recorded. */
  type Activities = Pick<AddonContext["api"]["activities"], "create" | "update" | "linkTransfer"> & { calls: [string, ...unknown[]][] };
  type ActivitiesFixture = Record<"create" | "update" | "linkTransfer", (...args: unknown[]) => Promise<unknown>> & { calls: [string, ...unknown[]][] };
  const activitiesApi = (fail = "") => {
    const calls: [string, ...unknown[]][] = [];
    const step = (name: string, result?: unknown) => async (...args: unknown[]) => {
      calls.push([name, ...args]);
      if (fail === name) throw new Error("nope");
      return result;
    };
    // The fake activities return only what the link reads.
    return ({ calls, create: step("create", { id: "fund-leg" }), update: step("update"), linkTransfer: step("linkTransfer", []) } satisfies ActivitiesFixture) as unknown as Activities;
  };
  const reuse = async ({ row, t = purchase, spending: options = {}, list = accounts, fail = "" }: {
    row: ActivityDetails; t?: PlannedTransaction; spending?: SpendingOptions; list?: AccountFixture[]; fail?: string;
  }) => {
    const spending = spendingApi({ rows: [row], ...options });
    const facts = (await readEntryFacts(reads(spending, list), [row])).get(row.id)!;
    spending.calls.length = 0;
    const activities = activitiesApi(fail);
    const logged: string[] = [];
    const result = await reuseBankEntry({ activities, spending, logger: { warn: (message: string) => logged.push(message) } }, t, row, facts, "UTC");
    return { result, steps: activities.calls.map(([name]) => name), unassigned: spending.calls.map(([, id, kind]) => [id, kind]), logged };
  };

  test("an entry changed into a transfer loses its split and its spending or income category, and keeps a savings one", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-10");
    const spent = await reuse({
      row: withdrawal, list: synced,
      spending: { splits: [split(withdrawal.id, "food"), split(withdrawal.id, "rent")], assignments: [assignment(withdrawal.id, "spending_categories"), assignment(withdrawal.id, "savings_categories")] },
    });
    assert.deepEqual(spent.steps, ["create", "update", "linkTransfer"]);
    assert.deepEqual(spent.unassigned, [[withdrawal.id, "expense"]]);
    assert.deepEqual(spent.result, {
      error: undefined,
      stage: undefined,
      fundId: "fund-leg",
      converted: true,
      changes: [
        "Its split across 2 spending categories was deleted.",
        "Its spending category was removed.",
        "Later corrections to it from the sync won't change it.",
      ],
      warnings: [],
    });
    const deposit = entry("DEPOSIT", "3000.00", "2023-06-01");
    const earned = await reuse({ row: deposit, t: sale, spending: { assignments: [assignment(deposit.id, "income_sources")] } });
    assert.deepEqual(earned.unassigned, [[deposit.id, "income"]]);
    assert.deepEqual(earned.result.changes, ["Its income category was removed."]);
    const saved = entry("WITHDRAWAL", "5000.00", "2023-04-10");
    const kept = await reuse({ row: saved, spending: { assignments: [assignment(saved.id, "savings_categories")] } });
    assert.deepEqual([kept.unassigned, kept.result.changes], [[], []]);
  });

  test("an entry already a transfer keeps its split and categories", async () => {
    const transfer = entry("TRANSFER_OUT", "5000.00", "2023-04-10");
    const options = { splits: [split(transfer.id, "food")], assignments: [assignment(transfer.id, "spending_categories")] };
    const linked = await reuse({ row: transfer, spending: options });
    assert.deepEqual([linked.steps, linked.unassigned, linked.result.changes], [["create", "linkTransfer"], [], []]);
    // Linking marks it as edited, so a synced account stops correcting it.
    assert.deepEqual((await reuse({ row: transfer, spending: options, list: synced })).result.changes, ["Later corrections to it from the sync won't change it."]);
  });

  test("splits and categories that couldn't be read, and an entry outside Spending", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-10");
    const unknown = await reuse({ row: withdrawal, spending: { fail: { search: true } } });
    assert.deepEqual(unknown.unassigned, [[withdrawal.id, "expense"], [withdrawal.id, "income"]]);
    assert.deepEqual(unknown.result.changes, ["Any split it had across spending categories was deleted.", "Any spending or income category it had was removed."]);
    // Outside Spending, Wealthfolio refuses to remove a category, and Spending doesn't count the entry.
    const outside = await reuse({ row: withdrawal, spending: { enabled: false } });
    assert.deepEqual(outside.unassigned, []);
    assert.deepEqual(outside.result.changes, ["Any split it had across spending categories was deleted."]);
    // Without Spending's settings, the add-on tries, and says when it couldn't.
    const noContext = await reuse({ row: withdrawal, spending: { accountIds: [], fail: { context: true } } });
    assert.deepEqual(noContext.unassigned, [[withdrawal.id, "expense"], [withdrawal.id, "income"]]);
    assert.deepEqual(noContext.result.changes, ["Any split it had across spending categories was deleted."]);
    assert.deepEqual(noContext.result.warnings, ["spending", "income"].map((word) =>
      `Couldn't remove its ${word} category, if it has one. A transfer isn't ${word}: remove it in Wealthfolio.`));
    assert.equal(noContext.logged.length, 2);
    assert.ok(noContext.logged.every((message) => message.includes("Activity account is not opted into spending tracking")));
  });

  test("a later step that fails: what changed before it is still said", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-10");
    const options = { splits: [split(withdrawal.id, "food")], assignments: [assignment(withdrawal.id, "spending_categories")] };
    // Changed into a transfer, not linked: its split is gone and it's marked as edited, and its category stays.
    const unlinked = await reuse({ row: withdrawal, spending: options, list: synced, fail: "linkTransfer" });
    assert.match(unlinked.result.error!, /couldn't link it with the bank's row on 2023-04-10/);
    assert.deepEqual(unlinked.unassigned, []);
    assert.deepEqual(unlinked.result.changes, ["Its split across 1 spending category was deleted.", "Later corrections to it from the sync won't change it."]);
    const retained = (word: string, unknown = false) =>
      `Its ${word} category${unknown ? ", if it has one," : ""} wasn't removed because linking failed. After linking the transfers, remove it in Wealthfolio.`;
    assert.deepEqual(unlinked.result.warnings, [retained("spending")]);
    assert.deepEqual([unlinked.result.stage, unlinked.result.fundId, unlinked.result.converted], ["link", "fund-leg", true]);
    // A retry goes on from the link: the transfer isn't added again, nor the entry changed again, and
    // the category goes once they're linked.
    const facts = (await readEntryFacts(reads(spendingApi({ rows: [withdrawal], ...options }), synced), [withdrawal])).get(withdrawal.id)!;
    const spending = spendingApi({ rows: [withdrawal], ...options });
    const activities = activitiesApi("");
    const retried = await reuseBankEntry({ activities, spending, logger: { warn() {} } }, purchase, withdrawal, facts, "UTC", { fundId: unlinked.result.fundId, converted: true });
    assert.deepEqual(activities.calls.map(([name]) => name), ["linkTransfer"]);
    assert.deepEqual(activities.calls[0].slice(1), [withdrawal.id, "fund-leg"]);
    assert.deepEqual(spending.calls.map(([, id, kind]) => [id, kind]), [[withdrawal.id, "expense"]]);
    assert.deepEqual([retried.stage, retried.warnings], [undefined, []]);
    // A category alone is still reported, including income and unreadable categories.
    const deposit = entry("DEPOSIT", "3000.00", "2023-06-01");
    for (const [row, t, spending, warnings] of [
      [withdrawal, purchase, { assignments: options.assignments }, [retained("spending")]],
      [deposit, sale, { assignments: [assignment(deposit.id, "income_sources")] }, [retained("income")]],
      [withdrawal, purchase, { fail: { search: true } }, [retained("spending", true), retained("income", true)]],
    ] satisfies [ActivityDetails, PlannedTransaction, SpendingOptions, string[]][]) {
      const kept = await reuse({ row, t, spending, fail: "linkTransfer" });
      assert.deepEqual(kept.unassigned, []);
      assert.deepEqual(kept.result.warnings, warnings);
    }
    // Not changed: nothing to say.
    for (const fail of ["create", "update"]) {
      const { result } = await reuse({ row: withdrawal, spending: options, list: synced, fail });
      assert.ok(result.error);
      assert.deepEqual([result.changes, result.warnings], [[], []]);
    }
    // Linked, but its category stays: it counts as linked, with a warning.
    const kept = await reuse({ row: withdrawal, spending: { ...options, fail: { unassign: ["expense"] } } });
    assert.equal(kept.result.error, undefined);
    assert.deepEqual(kept.result.changes, ["Its split across 1 spending category was deleted."]);
    assert.deepEqual(kept.result.warnings, ["Couldn't remove its spending category. A transfer isn't spending: remove it in Wealthfolio."]);
    assert.match(kept.logged[0], /refused/);
  });
});

describe("right before importing", () => {
  const recheck = async ({ shownRows, nowRows, spendingThen = {}, spendingNow = spendingThen, linked = [], list = accounts, listThen = list, timeZone = "UTC" }: {
    shownRows: Entry[]; nowRows: Entry[]; spendingThen?: SpendingOptions; spendingNow?: SpendingOptions;
    linked?: string[]; list?: AccountFixture[]; listThen?: AccountFixture[]; timeZone?: string;
  }) => {
    const shown = await readEntryFacts(reads(spendingApi({ rows: shownRows, ...spendingThen }), listThen), shownRows as ActivityDetails[]);
    const fetched: string[] = [];
    // The fake pair is truthy; this check never reads its fields.
    const activities = {
      getAll: async (accountId: string) => (fetched.push(accountId), nowRows.filter((a) => a.accountId === accountId)),
      getTransferPair: async (id: string) => (linked.includes(id) ? {} : null),
    };
    const result = await recheckEntries(
      { activities: activities as unknown as Pick<AddonContext["api"]["activities"], "getAll" | "getTransferPair">, ...reads(spendingApi({ rows: nowRows, ...spendingNow }), list) },
      shownRows.map((row, i) => [[purchase, sale][i], row] satisfies [PlannedTransaction, Entry]) as [PlannedTransaction, ActivityDetails][],
      shown,
      (id) => list.find((a) => a.id === id)!.name,
      timeZone,
    );
    return { ...result, fetched };
  };

  test("unchanged entries, or with an edited comment, are used as they are now", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const deposit = entry("DEPOSIT", "3000.00", "2023-06-01");
    const now = [{ ...withdrawal, comment: "Edited" }, deposit];
    const { current, stale, fetched } = await recheck({ shownRows: [withdrawal, deposit], nowRows: now, list: synced });
    assert.deepEqual(fetched, [BANK]);
    assert.deepEqual(stale, []);
    assert.equal(current.get(purchase), now[0]);
    assert.equal(current.get(sale), now[1]);
  });

  test("an entry gone, no longer matching, linked elsewhere, or with another type, amount or day stops the import", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const transfer = entry("TRANSFER_OUT", "5000.00", "2023-04-08");
    const reason = async (shown: Entry, now?: Entry, linked?: string[]) => {
      const { current, stale } = await recheck({ shownRows: [shown], nowRows: now ? [now] : [], linked });
      assert.equal(stale.length, 1);
      assert.equal(stale[0].after, now);
      return [stale[0].reason, current.get(purchase)];
    };
    assert.deepEqual(await reason(withdrawal), ["gone", undefined]);
    assert.deepEqual(await reason(withdrawal, { ...withdrawal, amount: "4000.00" }), ["unmatched", undefined]);
    assert.deepEqual(await reason(transfer, transfer, [transfer.id]), ["linked", undefined]);
    // Still a match, but not as the preview showed it: offered as it is now.
    const retyped: ActivityDetails = { ...transfer, activityType: "WITHDRAWAL" };
    assert.deepEqual(await reason(transfer, retyped), ["changed", retyped]);
    const reamounted = { ...withdrawal, amount: "5000.02" };
    assert.deepEqual(await reason(withdrawal, reamounted), ["changed", reamounted]);
    const redated = { ...withdrawal, date: "2023-04-09T00:00:00+00:00" };
    assert.deepEqual(await reason(withdrawal, redated), ["changed", redated]);
  });

  test("an entry's day is its day in Wealthfolio's timezone, and a change to it stops the import", async () => {
    // Made at 02:00 on 9 Apr in India, for the SIP of 10 Apr.
    const made = entry("WITHDRAWAL", "5000.00", "2023-04-08", { date: "2023-04-08T20:30:00+00:00", sourceSystem: "MANUAL" });
    const stale = async (now: Entry, shown: Entry = made) => (await recheck({ shownRows: [shown], nowRows: [now], timeZone: "Asia/Kolkata" })).stale
      .map((s) => [s.reason, s.beforeDay, s.afterDay]);
    // Moved to 06:00 the same day: another day in UTC, the same in India.
    assert.deepEqual(await stale({ ...made, date: "2023-04-09T00:30:00+00:00" }), []);
    // Moved to 23:00 on 8 Apr: the same day in UTC, another in India.
    assert.deepEqual(await stale({ ...made, date: "2023-04-08T17:30:00+00:00" }), [["changed", "2023-04-09", "2023-04-08"]]);
    // Moved to 02:00 on 2 Apr: 8 days before.
    assert.deepEqual(await stale({ ...made, date: "2023-04-01T20:30:00+00:00" }), [["unmatched", "2023-04-09", "2023-04-02"]]);
    // An import at UTC midnight on 11 Apr whose comment was edited in Toronto, where it's 10 Apr:
    // its date didn't change, so it's used as it is now.
    const imported = entry("WITHDRAWAL", "5000.00", "2023-04-11", { sourceSystem: "CSV" });
    const edited = { ...imported, comment: "Edited", isUserModified: true };
    const { current, stale: none } = await recheck({ shownRows: [imported], nowRows: [edited], timeZone: "America/Toronto" });
    assert.deepEqual(none, []);
    assert.equal(current.get(purchase), edited);
    assert.deepEqual((await recheck({ shownRows: [imported], nowRows: [{ ...edited, date: "2023-04-13T00:00:00Z" }], timeZone: "America/Toronto" })).stale
      .map((s) => [s.reason, s.beforeDay, s.afterDay]), [["changed", "2023-04-11", "2023-04-12"]]);
    // Reading the same instant in another format must not move it or push it out of the window.
    for (const [beforeDate, date] of [
      ["2023-04-03", "2023-04-03T00:00:00Z"],
      ["2023-04-03", new Date("2023-04-03T00:00:00Z")],
      ["2023-04-18T00:00:00Z", "2023-04-18"],
      ["2023-04-11T01:00:00Z", "2023-04-11T01:00:00+00:00"],
    ]) {
      // Both SDK versions' date shapes are deliberately exercised.
      const before = { ...made, date: beforeDate };
      assert.deepEqual((await recheck({ shownRows: [before], nowRows: [{ ...before, date }], timeZone: "America/Toronto" })).stale, []);
    }
    for (const date of ["2023-04-11", "2023-04-11T00:00:00Z", new Date(imported.date)]) {
      assert.deepEqual((await recheck({ shownRows: [imported], nowRows: [{ ...edited, date }], timeZone: "America/Toronto" })).stale, []);
    }
  });

  test("a split or category that the notes didn't mention stops the import of an entry to be changed into a transfer, not of one already a transfer", async () => {
    const withdrawal = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const transfer = entry("TRANSFER_OUT", "5000.00", "2023-04-08");
    const added = (row: ActivityDetails) => ({ splits: [split(row.id, "food"), split(row.id, "rent")], assignments: [assignment(row.id, "spending_categories")] });
    const stopped = await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], spendingNow: added(withdrawal) });
    assert.deepEqual(stopped.stale.map((s) => [s.reason, s.notes]), [[undefined, [
      "This entry is split across 2 spending categories. Changing it into a transfer deletes the split.",
      "Its spending category is removed: a transfer isn't spending.",
    ]]]);
    // The preview then shows those notes, and the next Import goes ahead.
    assert.deepEqual((await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], spendingThen: added(withdrawal) })).stale, []);
    assert.deepEqual((await recheck({ shownRows: [transfer], nowRows: [transfer], spendingNow: added(transfer) })).stale, []);
    // Notes the preview gave cover the same facts now, and fewer facts need no new notes.
    assert.deepEqual((await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], spendingThen: added(withdrawal) })).stale, []);
    assert.deepEqual((await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], spendingThen: added(withdrawal), spendingNow: {} })).stale, []);
    // Unreadable now, though the preview read none: said again before importing.
    const unreadable = await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], spendingNow: { fail: { search: true } } });
    assert.deepEqual(unreadable.stale[0].notes, UNKNOWN);
    // Taken out of Spending: any split saved before can't be read.
    const outside = await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], spendingNow: { enabled: false } });
    assert.deepEqual(outside.stale[0].notes, [OUTSIDE_SPENDING]);
    // An account synced since: said too; one no longer synced needs no note.
    const nowSynced = await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], listThen: accounts, list: synced });
    assert.deepEqual(nowSynced.stale.map((s) => s.notes), [[SYNCED]]);
    assert.deepEqual((await recheck({ shownRows: [withdrawal], nowRows: [withdrawal], listThen: synced, list: accounts })).stale, []);
    // Marked as edited since: the sync already leaves it alone.
    const edited = { ...withdrawal, isUserModified: true };
    assert.deepEqual((await recheck({ shownRows: [withdrawal], nowRows: [edited], list: synced })).stale, []);
  });
});

describe("before retrying a bank link", () => {
  type Pair = { transferOut: Pick<ActivityDetails, "id">; transferIn: Pick<ActivityDetails, "id"> };
  const recheck = async ({ before, now = before, from = {}, fund, pair, fundPair, spendingThen = {}, spendingNow = spendingThen, fail = "", timeZone = "UTC" }: {
    before: Entry; now?: Entry | null; from?: LinkProgress; fund?: Entry | null; pair?: Pair | null; fundPair?: Pair | null;
    spendingThen?: SpendingOptions; spendingNow?: SpendingOptions; fail?: string; timeZone?: string;
  }) => {
    const shown = (await readEntryFacts(reads(spendingApi({ rows: [before], ...spendingThen }), accounts), [before as ActivityDetails])).get(before.id)!;
    const fetched: string[] = [];
    const paired: string[] = [];
    const api = {
      ...reads(spendingApi({ rows: now ? [now] : [], ...spendingNow }), accounts),
      activities: {
        getAll: async (accountId: string) => {
          fetched.push(accountId);
          if (fail === "rows") throw new Error("made-up row read failure");
          return [now, fund].filter((r): r is Entry => r?.accountId === accountId);
        },
        getTransferPair: async (id: string) => {
          paired.push(id);
          if (fail === "pair") throw new Error("made-up pair read failure");
          return (id === before.id ? pair : fundPair) ?? null;
        },
      },
    };
    // The fake pairs deliberately contain only IDs when their other fields aren't read.
    return { ...(await recheckLink(api as unknown as Parameters<typeof recheckLink>[0], purchase, before as ActivityDetails, shown, timeZone, from)), fetched, paired };
  };
  const fundRow = () => entry("TRANSFER_IN", String(purchase.transaction.cash!.amount), "2023-04-10", { id: "fund-leg", accountId: ACCOUNT });

  test("unchanged entries resume from the saved transfer and conversion", async () => {
    const before = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const untouched = await recheck({ before });
    assert.equal(untouched.row, before);
    assert.equal(untouched.linked, false);
    assert.deepEqual(untouched.fetched, [BANK]);
    assert.deepEqual(untouched.paired, []);
    const fund = fundRow();
    for (const converted of [false, true]) {
      const now: ActivityDetails = converted ? { ...before, activityType: "TRANSFER_OUT", isUserModified: true } : before;
      const result = await recheck({ before, now, fund, from: { fundId: fund.id, converted } });
      assert.equal(result.row, now);
      assert.equal(result.linked, false);
      assert.deepEqual(result.fetched, [BANK, ACCOUNT]);
      assert.deepEqual(result.paired, converted ? [before.id, fund.id] : [fund.id]);
    }
  });

  test("changed or missing bank entries stop a retry, including changes within the original matching tolerance", async () => {
    const before = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    for (const changed of [
      null, { amount: "4000.00" }, { amount: "5000.02" }, { activityType: "TRANSFER_OUT" },
      { accountId: ACCOUNT }, { date: "2023-04-09T00:00:00+00:00" }, { currency: "USD" }, { status: "PENDING" },
    ] satisfies (Partial<Entry> | null)[]) {
      await assert.rejects(recheck({ before, now: changed && { ...before, ...changed } }), /The bank entry changed since the import/);
    }
    await assert.rejects(recheck({ before, from: { fundId: "fund-leg", converted: true }, fund: fundRow() }), /The bank entry changed since the import/);
  });

  test("a retry checks an entry's day in Wealthfolio's timezone; this import's change into a transfer doesn't move it", async () => {
    const timeZone = "America/Toronto";
    // Made at 21:00 on 10 Apr in Toronto, stored on 11 Apr in UTC.
    const made = entry("WITHDRAWAL", "5000.00", "2023-04-11", { date: "2023-04-11T01:00:00+00:00", sourceSystem: "MANUAL" });
    // Moved to 19:00 the same day, 10 Apr in UTC: the same day in Toronto.
    assert.equal((await recheck({ before: made, now: { ...made, date: "2023-04-10T23:00:00+00:00", isUserModified: true }, timeZone })).linked, false);
    // Moved to 19:00 on 11 Apr, still 11 Apr in UTC: another day in Toronto.
    await assert.rejects(recheck({ before: made, now: { ...made, date: "2023-04-11T23:00:00+00:00", isUserModified: true }, timeZone }),
      /The bank entry changed since the import/);
    // An import at UTC midnight on 11 Apr, 20:00 on 10 Apr in Toronto, changed into a transfer by this
    // import, which marks it as edited: still the 11 Apr entry the preview showed.
    const imported = entry("WITHDRAWAL", "5000.00", "2023-04-11", { sourceSystem: "CSV" });
    const fund = fundRow();
    const converted: ActivityDetails = { ...imported, activityType: "TRANSFER_OUT", isUserModified: true };
    const resumed = await recheck({ before: imported, now: converted, fund, from: { fundId: fund.id, converted: true }, timeZone });
    assert.deepEqual([resumed.row, resumed.linked], [converted, false]);
    await assert.rejects(recheck({ before: imported, now: { ...imported, date: "2023-04-13T00:00:00Z", isUserModified: true }, timeZone }),
      /The bank entry changed since the import/);
    for (const [beforeDate, date] of [
      ["2023-04-03", "2023-04-03T00:00:00Z"],
      ["2023-04-03", new Date("2023-04-03T00:00:00Z")],
      ["2023-04-18T00:00:00Z", "2023-04-18"],
      ["2023-04-11T01:00:00Z", "2023-04-11T01:00:00+00:00"],
    ]) {
      const before = { ...made, date: beforeDate };
      assert.equal((await recheck({ before, now: { ...before, date }, timeZone })).linked, false);
    }
    for (const date of ["2023-04-11", "2023-04-11T00:00:00Z", new Date(imported.date)]) {
      assert.equal((await recheck({ before: imported, now: { ...converted, date }, fund, from: { fundId: fund.id, converted: true }, timeZone })).linked, false);
    }
  });

  test("changed, missing or linked fund transfers stop a retry", async () => {
    const before = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const from = { fundId: "fund-leg" };
    for (const changed of [
      null, { amount: "4000.00" }, { accountId: BANK }, { date: "2023-04-09T00:00:00+00:00" },
      { activityType: "DEPOSIT" }, { currency: "USD" }, { assetSymbol: "A" }, { status: "PENDING" },
    ] satisfies (Partial<Entry> | null)[]) {
      await assert.rejects(recheck({ before, from, fund: changed && { ...fundRow(), ...changed } }), /The fund account's transfer changed since the import/);
    }
    await assert.rejects(recheck({ before, from, fund: fundRow(), fundPair: { transferOut: { id: "elsewhere" }, transferIn: { id: from.fundId } } }), /already linked with another transfer/);
  });

  test("a link to this import's own transfer is already done; a different link stops the retry", async () => {
    const before = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const now: ActivityDetails = { ...before, activityType: "TRANSFER_OUT", isUserModified: true };
    const fund = fundRow();
    const from = { fundId: fund.id, converted: true };
    const pair = { transferOut: now, transferIn: fund };
    const result = await recheck({ before, now, fund, from, pair, fundPair: pair });
    assert.equal(result.linked, true);
    const elsewhere = { transferOut: now, transferIn: { id: "elsewhere" } };
    await assert.rejects(recheck({ before, now, fund, from, pair: elsewhere }), /already linked with another transfer/);
  });

  test("new spending consequences need consent, including categories added after this import converted the entry", async () => {
    const before = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const spendingNow = { assignments: [assignment(before.id, "spending_categories")] };
    await assert.rejects(recheck({ before, spendingNow }), /The bank entry's spending details changed since the import/);
    const now: ActivityDetails = { ...before, activityType: "TRANSFER_OUT", isUserModified: true };
    await assert.rejects(recheck({ before, now, fund: fundRow(), from: { fundId: "fund-leg", converted: true }, spendingNow }), /The bank entry's spending details changed since the import/);
    assert.equal((await recheck({ before, now, fund: fundRow(), from: { fundId: "fund-leg", converted: true }, spendingThen: spendingNow })).linked, false);
  });

  test("a link that went through still has its spending read again: a category added since stops the retry", async () => {
    const before = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const now: ActivityDetails = { ...before, activityType: "TRANSFER_OUT", isUserModified: true };
    const fund = fundRow();
    const from = { fundId: fund.id, converted: true };
    const pair = { transferOut: now, transferIn: fund };
    const spendingThen = { assignments: [assignment(before.id, "spending_categories")] };
    const spendingNow = { assignments: [assignment(before.id, "spending_categories"), assignment(before.id, "income_sources")] };
    const unchanged = await recheck({ before, now, fund, from, pair, fundPair: pair, spendingThen, spendingNow: spendingThen });
    assert.equal(unchanged.linked, true);
    assert.deepEqual(unchanged.facts.spending!.kinds, ["expense"]);
    await assert.rejects(recheck({ before, now, fund, from, pair, fundPair: pair, spendingThen, spendingNow }), /The bank entry's spending details changed since the import/);
  });

  test("an entry changed into a transfer whose answer was lost resumes as this import's change", async () => {
    const before = entry("WITHDRAWAL", "5000.00", "2023-04-08");
    const now: ActivityDetails = { ...before, activityType: "TRANSFER_OUT", isUserModified: true };
    const fund = fundRow();
    const resumed = await recheck({ before, now, fund, from: { fundId: fund.id, converted: false } });
    assert.deepEqual([resumed.row, resumed.linked, resumed.converted], [now, false, true]);
    // Before the fund account's transfer was added, or into another type, it's still someone else's change.
    await assert.rejects(recheck({ before, now, fund }), /The bank entry changed since the import/);
    await assert.rejects(recheck({ before, now: { ...before, activityType: "DEPOSIT" }, fund, from: { fundId: fund.id } }), /The bank entry changed since the import/);
  });

  test("a failed row or pair read has a plain retry message and does not change progress", async () => {
    const before = entry("TRANSFER_OUT", "5000.00", "2023-04-08");
    for (const fail of ["rows", "pair"]) {
      await assert.rejects(recheck({ before, fail }), /We couldn't check the bank entries again\. Nothing more was changed\. Try again\./);
    }
  });
});
