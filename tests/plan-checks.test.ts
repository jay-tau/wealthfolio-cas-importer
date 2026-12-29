// The last checks of what an import or holdings save is about to write (#386), on made-up rows and plans.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityImport, ActivityType } from "@wealthfolio/addon-sdk";
import { type AccountPlan, type ChosenAsset, type Choices, type ExistingSnapshot, type PlanInput, planSnapshots, snapshotOf, type StatementHolding } from "../src/cas/holdings.ts";
import type { MappedTransaction } from "../src/cas/mapping.ts";
import { fundRef, type PlannedTransaction, type Status } from "../src/cas/plan.ts";
import type { CasFolio, CasScheme } from "../src/cas/types.ts";
import {
  type Approved,
  checkBankEntries,
  checkParts,
  checkRows,
  checkSave,
  checkSnapshotPlace,
  createdId,
  PLAN_BUG,
  PlanBug,
  snapshotPlace,
} from "../src/cas/plan-checks.ts";
import { proposedId } from "../src/lib/new-accounts.ts";

/** `run` stops at a `PlanBug` whose rule matches. */
const fails = (run: () => unknown, rule: RegExp) => assert.throws(run, (e) => e instanceof PlanBug && e.name === "PlanBug" && rule.test(e.message));

test("the screen's words for a failed check", () => {
  assert.equal(PLAN_BUG, "The add-on found a bug in the import plan and stopped. Please report this issue.");
});

test("an account created for a proposal needs a real ID that no account the review knows has", () => {
  const known = ["funds-1", "bank-1", "created-1"];
  assert.equal(createdId({ id: "created-2" }, known), "created-2");
  // The host can return a non-string ID.
  for (const id of [undefined, null, "", "  ", 7, proposedId("pan:x")]) fails(() => createdId({ id: id as string }, known), /no real ID/);
  fails(() => createdId(undefined, known), /no real ID/);
  // An existing account's, or the one created for another proposal.
  for (const id of ["funds-1", "created-1"]) fails(() => createdId({ id }, known), /an account the review already has/);
});

// The fake import rows omit flags these checks don't read.
const row = (line: number | undefined, accountId: string, activityType: ActivityType, more: Partial<ActivityImport> = {}): ActivityImport => (({
  lineNumber: line, accountId, activityType, date: "2025-04-01", symbol: "", amount: "1000", currency: "INR", ...more,
} satisfies Partial<ActivityImport>) as unknown as ActivityImport);
/** A planned purchase in `fund`, at `line` on, paid from `bank` or with a deposit. */
function purchase(line: number, { fund = "funds-1", bank, status = "new", id = `statement-row-${line}`, more = {} }: {
  fund?: string; bank?: string; status?: Status; id?: string; more?: Partial<MappedTransaction>;
} = {}): PlannedTransaction & { transaction: MappedTransaction & { cash: ActivityImport } } {
  const activity = row(line, fund, "BUY", { symbol: "INFZ90K01FC8", quantity: "10", unitPrice: "100", sourceRecordId: id });
  const cash = row(line + 1, fund, bank ? "TRANSFER_IN" : "DEPOSIT", { sourceRecordId: `${id}:cash` });
  const bankSide = bank && row(line + 2, bank, "TRANSFER_OUT", { sourceRecordId: `${id}:bank` });
  const rows = [activity, cash, ...(bankSide ? [bankSide] : [])];
  return {
    transaction: { amc: "Fictiva Mutual Fund", folio: "91234567", scheme: "Fictiva Flexi Cap Fund", rows: [], activity, cash, ...(bankSide && { bank: bankSide }), ...more },
    rows: rows.map((activity) => ({ activity, errors: [], warnings: [], flagged: status === "duplicate" })),
    status,
  };
}
/** The rows the import sends for `t`, as `importRows` gives them. */
const sends = (t: PlannedTransaction, { force = false, trade = false }: { force?: boolean; trade?: boolean } = {}) =>
  (trade ? t.rows.slice(0, 1) : t.rows).map((r) => (force ? { ...r.activity, forceImport: true } : r.activity));

