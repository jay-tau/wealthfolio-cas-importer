// What the detailed Review screen counts, from the planned transactions: each statement row's outcome,
// each fund's new transactions and units after importing, the statement's transactions by what
// happens to them, the bank movements, and the bank entries that may be them.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ActivityDetails, ActivityImport, ActivityType } from "@wealthfolio/addon-sdk";
import type { EntryFacts } from "../src/cas/bank-entries.ts";
import { format } from "../src/cas/decimal.ts";
import type { FundAsset, MappingInput } from "../src/cas/mapping.ts";
import { mapStatement } from "../src/cas/mapping.ts";
import { bankMatches, fundRef, fundRefs, importRows, indexActivities, planImport, type PlannedTransaction, RECORD_PREFIX, rowsOf } from "../src/cas/plan.ts";
import { type BankPair, bankMovements, bankPairs, blockedRowWarnings, breakdown, describes, distinctNotes, type DuplicateState, fundGroups, houseWords, plannedOf, rowUnits, sends, unitsDiffer } from "../src/cas/review.ts";
import type { CasData, CasFolio, CasScheme, CasTransaction, TransactionType } from "../src/cas/types.ts";

const tx = (date: string, type: TransactionType, amount: string | null, units: string | null = null, nav: string | null = null, extra: Partial<CasTransaction> = {}): CasTransaction => ({
  date, description: type, amount, units, nav, balance: null, type, dividend_rate: null, gift_folio: null, ...extra,
});
const scheme = (name: string, transactions: CasTransaction[], extra: Partial<CasScheme> = {}): CasScheme => ({
  scheme: name, advisor: "DIRECT", rta_code: name, rta: "CAMS", type: "N/A", isin: `INF-${name}`, amfi: null, nominees: [],
  open: "0", close: "0", close_calculated: "0", valuation: { date: "2025-03-31", nav: "10", cost: null, value: "0" }, transactions, ...extra,
});
const folio = (number: string, schemes: CasScheme[], extra: Partial<CasFolio> = {}): CasFolio => ({ folio: number, amc: "Fictiva Mutual Fund", name: null, PAN: "ABCDE1234F", KYC: null, PANKYC: null, schemes, ...extra });
const statement = (...folios: CasFolio[]): CasData => ({
  statement_period: { from: "01-Apr-2023", to: "31-Mar-2025" },
  folios,
  investor_info: { name: "", email: "", address: "", mobile: "" },
  cas_type: "DETAILED",
  file_type: "CAMS",
  parse_warnings: [],
});
const asset = (s: CasScheme): FundAsset => ({ symbol: s.rta_code.toLowerCase(), exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "MUTUALFUND" });
const ACCOUNT = "account-1";
const BANK = "bank-1";

/** Wealthfolio's checkImport, without its duplicate check: every row valid. */
const check = (rows: ActivityImport[]) => rows.map((row) => ({ ...row }));
const profiles = new Map<string, string>();
let id = 0;
type Entry = Omit<ActivityDetails, "date"> & { date: Date | string };
type StoredEntry = Omit<Partial<Entry>, "quantity" | "unitPrice" | "amount" | "tax" | "comment" | "exchangeMic" | "sourceRecordId"> &
  Pick<ActivityImport, "quantity" | "unitPrice" | "amount" | "tax"> &
  { comment?: string | null; exchangeMic?: string | null; sourceRecordId?: string | null; sourceGroupId?: string | null };
/** How Wealthfolio returns an imported row, with the add-on's row ID unless `byHand`. */
// Fake host rows omit fields the tests don't read; their date also varies across SDK versions.
const stored = (row: ActivityImport, byHand = false): ActivityDetails => {
  if (row.symbol) profiles.set(`uuid-${row.symbol}`, fundRef(row.symbol, row.exchangeMic));
  return ({
    id: `activity-${++id}`, accountId: row.accountId, activityType: row.activityType, subtype: row.subtype ?? null, status: "POSTED",
    date: `${row.date}T00:00:00+00:00`, quantity: row.quantity ?? null, unitPrice: row.unitPrice ?? null, amount: row.amount ?? null,
    fee: null, tax: row.tax ?? null, currency: row.currency, needsReview: false, comment: null,
    assetId: row.symbol ? `uuid-${row.symbol}` : "", assetSymbol: row.symbol ? row.symbol.toUpperCase() : "", exchangeMic: row.exchangeMic ?? null,
    sourceGroupId: row.sourceGroupId ?? null, sourceRecordId: byHand ? null : `${RECORD_PREFIX}${row.sourceRecordId}`,
  } satisfies StoredEntry) as unknown as ActivityDetails;
};
/** A bank entry, as a bank statement's import records one. */
const entry = (entryId: string, activityType: ActivityType, amount: string, date: string, comment?: string, extra: Partial<Entry> = {}): ActivityDetails => (({
  id: entryId, accountId: BANK, activityType, subtype: null, status: "POSTED", date: `${date}T00:00:00+00:00`, quantity: null, unitPrice: null,
  amount, fee: null, currency: "INR", needsReview: false, comment, assetId: "", assetSymbol: "", ...extra,
} satisfies Partial<Entry>) as unknown as ActivityDetails);

/** The plan for `data`, with every scheme confirmed and in `ACCOUNT` unless `skip` says otherwise. */
function planFor(data: CasData, { existing = [], bank, skip = () => false, covered = () => true, unbalanced = () => false }: {
  existing?: ActivityDetails[]; bank?: string; skip?: (f: CasFolio, s: CasScheme) => boolean;
  covered?: (f: CasFolio, s: CasScheme) => boolean; unbalanced?: (f: CasFolio, s: CasScheme) => boolean;
} = {}) {
  const target = (f: CasFolio, s: CasScheme) => (skip(f, s) ? undefined : { accountId: ACCOUNT, asset: asset(s), bankAccountId: bank });
  const funds = fundRefs(data.folios.flatMap((f) => f.schemes.map(asset)), profiles);
  const activities = indexActivities(existing, funds);
  const mapping = mapStatement(data, {
    target: (f, s) => {
      const t = target(f, s);
      return t && { ...t, openingCovered: covered(f, s), importUnbalanced: unbalanced(f, s) };
    },
    alreadyImported: activities.has,
    hasRecord: activities.hasRecord,
  });
  const plan = planImport(mapping, existing, check(rowsOf(mapping)), funds);
  return { mapping, plan, planned: plannedOf(plan), target, funds, existing };
}

