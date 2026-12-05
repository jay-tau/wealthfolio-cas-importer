// scripts/check-private.mjs's result validator and the worker's counts, without Bubblewrap or
// Pyodide. tests/private/ runs the command itself, in the sandbox.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ACTIVITY_TYPES } from "@wealthfolio/addon-sdk";
import { COUNT_KEYS, SLOT_ERRORS, validateResult } from "../scripts/check-private.mjs";
import { countJson } from "../scripts/check-private-worker.mjs";
import { EXPECTED } from "./check-private-counts.mjs";

const fixture = (name) => readFile(`tests/fixtures/${name}.json`, "utf8");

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

const SLOTS = ["S1", "S2"];
const COUNTS = Object.fromEntries(COUNT_KEYS.map((key, i) => [key, i]));
const line = (value) => `${JSON.stringify(value)}\n`;
const result = (...results) => line({ results });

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
  assert.deepEqual(Object.keys(validateResult(result({ slot: "S1", counts: reversed }), ["S1"])[0].counts), COUNT_KEYS);
});

test("rejects a malformed, incomplete or extra worker result whole", () => {
  const ok = { slot: "S1", counts: COUNTS };
  const second = { slot: "S2", counts: COUNTS };
  const withCount = (key, value) => ({ slot: "S2", counts: { ...COUNTS, [key]: value } });
  const without = (key) => ({ slot: "S2", counts: Object.fromEntries(Object.entries(COUNTS).filter(([k]) => k !== key)) });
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