test("each row of a batch has its own line number, and its own statement row ID in its account", () => {
  const rows = sends(purchase(1));
  checkRows(rows);
  fails(() => checkRows([...rows, { ...rows[0], sourceRecordId: "another" }]), /^Line 1 is in the batch twice\.$/);
  fails(() => checkRows([...rows, { ...rows[0], lineNumber: 9 }]), /^Line 9 has another row's account and statement row ID\.$/);
  fails(() => checkRows([{ ...rows[0], lineNumber: undefined }]), /no line number/);
  fails(() => checkRows([{ ...rows[0], sourceRecordId: undefined }]), /no account or no statement row ID/);
  fails(() => checkRows([{ ...rows[0], sourceRecordId: " " }]), /no account or no statement row ID/);
  fails(() => checkRows([{ ...rows[0], accountId: "" }]), /no account or no statement row ID/);
  // Equal values with their own IDs are fine, and so is one statement row's ID in two accounts.
  checkRows([rows[0], { ...rows[0], lineNumber: 9, sourceRecordId: "statement-row-9" }]);
  checkRows([rows[0], { ...rows[0], lineNumber: 9, accountId: "funds-2" }]);
  // Only rows sent to Wealthfolio must name created accounts.
  const proposed = { ...rows[0], accountId: proposedId("pan:x") };
  checkRows([proposed]);
  fails(() => checkRows([proposed], true), /^Line 1 names a new account that wasn't created\.$/);
  checkRows(rows, true);
});

test("an import sends exactly the transactions approved, each with the rows reviewed", () => {
  const plain = purchase(1);
  // A possible duplicate the user chose to import, and a transaction equal to `plain` with rows of its own.
  const duplicate = purchase(4, { status: "duplicate" });
  const equal = purchase(7);
  const banked = purchase(10, { bank: "bank-1" });
  const approved = new Map<PlannedTransaction, Approved>([
    [plain, { importAnyway: false }], [duplicate, { importAnyway: true }], [equal, { importAnyway: false }], [banked, { importAnyway: false, entryId: "entry-1" }],
  ]);
  const expected = [plain, duplicate, equal, banked];
  const parts: Parameters<typeof checkParts>[0][number][] = [
    { t: plain, rows: sends(plain) },
    { t: duplicate, rows: sends(duplicate, { force: true }) },
    { t: equal, rows: sends(equal) },
    // Its cash goes to the bank entry chosen: only its trade is sent.
    { t: banked, rows: sends(banked, { trade: true }), entry: { row: { id: "entry-1" } } },
  ];
  checkParts(parts, approved, expected);
  const swap = (t: PlannedTransaction, part: Partial<Parameters<typeof checkParts>[0][number]>) => parts.map((p) => (p.t === t ? { ...p, ...part } : p));

  // Not all of them, more, one twice, or one saved already or found in Wealthfolio.
  fails(() => checkParts(parts.slice(1), approved, expected), /^The transaction at line 1 is missing from the batch\.$/);
  fails(() => checkParts(parts, approved, expected.slice(1)), /^The transaction at line 1 isn't one this import approved\.$/);
  fails(() => checkParts(parts, new Map([...approved].slice(1)), expected), /line 1 isn't one this import approved/);
  fails(() => checkParts([...parts, parts[0]], approved, expected), /line 1 is in the batch twice/);
  fails(() => checkParts(parts, approved, expected, new Set([equal])), /line 7 was saved already, or found in Wealthfolio/);

  // Held back, not new, or a merger forced in.
  // Only the presence of held fields matters here.
  const held = purchase(1, { more: { held: [{ folio: {} as CasFolio, scheme: {} as CasScheme }] } });
  fails(() => checkParts([{ t: held, rows: sends(held) }], new Map([[held, { importAnyway: false }]]), [held]), /line 1 is held back/);
  for (const [status, importAnyway] of [["existing", false], ["invalid", false], ["duplicate", false], ["new", true], ["existing", true]] satisfies [Status, boolean][]) {
    const t = purchase(1, { status });
    fails(() => checkParts([{ t, rows: sends(t, { force: importAnyway }) }], new Map([[t, { importAnyway }]]), [t]), /neither new nor a possible duplicate approved/);
  }
  const merger = purchase(1, { status: "duplicate", more: { arriving: { scheme: "", rows: [], activity: row(3, "funds-1", "ADJUSTMENT") } } });
  fails(() => checkParts([{ t: merger, rows: sends(merger, { force: true }) }], new Map([[merger, { importAnyway: true }]]), [merger]), /neither new/);

  // Other rows than those reviewed: one left out, one changed, or the bank's side with a chosen entry.
  fails(() => checkParts(swap(plain, { rows: sends(plain).slice(0, 1) }), approved, expected), /line 1 doesn't send the rows reviewed/);
  fails(() => checkParts(swap(plain, { rows: [{ ...sends(plain)[0], amount: "999" }, sends(plain)[1]] }), approved, expected), /line 1 doesn't send the rows reviewed/);
  fails(() => checkParts(swap(banked, { rows: sends(banked) }), approved, expected), /line 10 doesn't send the rows reviewed/);
  // Forced in without the user's answer, or not forced in with it.
  fails(() => checkParts(swap(plain, { rows: sends(plain, { force: true }) }), approved, expected), /line 1 is forced in without approval/);
  fails(() => checkParts(swap(duplicate, { rows: sends(duplicate) }), approved, expected), /line 4 is forced in without approval, or not forced in with it/);
  // Without the bank entry chosen, with another, or with one where none was chosen.
  fails(() => checkParts(swap(banked, { entry: undefined }), approved, expected), /line 10 doesn't go with the bank entry chosen/);
  fails(() => checkParts(swap(banked, { entry: { row: { id: "entry-2" } } }), approved, expected), /line 10 doesn't go with the bank entry chosen/);
  fails(() => checkParts(swap(plain, { entry: { row: { id: "entry-1" } } }), approved, expected), /line 1 doesn't go with the bank entry chosen/);

  // Two transactions whose rows share line numbers, or one statement row's ID in one account.
  const sameLines = purchase(1, { id: "statement-row-other" });
  fails(() => checkParts([parts[0], { t: sameLines, rows: sends(sameLines) }], new Map([[plain, approved.get(plain)!], [sameLines, { importAnyway: false }]]), [plain, sameLines]), /^Line 1 is in the batch twice\.$/);
  const sameIds = purchase(20, { id: "statement-row-1" });
  fails(() => checkParts([parts[0], { t: sameIds, rows: sends(sameIds) }], new Map([[plain, approved.get(plain)!], [sameIds, { importAnyway: false }]]), [plain, sameIds]), /^Line 20 has another row's account and statement row ID\.$/);
});

test("no transfer of units goes with another transaction's that Wealthfolio's import could link it with", () => {
  // #435: a gift on its own, out of one account or into another, at line `line`.
  const gift = (line: number, accountId: string, activityType: ActivityType): PlannedTransaction => {
    const activity = row(line, accountId, activityType, { symbol: "INFZ90K01FC8", quantity: "10", unitPrice: "100", amount: undefined, sourceRecordId: `statement-row-${line}` });
    return {
      transaction: { amc: "Fictiva Mutual Fund", folio: "91234567", scheme: "Fictiva Flexi Cap Fund", rows: [], activity },
      rows: [{ activity, errors: [], warnings: [], flagged: false }],
      status: "new",
    };
  };
  const approve = (...ts: PlannedTransaction[]) => new Map<PlannedTransaction, Approved>(ts.map((t) => [t, { importAnyway: false }]));
  const batch = (...ts: PlannedTransaction[]) => ts.map((t) => ({ t, rows: sends(t) }));
  const [out, into] = [gift(1, "funds-1", "TRANSFER_OUT"), gift(2, "funds-2", "TRANSFER_IN")];
  fails(() => checkParts(batch(out, into), approve(out, into), [out, into]), /^Line 1 is a transfer Wealthfolio's import could link with line 2, another transaction's\.$/);
  // A gift between two folios sends both sides, which are each other's.
  const pair = { ...out, transaction: { ...out.transaction, receiving: { folio: "92345678", scheme: "Fictiva Flexi Cap Fund", rows: [], activity: into.transaction.activity } }, rows: [...out.rows, ...into.rows] };
  checkParts(batch(pair), approve(pair), [pair]);
  // Another day, or one account: Wealthfolio's import links neither.
  const later = gift(2, "funds-2", "TRANSFER_IN");
  later.transaction.activity.date = "2025-04-02";
  const here = gift(2, "funds-1", "TRANSFER_IN");
  for (const other of [later, here]) checkParts(batch(out, other), approve(out, other), [out, other]);
});

test("a bank entry goes with one transaction's cash, between its trade's account and the bank's", () => {
  const banked = purchase(10, { bank: "bank-1" });
  const entry = { id: "entry-1", accountId: "bank-1" };
  const chosen = (t: PlannedTransaction, more: Partial<Parameters<typeof checkBankEntries>[0][number]> = {}) => [{ t, entry, entryId: "entry-1", ...more }];
  checkBankEntries(chosen(banked));
  // A payout, with the transfers the other way round.
  const payout = purchase(10, { bank: "bank-1" });
  Object.assign(payout.transaction.cash, { activityType: "TRANSFER_OUT" });
  Object.assign(payout.transaction.bank!, { activityType: "TRANSFER_IN" });
  checkBankEntries(chosen(payout));

  // No bank side, two transfers one way, a deposit, both in one account, or the fund's side elsewhere.
  const legs = (cash: Partial<ActivityImport>, bank: Partial<ActivityImport>) => ({
    ...banked, transaction: { ...banked.transaction, cash: { ...banked.transaction.cash, ...cash }, bank: { ...banked.transaction.bank!, ...bank } },
  });
  fails(() => checkBankEntries(chosen(purchase(10))), /line 10 has no transfer in and out for its cash/);
  fails(() => checkBankEntries(chosen(legs({ activityType: "TRANSFER_OUT" }, {}))), /no transfer in and out/);
  fails(() => checkBankEntries(chosen(legs({ activityType: "DEPOSIT" }, {}))), /no transfer in and out/);
  fails(() => checkBankEntries(chosen(legs({}, { accountId: "funds-1" }), { entry: { ...entry, accountId: "funds-1" } })), /transfers aren't between its trade's account and another/);
  fails(() => checkBankEntries(chosen(legs({ accountId: "funds-2" }, {}))), /transfers aren't between its trade's account and another/);
  // Another entry than the one approved, none, or one in another account.
  fails(() => checkBankEntries(chosen(banked, { entryId: "entry-2" })), /doesn't go with the bank entry approved/);
  fails(() => checkBankEntries(chosen(banked, { entryId: undefined })), /doesn't go with the bank entry approved/);
  fails(() => checkBankEntries(chosen(banked, { entry: undefined })), /doesn't go with the bank entry approved/);
  fails(() => checkBankEntries(chosen(banked, { entry: { ...entry, accountId: "bank-2" } })), /bank entry isn't in its bank account/);
  // One entry for two transactions.
  const other = purchase(20, { bank: "bank-1" });
  fails(() => checkBankEntries([...chosen(banked), ...chosen(other)]), /line 20's bank entry is chosen for another transaction too/);

  // With accounts resolved, a new fund account's created ID stays apart from the bank's.
  const proposal = proposedId("pan:x");
  const proposed = purchase(10, { bank: "bank-1", fund: proposal });
  assert.deepEqual(checkBankEntries(chosen(proposed)), [[proposed, entry]]);
  fails(() => checkBankEntries(chosen(proposed), true), /transfer without a real destination account/);
  for (const accountId of ["", proposal]) {
    fails(() => checkBankEntries(chosen(legs({}, { accountId }), { entry: { ...entry, accountId } })), /transfer without a real destination account/);
  }
  const created = purchase(10, { bank: "bank-1", fund: "created-1" });
  checkBankEntries(chosen(created), true);
});

// Holdings plans: demat accounts holding 100 of S, each going to an account, which may hold T.
const S = "INEZ90S01011";
const T = "INEZ90T01012";
const DATE = "2025-03-31";
const share = (isin: string, units: string): StatementHolding => ({ kind: "share", isin, rta: null, rtaCode: null, name: `Share ${isin}`, units, price: "10", value: `${Number(units) * 10}`, cost: null });
const asset = (h: StatementHolding): ChosenAsset => ({ symbol: h.isin!, exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY", providerId: "FAKE", name: `Share ${h.isin}` });
const none: ExistingSnapshot = { date: null, positions: [], cash: {}, later: [] };
/** A snapshot of `date` with 10 of T. */
const holdingT = (date: string): ExistingSnapshot => ({
  date, later: [], cash: { INR: "25" },
  positions: [{ assetId: `asset-${T}`, symbol: T, ref: fundRef(T, "XBOM"), name: `Share ${T}`, units: "10", cost: null, currency: "INR" }],
});
/** One plan per account in `to`, in order, each saving a demat account's 100 of S; `existing` by account. */
const plansFor = (to: string[], { existing = {}, ...more }: Omit<Partial<PlanInput>, "existing"> & { existing?: Record<string, ExistingSnapshot> } = {}) => planSnapshots(
  { date: DATE, investor: "x", leftOut: [], sources: to.map((_, n) => ({ id: `demat|${n}|${n}`, kind: "demat", label: `Demat account ${n}`, holdings: [share(S, "100")] })) },
  { account: (s) => to[Number(s.id.split("|")[1])], asset, existing: (id) => existing[id] ?? none, remembered: () => new Map(), heldElsewhere: () => [], accountName: (id) => id, ...more },
);
const noChoices = (): Choices => ({ flipped: new Set<string>(), costs: new Map<string, string>() });
/** A save of `plans` as the review approved them. */
const batch = (plans: AccountPlan[], more: Partial<Parameters<typeof checkSave>[0]> = {}): Parameters<typeof checkSave>[0] => ({
  plans,
  choices: new Map(plans.map((p) => [p.accountId, noChoices()])),
  expected: plans,
  approved: new Map(plans.map((p) => [p.accountId, noChoices()])),
  replaces: () => false,
  saved: new Set<string>(),
  accountOf: (id: string) => id,
  ...more,
});

test("a holdings save is checked before anything is written, and gives each plan's snapshot", () => {
  const [a, b] = plansFor(["A", "B"]);
  const snapshots = checkSave(batch([a, b]));
  assert.deepEqual([...snapshots], [[a, snapshotOf(a, noChoices())], [b, snapshotOf(b, noChoices())]]);

  // Not all of the plans approved, another, one twice, or one saved already.
  fails(() => checkSave(batch([a, b], { plans: [a] })), /^A snapshot approved for saving is missing from the save\.$/);
  fails(() => checkSave(batch([a, b], { expected: [a] })), /^Snapshot 2 of 2 isn't one this save approved\.$/);
  fails(() => checkSave(batch([a, b], { plans: [a, b, a] })), /^Snapshot 3 of 3 is in the save twice\.$/);
  fails(() => checkSave(batch([a, b], { saved: new Set(["B"]) })), /^Snapshot 2 of 2 was saved already\.$/);
  // No choices, or other choices than approved.
  fails(() => checkSave(batch([a, b], { choices: new Map([["A", noChoices()]]) })), /^Snapshot 2 of 2 has no choices\.$/);
  for (const other of [
    { ...noChoices(), flipped: new Set(["x"]) },
    { ...noChoices(), costs: new Map([["x", "5"]]) },
    { ...noChoices(), keep: new Map([["x", true]]) },
    { ...noChoices(), replace: new Map([["x", true]]) },
  ]) {
    fails(() => checkSave(batch([a, b], { choices: new Map([["A", noChoices()], ["B", other]]) })), /^Snapshot 2 of 2 isn't saved with the choices approved\.$/);
  }
  fails(() => checkSave(batch([a, b], { approved: new Map([["A", noChoices()]]) })), /Snapshot 2 of 2 isn't saved with the choices approved/);
  // A snapshot that can't be worked out.
  const broken = { ...b, positions: b.positions.map((p) => ({ ...p, asset: undefined })) };
  fails(() => checkSave(batch([a, broken])), /^Snapshot 2 of 2 couldn't be worked out\.$/);
});

test("a save that replaces holdings saved on its date needs the user's Replace answer, kept for a retry", () => {
  const [a] = plansFor(["A"], { existing: { A: holdingT(DATE) } });
  // Replace is false in the review's same-date answers: Keep is true.
  const answers = (answer: boolean | undefined) => (plan: AccountPlan) => new Map(answer === undefined ? [] : [["A", answer]]).get(plan.accountId) === false;
  checkSave(batch([a], { replaces: answers(false) }));
  fails(() => checkSave(batch([a], { replaces: answers(true) })), /^Snapshot 1 of 1 replaces holdings saved on its date without the user's Replace answer\.$/);
  fails(() => checkSave(batch([a], { replaces: answers(undefined) })), /without the user's Replace answer/);
  // A retry goes by what the save it goes on with was approved for, after the review's answers clear.
  checkSave(batch([a], { replaces: (plan) => new Set(["A"]).has(plan.accountId) }));
  // An earlier snapshot isn't replaced: no answer is needed.
  const [later] = plansFor(["A"], { existing: { A: holdingT("2025-02-28") } });
  checkSave(batch([later]));
});

test("a holdings save has no question left and changes something", () => {
  // T, which an earlier import of the demat account added, is no longer listed: keep it or set it to zero.
  const [a] = plansFor(["A"], { existing: { A: holdingT("2025-02-28") }, remembered: () => new Map([[fundRef(T, "XBOM"), [T]]]) });
  const t = a.positions.find((p) => p.ref === fundRef(T, "XBOM"))!;
  assert.equal(t.ask!.kind, "missing");
  fails(() => checkSave(batch([a])), /^Snapshot 1 of 1 has a question left\.$/);
  const keep = { ...noChoices(), keep: new Map([[t.key, true]]) };
  checkSave(batch([a], { choices: new Map([["A", keep]]), approved: new Map([["A", keep]]) }));
  // Every holding skipped: nothing to save.
  const [skipped] = plansFor(["A"], { asset: () => undefined });
  fails(() => checkSave(batch([skipped])), /^Snapshot 1 of 1 changes nothing\.$/);
});

test("no two snapshots of a save go to one account and date, a new account going by its proposal until it's created", () => {
  const x = proposedId("holdings-source:x");
  const y = proposedId("holdings-source:y");
  const [a, b, c] = plansFor(["A", x, y]);
  checkSave(batch([a, b, c]));
  // X's account was created as A's, or both proposals as one account.
  fails(() => checkSave(batch([a, b, c], { accountOf: (id) => (id === x ? "A" : id) })), /^Snapshot 2 of 3 goes to the account and date of another\.$/);
  fails(() => checkSave(batch([a, b, c], { accountOf: (id) => (id === a.accountId ? id : "created-1") })), /^Snapshot 3 of 3 goes to the account and date of another\.$/);
});

test("right before a snapshot is saved, its account is real and its place isn't another's, kept or saved already", () => {
  const taken = [snapshotPlace("B", DATE), snapshotPlace("A", "2025-02-28")];
  checkSnapshotPlace("A", DATE, taken);
  for (const id of ["", " ", proposedId("holdings-source:x")]) fails(() => checkSnapshotPlace(id, DATE, taken), /^A snapshot was about to be saved without a real account\.$/);
  fails(() => checkSnapshotPlace("B", DATE, taken), /^A snapshot was about to be saved where another goes, or was kept or saved already\.$/);
  fails(() => checkSnapshotPlace("A", "2025-02-28", taken), /where another goes/);
});
