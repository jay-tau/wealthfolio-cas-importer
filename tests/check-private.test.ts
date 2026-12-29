// scripts/check-private.ts's result validator and the worker's counts, without Bubblewrap or
// Pyodide. tests/private/ runs the command itself, in the sandbox.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ACTIVITY_TYPES } from "@wealthfolio/addon-sdk";
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import type { CasData, CasScheme } from "../src/cas/types.ts";
import type { Mapping } from "../src/cas/mapping.ts";
import { COUNT_KEYS, SLOT_ERRORS, validateResult } from "../scripts/check-private.ts";
import { countJson, ruleCounts } from "../scripts/check-private-worker.ts";
import { EXPECTED } from "./check-private-counts.ts";

const fixture = (name: string) => readFile(`tests/fixtures/${name}.json`, "utf8");

test("counts import rows by each of the SDK's activity types", () => {
  assert.deepEqual(
    COUNT_KEYS.filter((key) => key.startsWith("rows.")),
    ACTIVITY_TYPES.map((type) => `rows.${type}`),
  );
});

test("counts the made-up statements", async () => {
  for (const [name, counts] of Object.entries(EXPECTED)) {
    const result = countJson(await fixture(name));
    assert.deepEqual(result, { counts }, name);
    assert.deepEqual(Object.keys(result.counts), COUNT_KEYS, name);
  }
});

test("counts a gift left out for another the import could link it with as a left-out row, not an import row (#435)", async () => {
  const data: CasData = JSON.parse(await fixture("made-up-cas"));
  const [folio] = data.folios;
  const [scheme] = folio.schemes;
  // A gift of 10 units out of one made-up folio and an unrelated one into another, on one day.
  const gift = (number: string, type: "GIFT_OUT" | "GIFT_IN", nav: string, open: string, close: string) => ({
    ...folio,
    folio: number,
    schemes: [{
      ...scheme, open, close, close_calculated: close,
      transactions: [{ date: "2024-06-03", description: "Gifting of units", amount: null, units: type === "GIFT_OUT" ? "-10.000" : "10.000", nav, nav_derived: false, balance: close, type, dividend_rate: null, gift_folio: "99999999" }],
    }],
  });
  const base = countJson(JSON.stringify(data)).counts!;
  const changed = (nav: string) => {
    const { counts } = countJson(JSON.stringify({ ...data, folios: [...data.folios, gift("55555555", "GIFT_OUT", "50.0000", "10.000", "0.000"), gift("66666666", "GIFT_IN", nav, "0.000", "10.000")] }));
    return Object.fromEntries(COUNT_KEYS.filter((key) => counts![key] !== base[key]).map((key) => [key, counts![key] - base[key]]));
  };
  const added = { folios: 2, schemes: 2, transactionRows: 2, schemesWithinTolerance: 2 };
  assert.deepEqual(changed("50.0000"), { ...added, "leftOut.row": 2 });
  // At another NAV, the import couldn't link them, and both go in.
  assert.deepEqual(changed("51.0000"), { ...added, "rows.TRANSFER_IN": 1, "rows.TRANSFER_OUT": 1 });
});

test("counts a summary ambiguity separately and counts its holding as left out", async () => {
  const data: CasData = JSON.parse(await fixture("made-up-summary-cams"));
  const [folio] = data.folios;
  const scheme = folio.schemes[1];
  scheme.valuation.cost = "1100000.00";
  data.parse_warnings = [
    `summary Cost 11,00,000.00 (printed as 1 + 1,00,000.00) may be two numbers; line ISIN ${scheme.isin}, folio ${folio.folio}, scheme code ${scheme.rta_code}`,
  ];
  const { counts } = countJson(JSON.stringify(data));
  assert.deepEqual([counts?.["warnings.joined"], counts?.["holdings.fund"], counts?.holdingsLeftOut], [1, 5, 1]);
});

test("refuses what the add-on doesn't read, with a fixed code", async () => {
  const detailed = JSON.parse(await fixture("made-up-cas"));
  const depository = JSON.parse(await fixture("made-up-cdsl"));
  const cases = [
    ["not JSON", "{", "ParseError"],
    ["a detailed statement of unknown kind", { ...detailed, cas_type: "UNKNOWN" }, "UnsupportedStatement"],
    ["a CAS of an unknown registrar", { ...detailed, file_type: "UNKNOWN" }, "UnsupportedStatement"],
    ["a CAS without folios", { ...detailed, folios: null }, "UnsupportedStatement"],
    ["a depository statement without accounts", { ...depository, accounts: {} }, "UnsupportedStatement"],
    ["a depository statement of another kind", { ...depository, file_type: "CAMS" }, "UnsupportedStatement"],
    ["warnings that aren't a list", { ...detailed, parse_warnings: null }, "UnsupportedStatement"],
    ["a list", [detailed], "UnsupportedStatement"],
    ["no period", { ...detailed, statement_period: { from: "", to: "31-Mar-2025" } }, "UnreadablePeriod"],
    ["no end", { ...depository, statement_period: { from: "01-03-2025", to: "" } }, "UnreadablePeriod"],
    ["a scheme it can't prepare", { ...detailed, folios: [{ ...detailed.folios[0], schemes: [{ ...detailed.folios[0].schemes[0], close: "many" }] }] }, "PrepareError"],
  ];
  for (const [what, data, error] of cases) {
    assert.deepEqual(countJson(typeof data === "string" ? data : JSON.stringify(data)), { error }, what);
  }
});