const sip = (date: string, amount = "4999.75", units = "103.088", nav = "48.5000") => [
  tx(date, "PURCHASE_SIP", amount, units, nav),
  tx(date, "STAMP_DUTY_TAX", "0.25"),
];

test("Review gives cleanup advice even when the fund is missing its opening units", () => {
  const sale = tx("2024-01-20", "REDEMPTION", "-1000", "-10", "100", { description: "Trxn reversed based on Inst. from your Bank" });
  const prior = { open: "15", close: "5", close_calculated: "5" };
  const earlier = planFor(statement(folio("F1", [scheme("A", [sale], prior)])));
  const existing = [stored(earlier.mapping.transactions[0].activity)];
  const reversal: CasTransaction = { ...sale, type: "REVERSAL" };
  const data = statement(folio("F1", [scheme("A", [reversal], prior)]));
  const { mapping, planned } = planFor(data, { existing, covered: () => false });
  const counts = breakdown({ mapping, planned, sent: () => false, why: () => "answers" });
  assert.equal(counts.earlier, 1);
  assert.equal(counts.toImport, 0);
  assert.deepEqual(counts.leftOut, []);
  const [note] = blockedRowWarnings(mapping.warnings);
  assert.deepEqual(note.rows, [reversal]);
  assert.match(note.message, /A saved Wealthfolio row may be the sale or cash from an earlier import of this reversal/);
  assert.deepEqual(blockedRowWarnings(planFor(data, { existing }).mapping.warnings), []);
});

test("a saved sale in another fund can match a blocked reversal's row ID without proving its origin", () => {
  const sale = tx("2024-01-20", "REDEMPTION", "-1000", "-10", "100");
  const balances = { open: "15", close: "5", close_calculated: "5" };
  const dataFor = (fund: string, row: CasTransaction) => statement(folio("F1", [scheme(fund, [row], balances)]));
  const activityOf = (fund: string) => planFor(dataFor(fund, sale)).mapping.transactions[0].activity;
  const saved = activityOf("B");
  assert.notEqual(saved.symbol, activityOf("A").symbol);
  assert.equal(saved.sourceRecordId, activityOf("A").sourceRecordId);
  const reversal: CasTransaction = { ...sale, type: "REVERSAL", description: "Trxn reversed based on Inst. from your Bank" };
  const { mapping, plan } = planFor(dataFor("A", reversal), { existing: [stored(saved)], covered: () => false });
  assert.deepEqual(plan, []);
  const [warning] = blockedRowWarnings(mapping.warnings);
  assert.match(warning.message, /Delete the sale and cash only after confirming the fund and checking that those rows came from this reversal\./);
});

describe("row outcomes", () => {
  test("every row but event-only rows and charges added to a transaction, with its transaction or why it's left out", () => {
    const data = statement(folio("F1", [
      scheme("A", [...sip("2023-04-10"), tx("2023-04-11", "STAMP_DUTY_TAX", "0.25"), tx("2023-05-01", "MISC", null, null, null, { description: "Registration of nominee" })]),
      scheme("B", [tx("2023-06-01", "PURCHASE", "1000", "10", "100"), tx("2023-06-03", "REVERSAL", "-1000", "-10", "100")], { close: "0", close_calculated: "0" }),
      scheme("C", [tx("2023-07-01", "PURCHASE", "1000", "10", "100")], { close: "10", close_calculated: "10" }),
      scheme("D", [tx("2023-08-01", "PURCHASE", "1000", "10", "100")], { open: "5", close: "15", close_calculated: "15" }),
    ]));
    const { mapping } = planFor(data, { skip: (f, s) => s.scheme === "C", covered: (f, s) => s.scheme !== "D" });
    assert.deepEqual(
      mapping.outcomes.map((o) => [o.scheme.scheme, o.row.type, o.transaction ? "transaction" : o.leftOut!.kind]),
      [
        ["A", "PURCHASE_SIP", "transaction"],
        ["A", "STAMP_DUTY_TAX", "row"],
        ["B", "PURCHASE", "reversal"],
        ["B", "REVERSAL", "reversal"],
        ["C", "PURCHASE", "unchosen"],
        ["D", "PURCHASE", "opening"],
      ],
    );
    assert.equal(mapping.outcomes[0].transaction, mapping.transactions[0]);
  });

  test("a fund whose rows don't add up holds back its transactions, unless imported anyway", () => {
    const data = statement(folio("F1", [scheme("A", [tx("2023-06-01", "PURCHASE", "1000", "10", "100")], { close: "12", close_calculated: "10" })]));
    const held = planFor(data);
    assert.deepEqual(held.plan.map((t) => t.status), ["held"]);
    assert.equal(held.mapping.outcomes[0].transaction, held.plan[0].transaction);
    // Held back, its rows aren't checked or imported.
    assert.deepEqual([rowsOf(held.mapping), importRows(held.plan, () => true)], [[], []]);
    const { activity, cash } = held.plan[0].transaction;
    const [matched] = planFor(data, { existing: [stored(activity), stored(cash!)] }).plan;
    assert.equal(matched.status, "existing");
    assert.equal(sends(matched, () => true), false);
    assert.deepEqual(importRows([matched], () => true), []);
    assert.deepEqual(planFor(data, { unbalanced: () => true }).plan.map((t) => t.status), ["new"]);
    const bank = [entry("bank-buy", "WITHDRAWAL", "1000", "2023-06-01")];
    assert.equal(bankMatches(planFor(data, { bank: BANK }).plan, bank, new Set(), "UTC").size, 0);
    assert.equal(bankMatches(planFor(data, { bank: BANK, unbalanced: () => true }).plan, bank, new Set(), "UTC").size, 1);
  });

  test("a merger's two rows share one transaction", () => {
    const data = statement(folio("F1", [
      scheme("OLD", [tx("2024-01-05", "SWITCH_OUT_MERGER", "-1000", "-10", "100")], { open: "10", close: "0", close_calculated: "0" }),
      scheme("NEW", [tx("2024-01-05", "SWITCH_IN_MERGER", "1000", "20", "50")], { close: "20", close_calculated: "20" }),
    ]));
    const { mapping } = planFor(data);
    assert.equal(mapping.transactions.length, 1);
    assert.deepEqual(mapping.outcomes.map((o) => o.transaction === mapping.transactions[0]), [true, true]);
  });
});

