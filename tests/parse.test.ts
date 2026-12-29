// casparser under Pyodide in Node, with the packaged wheels (run `pnpm runtime` first), the
// add-on's stub and entry point, on the made-up statements in tests/fixtures/ (make_*.py).
// tests/browser/sandbox.ts checks the same in browsers, inside Wealthfolio's sandbox.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import { abs, cmp, dec, mul, sub } from "../src/cas/decimal.ts";
import { readHoldings } from "../src/cas/holdings.ts";
import type { CasData, DepositoryData, Statement } from "../src/cas/types.ts";
import { readWarning } from "../src/lib/parse-warnings.ts";
import { loadRuntime } from "./runtime.ts";

const PASSWORD = "ABCDE1234F";
let parse: (pdf: Uint8Array, password: string) => string;

before(async () => {
  parse = (await loadRuntime()).pyimport("cas_parse").parse;
});

type DetailedFixture = "made-up-cas" | "made-up-cas-mismatch" | "made-up-cas-no-price" | "made-up-cas-segregated" | "made-up-summary-cams" | "made-up-summary-kfintech";
type DepositoryFixture = "made-up-nsdl" | "made-up-cdsl" | "made-up-cdsl-dropped" | "made-up-cdsl-unresolved";
const fixture: {
  (name: DetailedFixture): Promise<{ pdf: Uint8Array; expected: CasData }>;
  (name: DepositoryFixture): Promise<{ pdf: Uint8Array; expected: DepositoryData }>;
  (name: string): Promise<{ pdf: Uint8Array; expected: Statement }>;
} = async (name: string) => ({
  pdf: new Uint8Array(await readFile(`tests/fixtures/${name}.pdf`)),
  expected: JSON.parse(await readFile(`tests/fixtures/${name}.json`, "utf8")),
});

test("parses every row of the made-up statement", async () => {
  const { pdf, expected } = await fixture("made-up-cas");
  const data: CasData = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.deepEqual(data.parse_warnings, []);
});

test("reports a missing row as a balance mismatch", async () => {
  const { pdf, expected } = await fixture("made-up-cas-mismatch");
  const data: CasData = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.equal(data.parse_warnings.length, 1);
});

test("marks each trade's amount ÷ units as a derived NAV when the statement has no Price column", async () => {
  const { pdf, expected } = await fixture("made-up-cas-no-price");
  const data: CasData = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.deepEqual(data.parse_warnings, []);
  // Without a Price column, trades can have different NAVs (#90). casparser marks each
  // derived NAV with nav_derived (#96).
  const printed = (await fixture("made-up-cas")).expected;
  const rows = (statement: CasData) => statement.folios.flatMap((f) => f.schemes.flatMap((s) => s.transactions));
  const restored = structuredClone(data);
  const printedRows = rows(printed);
  assert.ok(printedRows.every((row) => row.nav_derived === false));
  let trades = 0;
  let differ = 0;
  rows(restored).forEach((row, i) => {
    const { amount, units, nav } = row;
    assert.equal(row.nav_derived, printedRows[i].nav !== null, row.description);
    if (printedRows[i].nav === null) return;
    // The 4-place NAV nearest amount ÷ units.
    assert.equal(dec(nav!).scale, 4, nav!);
    assert.ok(cmp(abs(sub(mul(dec(nav!), dec(units!)), dec(amount!))), mul(abs(dec(units!)), dec("0.00005"))) <= 0, nav!);
    trades++;
    if (nav !== printedRows[i].nav) differ++;
    row.nav = printedRows[i].nav;
    row.nav_derived = false;
  });
  assert.deepEqual(restored, printed);
  assert.deepEqual([trades, differ], [36, 26]);
});

