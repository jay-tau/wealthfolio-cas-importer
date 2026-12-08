// casparser under Pyodide in Node, with the packaged wheels (run `pnpm runtime` first), the
// add-on's stub and entry point, on the made-up statements in tests/fixtures/ (make_*.py).
// tests/browser/sandbox.mjs checks the same in browsers, inside Wealthfolio's sandbox.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import { abs, cmp, dec, mul, sub } from "../src/cas/decimal.ts";
import { readWarning } from "../src/lib/parse-warnings.ts";
import { loadRuntime } from "./runtime.mjs";

const PASSWORD = "ABCDE1234F";
let parse;

before(async () => {
  parse = (await loadRuntime()).pyimport("cas_parse").parse;
});

const fixture = async (name) => ({
  pdf: new Uint8Array(await readFile(`tests/fixtures/${name}.pdf`)),
  expected: JSON.parse(await readFile(`tests/fixtures/${name}.json`, "utf8")),
});

test("parses every row of the made-up statement", async () => {
  const { pdf, expected } = await fixture("made-up-cas");
  const data = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.deepEqual(data.parse_warnings, []);
});

test("reports a missing row as a balance mismatch", async () => {
  const { pdf, expected } = await fixture("made-up-cas-mismatch");
  const data = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.equal(data.parse_warnings.length, 1);
});

test("gives each trade amount ÷ units as its NAV when the statement has no Price column", async () => {
  const { pdf, expected } = await fixture("made-up-cas-no-price");
  const data = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.deepEqual(data.parse_warnings, []);
  // The made-up statement without its Price column: only the trades' NAVs differ (#90), and casparser
  // 1.5.0 marks each with nav_derived, which the add-on doesn't read yet (#96).
  const printed = (await fixture("made-up-cas")).expected;
  const rows = (statement) => statement.folios.flatMap((f) => f.schemes.flatMap((s) => s.transactions));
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
    assert.equal(dec(nav).scale, 4, nav);
    assert.ok(cmp(abs(sub(mul(dec(nav), dec(units)), dec(amount))), mul(abs(dec(units)), dec("0.00005"))) <= 0, nav);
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
  const data = JSON.parse(parse(pdf, PASSWORD));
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
  const held = main.transactions.filter((row) => row.date < "2024-02-16" && row.balance !== null).at(-1).balance;
  assert.equal(held, segregated.transactions[1].balance);
});

for (const name of ["made-up-summary-cams", "made-up-summary-kfintech", "made-up-nsdl", "made-up-cdsl"]) {
  test(`parses every holding of ${name}`, async () => {
    const { pdf, expected } = await fixture(name);
    const data = JSON.parse(parse(pdf, PASSWORD));
    assert.deepEqual(data, expected);
    assert.deepEqual(data.parse_warnings, []);
  });
}

// casparser#163: 1.4.1 left out both funds without a warning, and 1.5.0 reads them. The Review tests
// of the account-total warning (#338) take them out of this output.
test("reads a CDSL fund whose ISIN wraps at U+0002, and one printed without an ISIN", async () => {
  const { pdf, expected } = await fixture("made-up-cdsl-dropped");
  const data = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  assert.deepEqual(data.parse_warnings, []);
  // The units table's six funds: made-up-cdsl's four and the two, which the summary's value counts.
  const folios = (statement) => statement.accounts.find((a) => a.type === "Mutual Fund Folios");
  const control = (await fixture("made-up-cdsl")).expected;
  const added = folios(data).mutual_funds.filter((f) => !folios(control).mutual_funds.some((c) => c.isin === f.isin));
  assert.deepEqual(folios(data).mutual_funds.filter((f) => !added.includes(f)), folios(control).mutual_funds);
  assert.deepEqual(added.map((f) => [f.isin, f.value]), [["INFZ90K01LD4", "22161.97"], ["INFZ91T01SD8", "25632.84"]]);
  assert.deepEqual([folios(control).balance, folios(data).balance], ["319411.56", "367206.37"]);
});

// casparser 1.5.0 looks a CDSL fund line printed without an ISIN up by its scheme code in the folio
// details, then in casparser-isin's database, which the add-on's stand-in doesn't have.
test("leaves out a CDSL fund line without an ISIN that the folio details don't name, and warns that its account doesn't add up", async () => {
  const { pdf, expected } = await fixture("made-up-cdsl-unresolved");
  const data = JSON.parse(parse(pdf, PASSWORD));
  assert.deepEqual(data, expected);
  const folios = (statement) => statement.accounts.find((a) => a.type === "Mutual Fund Folios");
  const control = (await fixture("made-up-cdsl")).expected;
  assert.deepEqual(folios(data).mutual_funds, folios(control).mutual_funds);
  // The summary counts the fund's 100 units at NAV 50.
  assert.deepEqual(data.parse_warnings, [
    "Mutual Fund Folios (Mutual Fund Folios): parsed holdings value 319411.56 does not match statement balance 324411.56",
  ]);
  assert.deepEqual(data.parse_warnings.map((text) => readWarning(text).kind), ["account"]);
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