// Made-up mapping and rows for the rule counts: only the fields they read, and equal-looking rows.
const NO_BREACH = { "rules.unheldUnbalancedSchemes": 0, "rules.duplicateRowIds": 0, "rules.heldTransactionsOffered": 0 };
const row = (lineNumber: number, accountId = "A", sourceRecordId: string | undefined = `id-${lineNumber}`) => ({
  accountId,
  sourceRecordId,
  lineNumber,
  activityType: "BUY",
  symbol: "FUND",
  date: "2025-01-15",
  quantity: "10",
  unitPrice: "12.5",
  currency: "INR",
} as ActivityImport);
/** A scheme section whose rows miss its closing balance by more than casparser's tolerance, or not. */
const section = (unbalanced: boolean) => ({ open: "0", close: "10.000", close_calculated: unbalanced ? "9.000" : "10.005" } as CasScheme);
const held = [{ folio: {}, scheme: section(true) }];
type RuleMapping = Pick<Mapping, "transactions" | "outcomes">;

test("counts once each unbalanced scheme section with a transaction that isn't held", () => {
  const flagged = section(true);
  // This section looks identical and shares a transaction, as two merger sections can.
  const twin = section(true);
  const first = { activity: row(1) };
  const second = { activity: row(2) };
  const withheld = { activity: row(3), held };
  const balanced = { activity: row(4) };
  const transactions = [first, second, withheld, balanced];
  const rows = [first.activity, second.activity, balanced.activity];
  const flaggedOutcomes = [
    { scheme: flagged, transaction: withheld },
    { scheme: flagged, transaction: first },
    { scheme: flagged, transaction: second },
    { scheme: flagged, transaction: withheld },
  ];
  assert.deepEqual(ruleCounts({ transactions, outcomes: flaggedOutcomes } as RuleMapping, rows), {
    ...NO_BREACH,
    "rules.unheldUnbalancedSchemes": 1,
  });
  const outcomes = [
    ...flaggedOutcomes,
    { scheme: twin, transaction: first },
    { scheme: section(true), transaction: withheld },
    { scheme: section(true), leftOut: { kind: "row", reason: "" } },
    { scheme: section(false), transaction: balanced },
  ];
  assert.deepEqual(ruleCounts({ transactions, outcomes } as RuleMapping, rows), { ...NO_BREACH, "rules.unheldUnbalancedSchemes": 2 });
});

test("counts each import row with an earlier row's account and source record ID", () => {
  const none = { transactions: [], outcomes: [] };
  assert.deepEqual(ruleCounts(none, [row(1, "A", "x"), row(2, "A", "x"), row(3, "A", "x")]), { ...NO_BREACH, "rules.duplicateRowIds": 2 });
  // Equal-looking rows with distinct IDs, one ID in two accounts, and rows without an ID.
  assert.deepEqual(ruleCounts(none, [row(1, "A", "x"), row(1, "A", "y")]), NO_BREACH);
  assert.deepEqual(ruleCounts(none, [row(1, "A", "x"), row(2, "B", "x"), row(3, "C", "x")]), NO_BREACH);
  assert.deepEqual(ruleCounts(none, [row(1, "A", ""), row(2, "A", ""), { ...row(3), sourceRecordId: undefined }, { ...row(4), sourceRecordId: undefined }]), NO_BREACH);
});

test("counts once each held transaction with a row among the import rows", () => {
  const paired = { activity: row(1), cash: row(2), held };
  const banked = { activity: row(3), cash: row(4, "A", "id-3:cash"), bank: row(5, "B", "id-3:bank"), held };
  const merger = { activity: row(6), arriving: { activity: row(7) }, held };
  const gift = { activity: row(8), receiving: { activity: row(9, "B") }, held };
  const whole = { activity: row(10), cash: row(11), held };
  const kept = { activity: row(12), cash: row(13), held };
  const open = { activity: row(14), cash: row(15) };
  const primary = { activity: row(16), held };
  const transactions = [paired, banked, merger, gift, whole, kept, open, primary];
  // Give the copies different source IDs to test matching by line number alone.
  const rows: ActivityImport[] = [
    paired.cash, banked.bank, merger.arriving.activity, gift.receiving.activity,
    whole.activity, whole.cash, open.activity, primary.activity,
  ].map((leg) => ({ ...leg, sourceRecordId: `offered-${leg.lineNumber}` }));
  rows.push(row(17, "A", kept.activity.sourceRecordId));
  // The held fixtures intentionally omit fields that ruleCounts doesn't read.
  assert.deepEqual(ruleCounts({ transactions, outcomes: [] } as unknown as RuleMapping, rows), { ...NO_BREACH, "rules.heldTransactionsOffered": 6 });
});