test("reads a segregated portfolio's own scheme and its units credited without an amount or NAV", async () => {
  const { pdf, expected } = await fixture("made-up-cas-segregated");
  const data: CasData = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.deepEqual(data.parse_warnings, []);
  const [main, segregated] = data.folios[0].schemes;
  assert.notEqual(segregated.isin, main.isin);
  // The note under the segregated portfolio's closing line doesn't join its last row.
  assert.deepEqual(
    segregated.transactions.map((row) => [row.type, row.description, row.amount, row.units, row.nav]),
    [
      ["SEGREGATION", "Creation of units - Segregated Portfolio", null, "3067.468", null],
      ["SEGREGATION", "Creation of units - Segregated Portfolio", null, "0.013", null],
      ["REDEMPTION", "Payment - Units Extinguished", "-920.24", "-1533.741", "0.6000"],
    ],
  );
  // One segregated unit for each unit the main portfolio held that day.
  const held = main.transactions.filter((row) => row.date < "2024-02-16" && row.balance !== null).at(-1)!.balance;
  assert.equal(held, segregated.transactions[1].balance);
});

for (const name of ["made-up-summary-cams", "made-up-summary-kfintech", "made-up-nsdl", "made-up-cdsl"]) {
  test(`parses every holding of ${name}`, async () => {
    const { pdf, expected } = await fixture(name);
    const data: Statement = JSON.parse(parse(pdf, PASSWORD));
    assert.deepEqual(data, expected);
    assert.deepEqual(data.parse_warnings, []);
  });
}

test("summary costs exclude nearby scheme-name digits and retain wide amounts split across operations", async () => {
  const pdf = new Uint8Array(await readFile("tests/fixtures/made-up-summary-wide.pdf"));
  const data: CasData = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data.folios[0].schemes.map(({ scheme, valuation: { cost, value } }) => [scheme, cost, value]), [
    ["Fictiva Fixed Maturity Plan - Three Year Series - Direct Plan Growth Option 12", "1000000.00", "1000000.00"],
    ["Fictiva Fixed Maturity Plan - Three Year Series - Direct Plan Growth Option 13", "1000000.00", "1000000.00"],
    ["Fictiva Fixed Maturity Plan - Three Year Series - Direct Plan Growth Option 4", "10000000.00", "10000000.00"],
    ["Fictiva Bluechip Fund - Direct Plan - Growth", "123456789.01", "125000000.00"],
    // At matching glyph pitch, "Series 1" right before 1,00,000.00 still reads as 11,00,000.00.
    // Both it and the wide cost above are warned about.
    ["Fictiva Fixed Maturity Plan - Series", "1100000.00", "100000.00"],
    // A name drawn whole, whose "2" lands in the cost's column right before 1,00,000.00, reads as
    // 21,00,000.00 in one cell, so it's warned about too.
    ["Fictiva Fixed Maturity Plan - Series", "2100000.00", "100000.00"],
    // A name ending "/1," whose suffix is drawn on its own: "/" stays with the name, and "1," before
    // 2,50,000.00 reads as 12,50,000.00. "1," isn't a number, but it's drawn with name text.
    ["Fictiva Fixed Maturity Plan - Series 2026 /", "1250000.00", "250000.00"],
    // The same with "-1,": the "-" stays with the name, so the "1," is still the name's.
    ["Fictiva Fixed Maturity Plan - Series 2026 -", "1250000.00", "250000.00"],
    // The name's last "5" lands alone in the blank Cost column. The shared text object triggers a warning.
    ["Fictiva Fixed Maturity Plan - Series", "5", "100000.00"],
  ]);
  assert.deepEqual(data.parse_warnings, [
    "summary Cost 12,34,56,789.01 (printed as 1 + 2,34,56,789.01) may be two numbers; line ISIN INFZ90K01BA1, folio 91234567, scheme code FBCDG",
    "summary Cost 11,00,000.00 (printed as 1 + 1,00,000.00) may be two numbers; line ISIN INFZ90K01FM7, folio 91234567, scheme code FFMP1",
    "summary Cost 21,00,000.00 (printed as 2 + 1,00,000.00) may be two numbers; line ISIN INFZ90K01FN5, folio 91234567, scheme code FFMP2",
    "summary Cost 1,2,50,000.00 (printed as 1, + 2,50,000.00) may be two numbers; line ISIN INFZ90K01FP0, folio 91234567, scheme code FFMP3",
    "summary Cost 1,2,50,000.00 (printed as 1, + 2,50,000.00) may be two numbers; line ISIN INFZ90K01FQ8, folio 91234567, scheme code FFMP4",
    "summary Cost 5 (drawn in the scheme name's text) may be part of the name; line ISIN INFZ90K01FR6, folio 91234567, scheme code FFMP5",
  ]);
  assert.deepEqual(readHoldings(data).leftOut.map((line) => line.name), [
    "Fictiva Bluechip Fund - Direct Plan - Growth", "Fictiva Fixed Maturity Plan - Series", "Fictiva Fixed Maturity Plan - Series",
    "Fictiva Fixed Maturity Plan - Series 2026 /", "Fictiva Fixed Maturity Plan - Series 2026 -", "Fictiva Fixed Maturity Plan - Series",
  ]);
});