describe("funds", () => {
  test("a row's units: trades, transfers, reinvested dividends and conversions; cash has none", () => {
    const units = (row: ActivityImport) => (rowUnits({ symbol: "x", quantity: "2.5", ...row }) ? format(rowUnits({ symbol: "x", quantity: "2.5", ...row })!) : undefined);
    // The fake rows omit import flags rowUnits doesn't read.
    assert.deepEqual(
      ([{ activityType: "BUY" }, { activityType: "SELL" }, { activityType: "TRANSFER_IN" }, { activityType: "TRANSFER_OUT" },
        { activityType: "DIVIDEND", subtype: "DRIP" }, { activityType: "DIVIDEND" }, { activityType: "ADJUSTMENT", subtype: "CONVERSION_IN" },
        { activityType: "ADJUSTMENT", subtype: "conversion-out" }, { activityType: "DEPOSIT", symbol: "" }] satisfies (Partial<ActivityImport> & Pick<ActivityImport, "activityType">)[] as ActivityImport[]).map(units),
      ["2.5", "-2.5", "2.5", "-2.5", "2.5", undefined, "2.5", "-2.5", undefined],
    );
  });

  test("each fund counts its new and earlier transactions, and its units after importing match the statement", () => {
    const rows = [...sip("2023-04-10"), ...sip("2023-05-10"), tx("2023-06-01", "REDEMPTION", "-1000.00", "-20.000", "50")];
    const data = statement(folio("F1", [scheme("A", rows, { close: "186.176", close_calculated: "186.176" })]));
    const first = planFor(data);
    // The first SIP is in Wealthfolio already, from an earlier import.
    const existing = first.plan[0].rows.map((r) => stored(r.activity));
    const { mapping, planned, plan, target, funds } = planFor(data, { existing });
    const [group] = fundGroups({ data, mapping, planned, sent: (t) => sends(t, () => false), target, existing, funds, timeZone: "UTC" });
    assert.deepEqual([group.key, group.sent, group.before, group.other, group.forced, format(group.after!), format(group.statement)],
      [`${ACCOUNT}|${fundRef("a", "XBOM")}`, 2, 1, 0, 0, "186.176", "186.176"]);
    assert.equal(unitsDiffer(group), false);
    assert.deepEqual(plan.map((t) => t.status), ["existing", "new", "new"]);
  });

  test("a possible duplicate imported anyway adds its units, so they differ from the statement's", () => {
    const data = statement(folio("F1", [scheme("A", [tx("2023-06-01", "PURCHASE", "1000", "10", "100")], { close: "10", close_calculated: "10" })]));
    // The same purchase entered by hand, without its cash.
    const existing = [stored(planFor(data).plan[0].transaction.activity, true)];
    const { mapping, planned, plan, target, funds } = planFor(data, { existing });
    assert.equal(plan[0].status, "duplicate");
    const groupsWith = (yes: boolean) => fundGroups({ data, mapping, planned, sent: (t) => sends(t, () => yes), target, existing, funds, timeZone: "UTC" })[0];
    assert.deepEqual([groupsWith(false).sent, groupsWith(false).other, format(groupsWith(false).after!)], [0, 1, "10"]);
    const forced = groupsWith(true);
    assert.deepEqual([forced.sent, forced.forced, format(forced.after!), unitsDiffer(forced)], [1, 1, "20", true]);
  });

  test("an accepted duplicate gift counts for both accounts, whichever folio comes first", () => {
    for (const receiverFirst of [false, true]) {
      const giving = folio("11111", [scheme("A", [tx("2024-06-03", "GIFT_OUT", "-500", "-10", "50", { gift_folio: "22222" })], { open: "10" })]);
      const receiving = folio("22222", [scheme("A", [tx("2024-06-03", "GIFT_IN", "500", "10", "50", { gift_folio: "11111" })], { close: "10", close_calculated: "10" })]);
      const data = statement(...(receiverFirst ? [receiving, giving] : [giving, receiving]));
      const target = (f: CasFolio, s: CasScheme) => ({ accountId: f.folio, asset: asset(s), openingCovered: true });
      // Gift mapping doesn't call alreadyImported.
      const mapping = mapStatement(data, ({ target } satisfies Pick<MappingInput, "target">) as MappingInput);
      assert.equal(mapping.transactions.length, 1);
      const existing = [stored({ ...mapping.transactions[0].activity, activityType: "BUY", date: "2023-01-01" }, true)];
      const funds = fundRefs([asset(giving.schemes[0])], profiles);
      const plan = planImport(mapping, existing, check(rowsOf(mapping)).map((r) => ({ ...r, duplicateOfId: "host-duplicate" })), funds);
      assert.equal(plan[0].status, "duplicate");
      const groups = fundGroups({ data, mapping, planned: plannedOf(plan), sent: (t) => sends(t, () => true), target, existing, funds, timeZone: "UTC" });
      assert.deepEqual(groups.map((g) => [g.accountId, g.sent, g.forced, format(g.after!)]).sort(), [["11111", 1, 1, "0"], ["22222", 1, 1, "10"]]);
    }
  });

  test("a fund whose rows don't add up, imported anyway, says so", () => {
    const data = statement(folio("F1", [scheme("A", [tx("2023-06-01", "PURCHASE", "1000", "10", "100")], { close: "12", close_calculated: "10" })]));
    const { mapping, planned, target, funds } = planFor(data, { unbalanced: () => true });
    const [group] = fundGroups({ data, mapping, planned, sent: (t) => sends(t, () => false), target, existing: [], funds, timeZone: "UTC" });
    assert.deepEqual([group.unbalanced, format(group.after!), format(group.statement), unitsDiffer(group)], [true, "10", "12", true]);
  });

  test("a fund imported with its difference doesn't say so for another fund house's fund of its folio number and printed name", () => {
    const purchase = () => [tx("2023-06-01", "PURCHASE", "1000", "10", "100")];
    const data = statement(
      folio("F1", [scheme("A", purchase(), { close: "10", close_calculated: "10" })]),
      folio("F1", [scheme("A", purchase(), { isin: "INF-TB-A", rta_code: "TBA", close: "12", close_calculated: "10" })], { amc: "Testbridge Mutual Fund" }),
    );
    const { mapping, planned, target, funds } = planFor(data, { unbalanced: (f) => f.amc === "Testbridge Mutual Fund" });
    assert.deepEqual(mapping.warnings.filter((w) => w.unbalanced).map((w) => [w.amc, w.folio, w.scheme]), [["Testbridge Mutual Fund", "F1", "A"]]);
    const groups = fundGroups({ data, mapping, planned, sent: (t) => sends(t, () => false), target, existing: [], funds, timeZone: "UTC" });
    assert.deepEqual(groups.map((g) => [g.asset.symbol, g.sent, g.unbalanced]), [["a", 1, false], ["tba", 1, true]]);
  });
});