const SLOTS = ["S1", "S2"];
const COUNTS = Object.fromEntries(COUNT_KEYS.map((key, i) => [key, i]));
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const result = (...results: unknown[]) => line({ results });

test("accepts one line with a record for each slot, in the manifest's order", () => {
  assert.deepEqual(validateResult(result({ slot: "S2", error: "ParseError" }, { slot: "S1", counts: COUNTS }), SLOTS), [
    { slot: "S1", counts: COUNTS },
    { slot: "S2", error: "ParseError" },
  ]);
  for (const error of SLOT_ERRORS) {
    assert.deepEqual(validateResult(result({ slot: "S1", error }), ["S1"]), [{ slot: "S1", error }]);
  }
  // Keys in any order come back in COUNT_KEYS's.
  const reversed = Object.fromEntries(Object.entries(COUNTS).reverse());
  assert.deepEqual(Object.keys(validateResult(result({ slot: "S1", counts: reversed }), ["S1"])![0].counts!), COUNT_KEYS);
});

test("rejects a malformed, incomplete or extra worker result whole", () => {
  const ok = { slot: "S1", counts: COUNTS };
  const second = { slot: "S2", counts: COUNTS };
  const withCount = (key: string, value: unknown) => ({ slot: "S2", counts: { ...COUNTS, [key]: value } });
  const without = (key: string) => ({ slot: "S2", counts: Object.fromEntries(Object.entries(COUNTS).filter(([k]) => k !== key)) });
  const cases = [
    ["nothing", ""],
    ["no newline", JSON.stringify({ results: [ok, second] })],
    ["two lines", result(ok, second) + result(ok, second)],
    ["a line break inside", `${JSON.stringify({ results: [ok, second] }, null, 1)}\n`],
    ["not JSON", "results\n"],
    ["a list", line([ok, second])],
    ["no results", line({})],
    ["results that aren't a list", line({ results: { S1: ok, S2: second } })],
    ["another key", line({ results: [ok, second], note: "" })],
    ["a missing slot", result(ok)],
    ["a duplicate slot", result(ok, ok)],
    ["an extra slot", result(ok, second, { slot: "S3", counts: COUNTS })],
    ["another slot instead", result(ok, { slot: "S3", counts: COUNTS })],
    ["a record that isn't an object", result(ok, "S2")],
    ["a record without a slot", result(ok, { counts: COUNTS })],
    ["a slot that isn't a string", result(ok, { slot: 2, counts: COUNTS })],
    ["neither counts nor error", result(ok, { slot: "S2" })],
    ["both", result(ok, { ...second, error: "ParseError" })],
    ["another key in a record", result(ok, { ...second, message: "" })],
    ["a duplicate key", result(ok, second).replace('"slot":"S2"', '"slot":"S3","slot":"S2"')],
    ["an unknown error", result(ok, { slot: "S2", error: "Error" })],
    ["an error that isn't a string", result(ok, { slot: "S2", error: ["ParseError"] })],
    ["counts that aren't an object", result(ok, { slot: "S2", counts: COUNT_KEYS.map(() => 0) })],
    ["a missing count", result(ok, without("rows.BUY"))],
    ["a missing rule count", result(ok, without("rules.duplicateRowIds"))],
    ["an extra count", result(ok, withCount("rows.OTHER", 0))],
    ["a prototype key", `{"results":[${JSON.stringify(ok)},{"slot":"S2","counts":${JSON.stringify(COUNTS).slice(0, -1)},"__proto__":0}}]}\n`],
    ["a negative count", result(ok, withCount("folios", -1))],
    ["a negative zero", `{"results":[${JSON.stringify(ok)},${JSON.stringify(withCount("folios", 0)).replace('"folios":0', '"folios":-0')}]}\n`],
    ["a fraction", result(ok, withCount("folios", 1.5))],
    ["a fraction rounded to an integer", result(ok, withCount("folios", 1)).replace('"folios":1,', '"folios":1.0000000000000001,')],
    ["an unsafe integer", result(ok, withCount("folios", 2 ** 53))],
    ["a string", result(ok, withCount("folios", "1"))],
    ["null", result(ok, withCount("folios", null))],
  ];
  for (const [what, text] of cases) assert.equal(validateResult(text, SLOTS), undefined, what);
});

test("rejects an otherwise valid worker result over the size limit", () => {
  const records = Array.from({ length: 2000 }, (_, index) => ({ slot: `S${index}`, counts: COUNTS }));
  const text = result(...records);
  assert.ok(Buffer.byteLength(text) > 1024 * 1024);
  assert.equal(validateResult(text, records.map(({ slot }) => slot)), undefined);
});