// casparser#163: 1.4.1 left out both funds without a warning, and current casparser reads them. The Review tests
// of the account-total warning (#338) take them out of this output.
test("reads a CDSL fund whose ISIN wraps at U+0002, and one printed without an ISIN", async () => {
  const { pdf, expected } = await fixture("made-up-cdsl-dropped");
  const data: DepositoryData = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.deepEqual(data.parse_warnings, [
    "CDSL MF holding with scheme code TSTDG printed no ISIN; inferred INFZ91T01SD8 from the scheme code and name",
  ]);
  assert.equal(readWarning(data.parse_warnings[0]).kind, "isin");
  // The units table's six funds: made-up-cdsl's four and the two, which the summary's value counts.
  const folios = (statement: DepositoryData) => statement.accounts.find((a) => a.type === "Mutual Fund Folios")!;
  const control = (await fixture("made-up-cdsl")).expected;
  const added = folios(data).mutual_funds.filter((f) => !folios(control).mutual_funds.some((c) => c.isin === f.isin));
  assert.deepEqual(folios(data).mutual_funds.filter((f) => !added.includes(f)), folios(control).mutual_funds);
  assert.deepEqual(added.map((f) => [f.isin, f.value]), [["INFZ90K01LD4", "22161.97"], ["INFZ91T01SD8", "25632.84"]]);
  assert.deepEqual([folios(control).balance, folios(data).balance], ["319411.56", "367206.37"]);
});

// The blank-ISIN rows each share a scheme code with a populated entry, but differ in name or folio.
test("leaves out CDSL fund lines without ISINs when the folio details conflict with their name or folio", async () => {
  const { pdf, expected } = await fixture("made-up-cdsl-unresolved");
  const data: DepositoryData = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  const folios = (statement: DepositoryData) => statement.accounts.find((a) => a.type === "Mutual Fund Folios")!;
  const control = (await fixture("made-up-cdsl")).expected;
  assert.deepEqual(folios(data).mutual_funds, folios(control).mutual_funds);
  // The summary includes the two missing lines' ₹2,000 and ₹3,000.
  const missing = "CDSL MF holding with scheme code TCBRP printed no ISIN and could not be identified; left out";
  assert.deepEqual(data.parse_warnings, [
    missing, missing,
    "Mutual Fund Folios (Mutual Fund Folios): parsed holdings value 319411.56 does not match statement balance 324411.56",
  ]);
  assert.deepEqual(data.parse_warnings.map((text) => readWarning(text).kind), ["isin", "isin", "account"]);
});

test("rejects a wrong password", async () => {
  const { pdf } = await fixture("made-up-cas");
  assert.throws(() => parse(pdf, "WRONGPASS1"), { type: "IncorrectPasswordError" });
  assert.throws(() => parse(pdf, ""), { type: "IncorrectPasswordError" });
});

test("reads a statement without a password, whatever the password", async () => {
  const { expected } = await fixture("made-up-cas");
  const pdf = new Uint8Array(await readFile("tests/fixtures/made-up-cas-no-password.pdf"));
  for (const password of ["", "anything"]) assert.deepEqual(JSON.parse(parse(pdf, password)), expected, password);
});