describe("the statement's transactions", () => {
  test("their parts add up to the total, whatever keeps each row out", () => {
    const data = statement(
      folio("F1", [
        scheme("A", [tx("2023-06-01", "PURCHASE", "1000", "10", "100"), tx("2023-06-02", "PURCHASE", "1000", "10", "100")], { close: "20", close_calculated: "20" }),
        scheme("B", [tx("2023-06-01", "PURCHASE", "1000", "10", "100")], { open: "5", close: "15", close_calculated: "15" }),
        scheme("C", [tx("2023-07-01", "PURCHASE", "1000", "10", "100"), tx("2023-07-02", "REVERSAL", "-1000", "-10", "100")]),
        scheme("D", [tx("2023-08-01", "PURCHASE", "1000", "10", "100")], { close: "12", close_calculated: "10" }),
        scheme("E", [tx("2023-09-01", "PURCHASE", "1000", "10", "100")], { close: "10", close_calculated: "10" }),
      ]),
      folio("F2", [scheme("F", [tx("2023-09-01", "PURCHASE", "1000", "10", "100")], { close: "10", close_calculated: "10" })]),
      folio("F3", [scheme("G", [tx("2023-09-01", "PURCHASE", "1000", "10", "100")], { close: "10", close_calculated: "10" })]),
    );
    const existing = [stored(planFor(data).plan[0].transaction.activity), stored(planFor(data).plan[0].transaction.cash!)];
    const { mapping, planned } = planFor(data, {
      existing,
      skip: (f, s) => ["E", "F", "G"].includes(s.scheme),
      covered: (f, s) => s.scheme !== "B",
    });
    const b = breakdown({
      mapping,
      planned,
      sent: (t) => sends(t, () => false),
      why: (f, s) => (s.scheme === "E" ? "skipped" : f.folio === "F2" ? "notImported" : "answers"),
    });
    const { leftOut, ...counts } = b;
    assert.deepEqual(counts, {
      total: 9, toImport: 1, before: 1, duplicates: 0, skippedDuplicates: 0, importedDuplicates: 0, otherDuplicates: 0,
      answers: 1, earlier: 1, skipped: 1, notImported: 1, unbalanced: 1, skippedUnbalanced: 0,
    });
    assert.deepEqual(leftOut.map((l) => [l.row.scheme.scheme, l.kind]), [["C", "reversal"], ["C", "reversal"]]);
    assert.equal(Object.values(counts).slice(1).reduce((a, n) => a + n, 0) + leftOut.length, b.total);
    // Skipped by the answer, D's rows are counted as such.
    const answered = breakdown({
      mapping, planned, sent: (t) => sends(t, () => false), why: () => "answers", skipsHeld: (t) => t.transaction.scheme === "D",
    });
    assert.deepEqual([answered.unbalanced, answered.skippedUnbalanced], [0, 1]);
  });

  test("possible duplicates are counted as waiting for an answer, skipped or imported by it, or never asked about", () => {
    const data = statement(folio("F1", [
      scheme("A", [tx("2023-06-01", "PURCHASE", "1000", "10", "100")], { close: "10", close_calculated: "10" }),
      scheme("B", [tx("2023-06-01", "PURCHASE", "2000", "20", "100")], { close: "20", close_calculated: "20" }),
    ]));
    // Wealthfolio has both purchases, entered by hand: each is a possible duplicate.
    const first = planFor(data).plan;
    const existing = first.flatMap((t) => [stored(t.transaction.activity, true), stored(t.transaction.cash!, true)]);
    const { mapping, planned } = planFor(data, { existing });
    const plan = [...planned.values()];
    const count = (state: (t: PlannedTransaction) => DuplicateState | undefined, sentToo: (t: PlannedTransaction) => boolean = () => false) => {
      const b = breakdown({ mapping, planned, sent: sentToo, why: () => "answers", duplicate: (t) => (plan.includes(t) ? state(t) : undefined) });
      return [b.toImport, b.before, b.duplicates, b.skippedDuplicates, b.importedDuplicates, b.otherDuplicates];
    };
    const [a] = plan;
    assert.deepEqual(plan.map((t) => t.status), ["existing", "existing"]);
    assert.deepEqual(count(() => "open"), [0, 0, 2, 0, 0, 0]);
    assert.deepEqual(count((t) => (t === a ? "skipped" : "open")), [0, 0, 1, 1, 0, 0]);
    assert.deepEqual(count((t) => (t === a ? "imported" : "skipped"), (t) => t === a), [0, 0, 0, 1, 1, 0]);
    // Not asked about: what Wealthfolio has already is skipped.
    assert.deepEqual(count(() => "never"), [0, 2, 0, 0, 0, 0]);
  });
});

describe("bank entries", () => {
  test("a fund house's own words in a description, not a bank's of the same name", () => {
    assert.deepEqual(houseWords("PPFAS Mutual Fund"), ["PPFAS"]);
    assert.deepEqual(houseWords("Fictiva Bank Mutual Fund"), ["FICTIVA"]);
    assert.deepEqual(houseWords("ICICI Prudential Mutual Fund"), ["ICICI", "PRUDENTIAL"]);
    assert.equal(describes("ACH D- FICTIVA MF SIP", "Fictiva Mutual Fund"), "house");
    assert.equal(describes("NACH DR PPFAS MF", "PPFAS Mutual Fund"), "house");
    assert.equal(describes("UPI/ICICIPRU SIP", "ICICI Prudential Mutual Fund"), "house");
    assert.equal(describes("NEFT DR HDFC BANK SALARY", "HDFC Mutual Fund"), undefined);
    assert.equal(describes("NEFT OTHER BANK SALARY", "Fictiva Bank Mutual Fund"), undefined);
    assert.equal(describes("NEFT OTHER BANK MF", "Fictiva Bank Mutual Fund"), "funds");
    for (const [bank, house] of [["HDFCBANK", "HDFC"], ["ICICIBANK", "ICICI Prudential"], ["AXISBANK", "Axis"]]) {
      assert.equal(describes(`NEFT ${bank} SALARY`, `${house} Mutual Fund`), undefined);
    }
    for (const [description, house] of [["NACH HDFCLIFE INSURANCE PREMIUM", "HDFC"], ["NACH ICICIPRULIFE PREMIUM", "ICICI Prudential"], ["LIC INSURANCE PREMIUM", "LIC"]]) {
      assert.equal(describes(description, `${house} Mutual Fund`), undefined);
    }
    // A fund house's word run together with anything but a fund suffix is another company's: an insurer's, a broker's.
    for (const [description, house] of [
      ["NACH HDFCLIFE", "HDFC"], ["NACH ICICIPRULIFE", "ICICI Prudential"], ["ACH HDFCERGO", "HDFC"],
      ["ICICILOMBARD GIC", "ICICI Prudential"], ["SBILIFE", "SBI"], ["SBICARD", "SBI"], ["KOTAKLIFE", "Kotak Mahindra"],
      ["AXISMAXLIFE", "Axis"], ["TATAAIA", "Tata"], ["BAJAJALLIANZ", "Bajaj"], ["HDFCSEC", "HDFC"], ["ICICIDIRECT", "ICICI Prudential"],
      ["NEFT SBIN0001234", "SBI"], ["HDFCINDIAMF", "HDFC"],
    ]) {
      assert.equal(describes(description, `${house} Mutual Fund`), undefined, description);
    }
    for (const [description, house] of [
      ["NACH HDFC LIFE", "HDFC"], ["SBI LIFE POLICY", "SBI"], ["HDFC ERGO", "HDFC"], ["ICICI LOMBARD", "ICICI Prudential"],
      ["NACH SBI CARD", "SBI"], ["NEFT HDFC SEC", "HDFC"], ["UPI ICICI DIRECT", "ICICI Prudential"], ["NACH TATA AIA", "Tata"],
      ["NACH BAJAJ ALLIANZ", "Bajaj"], ["NEFT KOTAK MAHINDRA BANK LTD", "Kotak Mahindra"], ["NEFT KOTAK MAHINDRABANK", "Kotak Mahindra"],
      ["ADITYA BIRLA SUN LIFE INSURANCE", "Aditya Birla Sun Life"],
    ]) {
      assert.equal(describes(description, `${house} Mutual Fund`), undefined, description);
    }
    for (const [description, house] of [
      ["ICICIPRUAMC SIP", "ICICI Prudential"], ["SBIMF SIP", "SBI"], ["NACH KOTAK MAHINDRA MF", "Kotak Mahindra"], ["HDFCMFSIP", "HDFC"],
      ["NACH NIPPONINDIAMF", "Nippon India"], ["ACH MIRAEASSET", "Mirae Asset"], ["AXISMF", "Axis"], ["KOTAKMF", "Kotak Mahindra"],
      ["DSPMF", "DSP"], ["UTIMF", "UTI"], ["PPFAS", "PPFAS"], ["ADITYABIRLASUNLIFEMF", "Aditya Birla Sun Life"],
      ["HDFC DIRECT SIP", "HDFC"], ["ICICI PRU DIRECT SIP", "ICICI Prudential"],
    ]) {
      assert.equal(describes(description, `${house} Mutual Fund`), "house", description);
    }
    assert.equal(describes("NACH ADITYA BIRLA SUN LIFE SIP", "Aditya Birla Sun Life Mutual Fund"), "house");
    assert.equal(describes("NACH HDFCLIFE INSURANCE PREMIUM MF", "HDFC Mutual Fund"), "funds");
    assert.equal(describes("LIC INSURANCE PREMIUM mutual fund", "LIC Mutual Fund"), "funds");
    assert.equal(describes("BSE STAR MF", "HDFC Mutual Fund"), "funds");
    assert.equal(describes("Mutual Fund purchase", "HDFC Mutual Fund"), "funds");
    assert.equal(describes("UPI/RENT SHARE", "Fictiva Mutual Fund"), undefined);
    assert.equal(describes(null, "Fictiva Mutual Fund"), undefined);
  });

  /** Descriptions that have a fund house's word but name a bank, a place or another company. */
  const notTheHouse = [
    ["IMPS/P2A/618412345678/R KUMAR/BANK OF BARODA", "Baroda BNP Paribas Mutual Fund"],
    ["NACH BAJAJ FINANCE LTD EMI", "Bajaj Finserv Mutual Fund"],
    ["POS 4321 DMART NAVI MUMBAI", "Navi Mutual Fund"],
    ["UPI TATA PLAY RECHARGE", "Tata Mutual Fund"],
    ["NEFT TATA CAPITAL LOAN EMI", "WhiteOak Capital Mutual Fund"],
    ["NEFT JM FINANCIAL SERVICES", "JM Financial Mutual Fund"],
  ];

  test("a bank, a place or another company named with a fund house's word doesn't name the fund house", () => {
    for (const [description, amc] of notTheHouse) assert.equal(describes(description, amc), undefined, description);
    for (const [description, amc] of [
      // Another company of the same group, or of the house's shared word, with no loan or service word.
      ["UPI TATA PLAY", "Tata Mutual Fund"], ["NEFT TATA CAPITAL", "Tata Mutual Fund"], ["NEFT TATA CAPITAL", "WhiteOak Capital Mutual Fund"],
      ["NACH BAJAJ FINANCE", "Bajaj Finserv Mutual Fund"], ["NACH NAVI FINSERV", "Navi Mutual Fund"], ["NACH NAVI FINSERV", "Bajaj Finserv Mutual Fund"],
      ["NEFT ADITYA BIRLA CAPITAL", "Aditya Birla Sun Life Mutual Fund"], ["NACH HDFC LIFE", "Aditya Birla Sun Life Mutual Fund"],
      ["SUN PHARMA DIVIDEND", "Aditya Birla Sun Life Mutual Fund"], ["UPI ANGEL ONE", "360 ONE Mutual Fund"],
      ["NEFT FINANCIAL SERVICES", "JM Financial Mutual Fund"], ["NEFT CAPITAL", "WhiteOak Capital Mutual Fund"],
      ["NEFT JMFINANCIAL SERVICES", "JM Financial Mutual Fund"],
      // A lender's loan or EMI, or a recharge, of a company named like the fund house.
      ["NACH SUNDARAM FINANCE LTD EMI", "Sundaram Mutual Fund"], ["NACH SHRIRAM FINANCE", "Shriram Mutual Fund"],
      ["NACH MAHINDRA FINANCE EMI", "Mahindra Manulife Mutual Fund"], ["NACH LIC HOUSING FINANCE", "LIC Mutual Fund"],
      ["NACH HDFC LOAN", "HDFC Mutual Fund"], ["UPI JIO RECHARGE", "Jio BlackRock Mutual Fund"],
      // A bank or a place, before or after the house's words.
      ["NEFT BANK OF BARODA", "Baroda BNP Paribas Mutual Fund"], ["NEFT BARODA BANK", "Baroda BNP Paribas Mutual Fund"],
      ["UPI NAVI MUMBAI MUNICIPAL CORP", "Navi Mutual Fund"],
    ]) {
      assert.equal(describes(description, amc), undefined, `${description}, ${amc}`);
    }
    // With MF, they still mention mutual funds.
    assert.equal(describes("NACH BAJAJ FINANCE MF", "Bajaj Finserv Mutual Fund"), "funds");
    assert.equal(describes("POS NAVI MUMBAI MF", "Navi Mutual Fund"), "funds");
    for (const [description, amc] of [
      ["ACH D- BARODA BNP PARIBAS MF", "Baroda BNP Paribas Mutual Fund"], ["NACH BAJAJ FINSERV MF SIP", "Bajaj Finserv Mutual Fund"],
      ["NAVI MF", "Navi Mutual Fund"], ["UPI NAVI", "Navi Mutual Fund"], ["NACH TATA MF SIP", "Tata Mutual Fund"], ["NEFT TATA", "Tata Mutual Fund"],
      ["NEFT WHITEOAK CAPITAL", "WhiteOak Capital Mutual Fund"], ["ACH WHITEOAKCAPITALMF", "WhiteOak Capital Mutual Fund"],
      ["NACH JM FINANCIAL MF", "JM Financial Mutual Fund"], ["NACH JM FINANCIAL", "JM Financial Mutual Fund"], ["JMFINANCIALMF SIP", "JM Financial Mutual Fund"],
      ["NACH BAJAJ FINSERV", "Bajaj Finserv Mutual Fund"], ["NACH SUN LIFE SIP", "Aditya Birla Sun Life Mutual Fund"],
      ["UPI 360 ONE", "360 ONE Mutual Fund"], ["NACH BNP PARIBAS", "Baroda BNP Paribas Mutual Fund"],
      // Scheme names can contain words of other companies without naming those companies.
      ["NACH MIRAE ASSET BANKING AND FINANCIAL SERVICES FUND", "Mirae Asset Mutual Fund"],
      ["NEFT NIPPON INDIA BANKING AND FINANCIAL SERVICES FUND IDCW", "Nippon India Mutual Fund"],
      ["NEFT HDFC CAPITAL BUILDER VALUE FUND IDCW", "HDFC Mutual Fund"],
      ["NEFT TATA CAPITAL PROTECTION ORIENTED FUND", "Tata Mutual Fund"],
    ]) {
      assert.equal(describes(description, amc), "house", `${description}, ${amc}`);
    }
  });

  const data = statement(folio("F1", [
    scheme("A", [
      ...sip("2023-04-10", "4999.75", "103.088", "48.5000"),
      ...sip("2023-05-10", "4999.75", "100.000", "49.9975"),
      ...sip("2023-06-12", "4999.75", "99.000", "50.5025"),
      tx("2023-07-01", "REDEMPTION", "-3000.00", "-60.000", "50"),
    ], { close: "242.088", close_calculated: "242.088" }),
    scheme("B", [tx("2023-12-28", "DIVIDEND_PAYOUT", "7276.48")]),
  ]));
  const pairsFor = (entries: ActivityDetails[], facts: ReadonlyMap<string, EntryFacts> = new Map(), linked: ReadonlySet<string> = new Set(), timeZone = "UTC") => {
    const { plan } = planFor(data, { existing: entries, bank: BANK });
    const sent = plan.filter((t) => sends(t, () => false) && t.transaction.bank);
    return bankPairs({ transactions: sent, matches: bankMatches(sent, entries, linked, timeZone), existing: entries, linked, facts, amcOf: () => "Fictiva Mutual Fund", timeZone });
  };
  const view = (pairs: BankPair[]) => pairs.map((p) => [p.entry.id, p.strong, p.reason]);

  test("a unique exact same-day entry naming only a bank starts unticked", () => {
    const entries = [entry("bank-only", "WITHDRAWAL", "5000.00", "2023-04-10", "NEFT HDFCBANK SALARY")];
    const { plan } = planFor(data, { existing: entries, bank: BANK });
    const pairs = bankPairs({ transactions: plan, matches: bankMatches(plan, entries, new Set(), "UTC"), existing: entries, linked: new Set(), facts: new Map(), amcOf: () => "HDFC Mutual Fund", timeZone: "UTC" });
    assert.deepEqual(pairs.map((p) => [p.exact, p.days, p.otherEntries, p.otherTransactions, p.strong, p.reason]),
      [[true, 0, 0, 0, false, "Same day, but it doesn't name a fund house: check it"]]);
  });

  test("other group companies start unticked even with a unique exact same-day match and no spending split", () => {
    for (const [description, house] of [
      ["NACH HDFCLIFE INSURANCE PREMIUM", "HDFC"], ["NACH HDFCLIFE", "HDFC"], ["NACH ICICIPRULIFE", "ICICI Prudential"],
      ["NACH SBI CARD", "SBI"], ["NEFT HDFC SEC", "HDFC"], ["UPI ICICI DIRECT", "ICICI Prudential"],
      ["NACH TATA AIA", "Tata"], ["NACH BAJAJ ALLIANZ", "Bajaj"], ["NEFT KOTAK MAHINDRABANK", "Kotak Mahindra"],
    ]) {
      const entries = [entry("other-company", "WITHDRAWAL", "5000.00", "2023-04-10", description)];
      const { plan } = planFor(data, { existing: entries, bank: BANK });
      const facts = new Map([["other-company", { converts: true, inSpending: true, spending: { splitCategories: 0, kinds: [] }, synced: false }]]);
      const pairs = bankPairs({ transactions: plan, matches: bankMatches(plan, entries, new Set(), "UTC"), existing: entries, linked: new Set(), facts, amcOf: () => `${house} Mutual Fund`, timeZone: "UTC" });
      assert.deepEqual(pairs.map((p) => [p.exact, p.days, p.otherEntries, p.otherTransactions, p.splits, p.strong, p.reason]),
        [[true, 0, 0, 0, false, false, "Same day, but it doesn't name a fund house: check it"]], description);
    }
  });

  test("a bank, a place or another company named with a fund house's word starts unticked, and is still offered", () => {
    const pairFor = (description: string, amc: string) => {
      const entries = [entry("named-alike", "WITHDRAWAL", "5000.00", "2023-04-10", description)];
      const { plan } = planFor(data, { existing: entries, bank: BANK });
      const facts = new Map([["named-alike", { converts: true, inSpending: true, spending: { splitCategories: 0, kinds: [] }, synced: false }]]);
      const pairs = bankPairs({ transactions: plan, matches: bankMatches(plan, entries, new Set(), "UTC"), existing: entries, linked: new Set(), facts, amcOf: () => amc, timeZone: "UTC" });
      return pairs.map((p) => [p.entry.id, p.exact, p.days, p.otherEntries, p.otherTransactions, p.splits, p.said, p.strong, p.reason]);
    };
    for (const [description, amc] of notTheHouse) {
      assert.deepEqual(pairFor(description, amc),
        [["named-alike", true, 0, 0, 0, false, undefined, false, "Same day, but it doesn't name a fund house: check it"]], description);
    }
    // The same pair naming the fund house starts ticked.
    for (const [description, amc] of [
      ["ACH D- BARODA BNP PARIBAS MF", "Baroda BNP Paribas Mutual Fund"], ["NACH BAJAJ FINSERV MF SIP", "Bajaj Finserv Mutual Fund"],
      ["NAVI MF", "Navi Mutual Fund"], ["NEFT WHITEOAK CAPITAL", "WhiteOak Capital Mutual Fund"], ["NACH JM FINANCIAL MF", "JM Financial Mutual Fund"],
      ["NACH MIRAE ASSET BANKING AND FINANCIAL SERVICES FUND", "Mirae Asset Mutual Fund"],
      ["NEFT HDFC CAPITAL BUILDER VALUE FUND IDCW", "HDFC Mutual Fund"],
      ["NEFT TATA CAPITAL PROTECTION ORIENTED FUND", "Tata Mutual Fund"],
    ]) {
      assert.deepEqual(pairFor(description, amc), [["named-alike", true, 0, 0, 0, false, "house", true, "Same day · names the fund house"]], description);
    }
  });

  test("Bank in a fund house's name does not tick an unrelated bank payment", () => {
    const entries = [entry("unrelated-bank", "WITHDRAWAL", "5000.00", "2023-04-10", "NEFT OTHER BANK SALARY")];
    const { plan } = planFor(data, { existing: entries, bank: BANK });
    const facts = new Map([["unrelated-bank", { converts: true, inSpending: true, spending: { splitCategories: 0, kinds: [] }, synced: false }]]);
    const pairs = bankPairs({ transactions: plan, matches: bankMatches(plan, entries, new Set(), "UTC"), existing: entries, linked: new Set(), facts, amcOf: () => "Fictiva Bank Mutual Fund", timeZone: "UTC" });
    assert.deepEqual(pairs.map((p) => [p.exact, p.days, p.otherEntries, p.otherTransactions, p.splits, p.strong, p.reason]),
      [[true, 0, 0, 0, false, false, "Same day, but it doesn't name a fund house: check it"]]);
  });

  test("a pair starts ticked only with strong evidence; the others say what to check", () => {
    const entries = [
      entry("same-day", "WITHDRAWAL", "5000.00", "2023-04-10", "ACH D- FICTIVA MF SIP"),
      entry("next-day", "WITHDRAWAL", "5000.00", "2023-05-11", "BSE STAR MF"),
      entry("no-house", "WITHDRAWAL", "5000.00", "2023-06-12", "UPI/CASH TO SELF"),
      entry("late", "DEPOSIT", "3000.00", "2023-07-07", "UPI/RENT SHARE"),
      entry("dividend", "DEPOSIT", "7276.48", "2024-01-01", "FICTIVA MF IDCW"),
    ];
    assert.deepEqual(view(pairsFor(entries)), [
      ["same-day", true, "Same day · names the fund house"],
      ["next-day", true, "1 day apart · mentions mutual funds"],
      ["no-house", false, "Same day, but it doesn't name a fund house: check it"],
      ["late", false, "6 days apart, and it doesn't name a fund house: check it"],
      ["dividend", false, "4 days apart: check it"],
    ]);
  });

  test("an entry that more than one transaction or entry could be is never ticked", () => {
    const twoEntries = [
      entry("ach", "WITHDRAWAL", "5000.00", "2023-04-10", "ACH FICTIVA MF"),
      entry("nach", "WITHDRAWAL", "5000.00", "2023-04-11", "NACH FICTIVA MF"),
    ];
    // The April SIP fits both entries, and gets the closer one.
    assert.deepEqual(view(pairsFor(twoEntries)), [["ach", false, "2 entries match: check it"]]);
    // One entry two SIPs could be: offered to the closer, without a tick.
    const close = statement(folio("F1", [scheme("A", [...sip("2023-04-10"), ...sip("2023-04-13")], { close: "206.176", close_calculated: "206.176" })]));
    const entries = [entry("one", "WITHDRAWAL", "5000.00", "2023-04-11", "FICTIVA MF")];
    const { plan } = planFor(close, { existing: entries, bank: BANK });
    const pairs = bankPairs({ transactions: plan, matches: bankMatches(plan, entries, new Set(), "UTC"), existing: entries, linked: new Set(), facts: new Map(), amcOf: () => "Fictiva Mutual Fund", timeZone: "UTC" });
    assert.deepEqual(view(pairs), [["one", false, "2 payments match this entry: check it"]]);
    assert.equal(pairs[0].t, plan[0]);
  });

  test("an entry linking would change into a transfer is ticked only when it's known to have no spending split", () => {
    const entries = [entry("same-day", "WITHDRAWAL", "5000.00", "2023-04-10", "FICTIVA MF")];
    const facts = (f: Partial<EntryFacts>) => new Map<string, EntryFacts>([["same-day", { converts: true, synced: false, ...f }]]);
    const one = (f: Partial<EntryFacts>) => view(pairsFor(entries, facts(f)))[0].slice(1);
    assert.deepEqual(one({ inSpending: true, spending: { splitCategories: 0, kinds: [] } }), [true, "Same day · names the fund house"]);
    // An account outside Spending: said once above the matches, not a reason to hold the tick back.
    assert.deepEqual(one({ inSpending: false }), [true, "Same day · names the fund house"]);
    assert.deepEqual(one({ inSpending: true, spending: { splitCategories: 2, splitKind: "expense", kinds: [] } }),
      [false, "Same day · names the fund house, but linking deletes its split across spending categories: check it"]);
    assert.deepEqual(one({ inSpending: true }), [false, "Same day · names the fund house, but its spending split couldn't be checked: check it"]);
    assert.deepEqual(one({ inSpending: undefined }), [false, "Same day · names the fund house, but its spending split couldn't be checked: check it"]);
    // A transfer keeps its type, so its split stays.
    assert.deepEqual(one({ converts: false, inSpending: true }), [true, "Same day · names the fund house"]);
  });

  test("an entry from Wealthfolio's form is dated, ticked and offered by its day in Wealthfolio's timezone", () => {
    const made = (entryId: string, date: string) => entry(entryId, "WITHDRAWAL", "5000.00", "2023-04-10", "ACH D- FICTIVA MF", { date, sourceSystem: "MANUAL" });
    const shown = (entries: ActivityDetails[], timeZone: string) => pairsFor(entries, new Map(), new Set(), timeZone).map((p) => [p.day, p.days, p.strong, p.reason]);
    // Made at 02:00 on 9 Apr in India, stored on 8 Apr in UTC, for the SIP of 10 Apr.
    const india = made("india", "2023-04-08T20:30:00+00:00");
    assert.deepEqual(shown([india], "Asia/Kolkata"), [["2023-04-09", 1, true, "1 day apart · names the fund house"]]);
    // Made at 21:00 on 10 Apr in Toronto, stored on 11 Apr in UTC.
    const toronto = made("toronto", "2023-04-11T01:00:00+00:00");
    assert.deepEqual(shown([toronto], "America/Toronto"), [["2023-04-10", 0, true, "Same day · names the fund house"]]);
    // Made at 03:00 on 18 Apr in India, 8 days after: not offered.
    assert.deepEqual(shown([made("late", "2023-04-17T21:30:00+00:00")], "Asia/Kolkata"), []);
    // With no timezone set, Wealthfolio counts them in UTC.
    assert.deepEqual(shown([india], "UTC"), [["2023-04-08", 2, false, "2 days apart: check it"]]);
  });

  test("an entry imported from a bank statement keeps its UTC day; edited in the form, it may be on its day in the timezone too", () => {
    const imported = (entryId: string, date: string, extra: Partial<Entry> = {}) =>
      entry(entryId, "WITHDRAWAL", "5000.00", date, "ACH D- FICTIVA MF", { sourceSystem: "CSV", isUserModified: false, ...extra });
    const shown = (entries: ActivityDetails[]) => pairsFor(entries, new Map(), new Set(), "America/Toronto").map((p) => [p.day, p.days, p.strong, p.reason]);
    // At UTC midnight on 12 Apr, 20:00 on 11 Apr in Toronto: 2 days after the SIP of 10 Apr, as its row gave it.
    assert.deepEqual(shown([imported("csv", "2023-04-12")]), [["2023-04-12", 2, false, "2 days apart: check it"]]);
    assert.deepEqual(shown([imported("edited", "2023-04-12", { isUserModified: true })]), [["2023-04-11", 1, true, "1 day apart · names the fund house"]]);
    // On 3 Apr, 7 days before, and not 2 Apr: still offered, also once edited without changing its date.
    assert.deepEqual(shown([imported("csv", "2023-04-03")]), [["2023-04-03", 7, false, "7 days apart: check it"]]);
    assert.deepEqual(shown([imported("kept", "2023-04-03", { isUserModified: true })]), [["2023-04-03", 7, false, "7 days apart: check it"]]);
    // Moved in the form to 17 Apr at 20:00 in Toronto, stored on 18 Apr in UTC: 7 days after, not 8.
    assert.deepEqual(shown([imported("moved", "2023-04-18", { isUserModified: true })]), [["2023-04-17", 7, false, "7 days apart: check it"]]);
    assert.deepEqual(shown([imported("csv", "2023-04-18")]), []);
  });

  test("a payment matched by its printed amount with stamp duty counts as exact", () => {
    // The bank pays the printed ₹4,999.75 and ₹0.25 stamp duty: ₹5,000, a few paise off units × NAV.
    const pairs = pairsFor([entry("paid", "WITHDRAWAL", "5000.00", "2023-04-10", "FICTIVA MF")]);
    assert.deepEqual(pairs.map((p) => [p.exact, p.strong]), [[true, true]]);
  });

  test("the bank movements: those that use an entry already there, and those that get a new transfer", () => {
    const { plan } = planFor(data, { bank: BANK });
    const sent = plan.filter((t) => sends(t, () => false));
    assert.deepEqual(bankMovements(sent, (t) => t === sent[0]), { linked: 1, created: 4 });
  });
});

test("notes that would read alike name their fund houses, so each stays a line of its own", () => {
  const note = ({ amc, folio, fund }: { amc: string; folio: string; fund: string }, detail?: "house" | "scheme") => `${fund}${detail === "house" ? ` (${amc})` : ""}, folio ${folio}.`;
  const items = [
    { amc: "Fictiva Mutual Fund", folio: "123", fund: "Liquid Fund" },
    { amc: "Testbridge Mutual Fund", folio: "123", fund: "Liquid Fund" },
    { amc: "Fictiva Mutual Fund", folio: "456", fund: "Liquid Fund" },
  ];
  assert.deepEqual(distinctNotes(items, note), [
    "Liquid Fund (Fictiva Mutual Fund), folio 123.",
    "Liquid Fund (Testbridge Mutual Fund), folio 123.",
    "Liquid Fund, folio 456.",
  ]);
  assert.deepEqual(distinctNotes([], note), []);
});
