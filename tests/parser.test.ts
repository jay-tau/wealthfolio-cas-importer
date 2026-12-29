import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import vm from "node:vm";
import { test } from "node:test";
import { build } from "vite";
import type { AddonAssets } from "@wealthfolio/addon-sdk";
import type { CasParser } from "../src/cas/parser.ts";
import type { CasData, CasScheme, CasTransaction, DematOwner, DepositoryData, NpsAccount, Statement, TransactionType } from "../src/cas/types.ts";

const output = await build({
  configFile: false,
  logLevel: "silent",
  build: { write: false, lib: { entry: "src/cas/parser.ts", formats: ["iife"], name: "parser" } },
});
assert.ok(Array.isArray(output));
const [bundle] = output;
assert.ok("code" in bundle.output[0]);
const PERIOD = { from: "01-Apr-2023", to: "31-Mar-2025" };
type FixtureNames = {
  "made-up-cas": CasData;
  "made-up-summary-cams": CasData;
  "made-up-summary-kfintech": CasData;
  "made-up-nsdl": DepositoryData;
  "made-up-cdsl": DepositoryData;
};
type Empty = { cas_type?: CasData["cas_type"]; file_type?: Statement["file_type"]; [key: string]: unknown };
type Context = { parser?: { CasParser: new (source: Pick<AddonAssets, "getBlob">) => CasParser }; [key: string]: unknown };
type Message = { type?: string; id?: number; json?: unknown; fatal?: boolean };
/** A reply with the fields every statement needs and nothing in it. */
const empty = (fields: Partial<Statement>): Empty => ({ statement_period: PERIOD, investor_info: { name: "ANANYA R TESTWALA", email: "" }, parse_warnings: [], ...fields });
const EMPTY_NSDL = empty({ file_type: "NSDL", accounts: [], nps: null });
const assets = { getBlob: async () => new Blob([JSON.stringify({ files: [], wasmParts: [], wheels: [] })]) };

// Looks up the timers when called, so the bundle sees node:test's mock timers.
const timers = { setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args), clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id) };

function createParser(source: Pick<AddonAssets, "getBlob"> = assets, { starts = true } = {}) {
  let worker!: Worker;
  class Worker {
    messages: Message[] = [];
    terminated = false;
    declare onmessage: (event: { data: Message }) => void;
    declare onerror: (event: Pick<ErrorEvent, "message" | "preventDefault">) => void;
    constructor() { worker = this satisfies Worker; }
    postMessage(message: Message): void;
    postMessage(message: Message, transfer: Transferable[]): void;
    postMessage(message: Message) {
      this.messages.push(message);
      if (message.type === "boot" && starts) queueMicrotask(() => this.onmessage({ data: { type: "ready" } }));
    }
    terminate() { this.terminated = true; }
  }
  const context: Context = { Worker, Blob, URL: { createObjectURL: () => "blob:test", revokeObjectURL() {} }, ...timers };
  vm.runInNewContext(bundle.output[0].code, context);
  return { parser: new context.parser!.CasParser(source), worker };
}

test("Worker construction failure releases its blob URL", () => {
  let revoked: string | undefined;
  const error = new Error("Worker blocked");
  const context: Context = {
    Worker: class { constructor() { throw error; } },
    Blob,
    URL: { createObjectURL: () => "blob:test", revokeObjectURL: (url: string) => { revoked = url; } },
    ...timers,
  };
  vm.runInNewContext(bundle.output[0].code, context);
  assert.throws(() => new context.parser!.CasParser(assets), error);
  assert.equal(revoked, "blob:test");
});

test("a fatal Worker error rejects the current parse and later requests", { timeout: 1000 }, async () => {
  const { parser, worker } = createParser();
  const pending = parser.parse(new ArrayBuffer(1), "test");
  const rejected = assert.rejects(pending, { kind: "runtime" });
  await setImmediate();
  worker.onerror({ message: "Worker stopped", preventDefault() {} });
  await rejected;
  assert.equal(parser.stopped, true);
  await assert.rejects(parser.parse(new ArrayBuffer(1), "test"), { kind: "runtime" });
  parser.dispose();
});

test("a parser that doesn't start in time stops and rejects its reads", { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { parser, worker } = createParser(assets, { starts: false });
  const rejected = assert.rejects(parser.parse(new ArrayBuffer(1), "test"), {
    kind: "runtime",
    message: "The parser didn't start in time. Try reading the statement again.",
  });
  await setImmediate();
  assert.equal(parser.stopped, false);
  t.mock.timers.tick(119_999);
  assert.equal(parser.stopped, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(parser.stopped, true);
  assert.equal(worker.terminated, true);
  assert.equal(worker.messages.filter((message) => message.type === "parse").length, 0);
});

test("a read with no reply in time stops the parser", { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { parser, worker } = createParser();
  const rejected = assert.rejects(parser.parse(new ArrayBuffer(1), "test"), {
    kind: "runtime",
    message: "The parser didn't finish reading this PDF in time. Try reading it again.",
  });
  await setImmediate();
  // Starting took no time off the read's own limit.
  t.mock.timers.tick(299_999);
  assert.equal(parser.stopped, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(parser.stopped, true);
  assert.equal(worker.terminated, true);
  await assert.rejects(parser.parse(new ArrayBuffer(1), "test"), { kind: "runtime" });
});

test("a reply in time keeps the parser running", { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { parser, worker } = createParser();
  const parsed = parser.parse(new ArrayBuffer(1), "test");
  await setImmediate();
  t.mock.timers.tick(299_999);
  const { id } = worker.messages.find((message) => message.type === "parse")!;
  worker.onmessage({ data: { id, json: JSON.stringify(EMPTY_NSDL) } });
  await parsed;
  t.mock.timers.tick(600_000);
  assert.equal(parser.stopped, false);
  assert.equal(worker.terminated, false);
  parser.dispose();
  assert.equal(parser.stopped, true);
});

test("a fatal Python error stops the parser", { timeout: 1000 }, async () => {
  const { parser, worker } = createParser();
  const rejected = assert.rejects(parser.parse(new ArrayBuffer(1), "test"), {
    kind: "runtime",
    message: "The parser stopped. Try reading the statement again.",
  });
  await setImmediate();
  const { id } = worker.messages.find((message) => message.type === "parse")!;
  worker.onmessage({ data: { id, fatal: true } });
  await rejected;
  assert.equal(parser.stopped, true);
  assert.equal(worker.terminated, true);
});

test("a read that can't be posted leaves no timeout behind", { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { parser, worker } = createParser();
  await setImmediate();
  worker.postMessage = (message, transfer?: Transferable[]) => {
    structuredClone(message, { transfer });
    worker.messages.push(message);
  };
  const pdf = new ArrayBuffer(1);
  structuredClone(pdf, { transfer: [pdf] });
  await assert.rejects(parser.parse(pdf, "test"), { name: "DataCloneError" });
  t.mock.timers.tick(300_000);
  assert.equal(parser.stopped, false);
  assert.equal(worker.terminated, false);
  const parsed = parser.parse(new ArrayBuffer(1), "test");
  await setImmediate();
  const { id } = worker.messages.find((message) => message.type === "parse")!;
  worker.onmessage({ data: { id, json: JSON.stringify(EMPTY_NSDL) } });
  await parsed;
  parser.dispose();
});

test("disposing during startup rejects requests and prevents late boot delivery", { timeout: 1000 }, async () => {
  let finishLoad!: (blob: Blob) => void;
  const { parser, worker } = createParser({ getBlob: () => new Promise((resolve) => { finishLoad = resolve; }) });
  const rejected = assert.rejects(parser.parse(new ArrayBuffer(1), "test"), { kind: "runtime" });
  parser.dispose();
  await rejected;
  finishLoad(await assets.getBlob());
  await setImmediate();
  assert.equal(worker.messages.length, 0);
  await assert.rejects(parser.parse(new ArrayBuffer(1), "test"), { kind: "runtime" });
});

test("disposing during a parse rejects its request", { timeout: 1000 }, async () => {
  const { parser } = createParser();
  const rejected = assert.rejects(parser.parse(new ArrayBuffer(1), "test"), { kind: "runtime" });
  await setImmediate();
  parser.dispose();
  await rejected;
});

async function replyWith(json: unknown) {
  const { parser, worker } = createParser();
  const parsed = parser.parse(new ArrayBuffer(1), "test");
  await setImmediate();
  const { id } = worker.messages.find((message) => message.type === "parse")!;
  worker.onmessage({ data: { id, json } });
  return parsed.finally(() => parser.dispose());
}
const reply = (data: unknown) => replyWith(JSON.stringify(data));
// Parsed in the bundle's own realm, so compare plain copies.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

for (const data of [
  empty({ file_type: "CAMS", cas_type: "DETAILED", folios: [], statement_period: { from: "01-Apr-2023", to: "31-Mar-2025" } }),
  empty({ file_type: "KFINTECH", cas_type: "SUMMARY", folios: [], statement_period: { from: "31-Mar-2025", to: "31-Mar-2025" } }),
  empty({ file_type: "NSDL", accounts: [], nps: null, statement_period: { from: "01-03-2025", to: "31-03-2025" } }),
  empty({ file_type: "CDSL", accounts: [], nps: null, statement_period: { from: "01/03/2025", to: "31/03/2025" } }),
]) {
  test(`reads ${data.cas_type ?? data.file_type} statements`, { timeout: 1000 }, async () => {
    assert.deepEqual(plain(await reply(data)), data);
  });
}

// casparser's JSON for each made-up PDF (tests/parse.test.ts).
const fixtures: Partial<FixtureNames> = Object.fromEntries(
  await Promise.all(
    (await readdir("tests/fixtures"))
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => [name.slice(0, -".json".length), JSON.parse(await readFile(`tests/fixtures/${name}`, "utf8"))]),
  ),
);
/** A made-up statement's JSON after `change`. */
const edited = <K extends keyof FixtureNames>(name: K, change: (data: FixtureNames[K]) => unknown) => {
  const data = structuredClone(fixtures[name]!);
  change(data);
  return JSON.stringify(data);
};

test("returns every made-up statement as casparser gives it", { timeout: 10_000 }, async () => {
  for (const [name, data] of Object.entries(fixtures)) assert.deepEqual(plain(await reply(data)), data, name);
});

test("passes fields the add-on doesn't read, a folio without a holder, and an account total it can't read", { timeout: 1000 }, async () => {
  for (const json of [
    edited("made-up-cas", (d) => {
      // Deliberately passes an extra casparser field through.
      (d as CasData & { casparser_version: string }).casparser_version = "1.5";
      d.folios[0].schemes[0].valuation.date = "31-Mar-2025";
      // Deliberately passes an extra transaction field through.
      (d.folios[0].schemes[0].transactions[0] as CasTransaction & { note: unknown }).note = { printed: ["Purchase"] };
    }),
    edited("made-up-cas", (d) => Object.assign(d.folios[0], { PAN: null, name: null })),
    edited("made-up-cas", (d) => delete d.folios[0].schemes[0].transactions[0].nav_derived),
    // `accountGap` skips the check.
    edited("made-up-nsdl", (d) => (d.accounts[0].balance = "1e999999999")),
  ]) {
    assert.deepEqual(plain(await replyWith(json)), JSON.parse(json));
  }
});

const UNREADABLE = { kind: "parse", message: "Couldn't parse this PDF. Check that it is a CAMS, KFintech, NSDL or CDSL statement.", reason: undefined };
const row = (d: CasData) => d.folios[0].schemes[0].transactions[0];
const bond = (d: DepositoryData) => d.accounts[0].bonds[0];

test("accepts leap days, an UNKNOWN row, casparser 1.5.0's new row types, inclusive decimal bounds and printed bond maturity text", { timeout: 1000 }, async () => {
  const detailed = edited("made-up-cas", (d) => {
    d.statement_period.from = "29-Feb-2024";
    Object.assign(row(d), { date: "2024-02-29", type: "UNKNOWN" });
  });
  // casparser 1.5.0's new row types.
  const added = (["BONUS", "TRANSMISSION_IN", "TRANSMISSION_OUT"] satisfies TransactionType[]).map((type) => edited("made-up-cas", (d) => (row(d).type = type)));
  const depository = edited("made-up-nsdl", (d) => {
    Object.assign(bond(d), { maturity_date: "Perpetual", face_value: "1e+64", coupon_rate: "1e-64", value: "200".padStart(64, "0") });
  });
  for (const json of [detailed, ...added, depository]) assert.deepEqual(plain(await replyWith(json)), JSON.parse(json));
});

// The following cases deliberately pass malformed fixture values; each name says what it breaks.
for (const [name, json] of [
  ["the JSON in an array instead of a string", [JSON.stringify(fixtures["made-up-cas"])]],
  ["no JSON", undefined],
  ["invalid JSON", JSON.stringify(fixtures["made-up-cas"]).slice(0, -1)],
  ["null", "null"],
  ["an array", JSON.stringify([fixtures["made-up-cas"]])],
  ["a string", JSON.stringify("CAMS")],
  ["an unknown provider", edited("made-up-cas", (d) => (d.file_type = "UNKNOWN"))],
  ["a provider in lower case", edited("made-up-nsdl", (d) => (d.file_type = "nsdl" as never))],
  ["a CAMS statement with accounts", edited("made-up-cas", (d) => ((d as CasData & { accounts?: unknown }).accounts = []))],
  ["an undetermined CAMS statement with accounts", edited("made-up-cas", (d) => Object.assign(d, { cas_type: "UNKNOWN", accounts: [] }))],
  ["a CAMS statement without its type", edited("made-up-cas", (d) => delete (d as Partial<CasData>).cas_type)],
  ["an NSDL statement with a type", edited("made-up-nsdl", (d) => ((d as DepositoryData & { cas_type?: CasData["cas_type"] }).cas_type = "SUMMARY"))],
  ["an NSDL statement with folios instead of accounts", edited("made-up-nsdl", (d) => {
    // Deliberately substitutes accounts for folios and omits the required accounts.
    (d as DepositoryData & { folios?: CasData["folios"] }).folios = d.accounts as never;
    delete (d as Partial<DepositoryData>).accounts;
  })],
  ["a period date in an array", edited("made-up-cas", (d) => (d.statement_period.from = ["01-Apr-2023"] as never))],
  ["no period end", edited("made-up-cdsl", (d) => delete (d.statement_period as Partial<Statement["statement_period"]>).to)],
  ["no investor's email", edited("made-up-cas", (d) => (d.investor_info.email = null as never))],
  ["a warning that isn't text", edited("made-up-nsdl", (d) => (d.parse_warnings = [{ text: "MF holdings" }] as never))],
  // Detailed.
  ["a folio's PAN as a number", edited("made-up-cas", (d) => (d.folios[0].PAN = 1234 as never))],
  ["a malformed folio and an impossible period", edited("made-up-cas", (d) => {
    // Deliberately gives a number instead of a PAN.
    d.folios[0].PAN = 1234 as never;
    d.statement_period.from = "29-Feb-2023";
  })],
  ["a folio's name as false", edited("made-up-cas", (d) => (d.folios[0].name = false as never))],
  ["no closing balance worked out", edited("made-up-cas", (d) => delete (d.folios[0].schemes[0] as Partial<CasScheme>).close_calculated)],
  ["transactions in an object", edited("made-up-cas", (d) => (d.folios[0].schemes[0].transactions = {} as never))],
  ["a row without units", edited("made-up-cas", (d) => delete (row(d) as Partial<CasTransaction>).units)],
  ["a row type casparser doesn't have", edited("made-up-cas", (d) => (row(d).type = "BUY" as never))],
  ["an impossible row date", edited("made-up-cas", (d) => (row(d).date = "2023-02-29"))],
  ["a row date as printed", edited("made-up-cas", (d) => (row(d).date = "10-Apr-2023"))],
  ["units as a JSON number", edited("made-up-cas", (d) => (row(d).units = 103.088 as never))],
  ["an amount with a comma", edited("made-up-cas", (d) => (row(d).amount = "4,999.75"))],
  ["an empty NAV", edited("made-up-cas", (d) => (row(d).nav = ""))],
  ["the derived NAV flag as text", edited("made-up-cas", (d) => (row(d).nav_derived = "true" as never))],
  ["a gift's other folio as a number", edited("made-up-cas", (d) => (row(d).gift_folio = 92345678 as never))],
  ["a balance with an exponent past 64", edited("made-up-cas", (d) => (row(d).balance = "1353088e-65"))],
  // Summary.
  ["a summary without a NAV", edited("made-up-summary-kfintech", (d) => delete (d.folios[0].schemes[0].valuation as Partial<CasScheme["valuation"]>).nav)],
  ["a summary cost as a JSON number", edited("made-up-summary-cams", (d) => (d.folios[0].schemes[0].valuation.cost = 154554 as never))],
  ["a summary fund house as null", edited("made-up-summary-cams", (d) => (d.folios[0].amc = null as never))],
  ["a summary ISIN as a number", edited("made-up-summary-kfintech", (d) => (d.folios[0].schemes[0].isin = 5 as never))],
  // NSDL and CDSL.
  ["a bond's face value with an exponent past 64", edited("made-up-nsdl", (d) => (bond(d).face_value = "1e65"))],
  ["a bond's maturity as a number", edited("made-up-nsdl", (d) => (bond(d).maturity_date = 20310415 as never))],
  ["a share without an ISIN", edited("made-up-nsdl", (d) => (d.accounts[0].equities[0].isin = null as never))],
  ["an owner without a PAN", edited("made-up-nsdl", (d) => delete (d.accounts[0].owners[0] as Partial<DematOwner>).PAN)],
  ["a fund value longer than 64 characters", edited("made-up-nsdl", (d) => (d.accounts[0].mutual_funds[0].value = `${"0".repeat(56)}298381.44`))],
  ["an account without a type", edited("made-up-cdsl", (d) => (d.accounts[0].type = null as never))],
  ["a folio number as a number", edited("made-up-cdsl", (d) => (d.accounts[1].mutual_funds[0].folio = 91234567 as never))],
  ["NPS holdings in an array", edited("made-up-cdsl", (d) => (d.nps = [d.nps] as never))],
  ["a PRAN as a number", edited("made-up-cdsl", (d) => (d.nps!.pran = 9001 as never))],
  ["an NPS scheme without units", edited("made-up-cdsl", (d) => delete (d.nps!.schemes[0] as Partial<NpsAccount["schemes"][number]>).units)],
] satisfies [string, unknown][]) {
  test(`rejects a reply with ${name}`, { timeout: 1000 }, async () => {
    await assert.rejects(replyWith(json), UNREADABLE);
  });
}

test("says a statement that is neither detailed nor a summary is unsupported, before reading the rest", { timeout: 1000 }, async () => {
  await assert.rejects(reply({ file_type: "CAMS", cas_type: "UNKNOWN", statement_period: { from: "", to: "" } }), {
    kind: "unsupported",
    message: "Couldn't tell whether this CAMS statement is detailed or a summary.",
    reason: "We couldn't tell whether this CAMS statement is detailed or a summary.",
  });
  await assert.rejects(reply({ file_type: "KFINTECH", cas_type: "UNKNOWN" }), {
    kind: "unsupported",
    message: "Couldn't tell whether this KFINTECH statement is detailed or a summary.",
    reason: "We couldn't tell whether this KFintech statement is detailed or a summary.",
  });
});

// casparser 1.5.0 returns an empty period when it can't find the statement's.
for (const [name, data, period] of [
  ["a detailed", { file_type: "CAMS", cas_type: "DETAILED", folios: [] }, { from: "", to: "" }],
  ["a detailed", { file_type: "KFINTECH", cas_type: "DETAILED", folios: [] }, { from: "01-Apr-2023", to: "" }],
  ["a detailed", { file_type: "CAMS", cas_type: "DETAILED", folios: [] }, { from: "29-Feb-2023", to: "31-Mar-2025" }],
  ["a summary", { file_type: "CAMS", cas_type: "SUMMARY", folios: [] }, { from: "", to: "" }],
  ["an NSDL", { file_type: "NSDL", accounts: [], nps: null }, { from: "", to: "" }],
  ["an NSDL", { file_type: "NSDL", accounts: [], nps: null }, { from: "01-04-2025", to: "31-04-2025" }],
  ["a CDSL", { file_type: "CDSL", accounts: [], nps: null }, { from: "", to: "31/03/2025" }],
  ["a CDSL", { file_type: "CDSL", accounts: [], nps: null }, { from: "00/03/2025", to: "31/03/2025" }],
] satisfies [string, Partial<Statement>, { from: string; to: string }][]) {
  test(`rejects ${name} statement with period ${JSON.stringify(period)}`, { timeout: 1000 }, async () => {
    await assert.rejects(reply(empty({ ...data, statement_period: period })), {
      kind: "parse",
      message: "casparser couldn't read this statement's date or period, so it can't be imported.",
      reason: "We couldn't find its date or the period it covers.",
    });
  });
}

test("parse errors do not put extracted data into the Worker reply", async () => {
  const source = await readFile("src/cas/worker.js", "utf8");
  const replies: unknown[] = [];
  const context = vm.createContext({ self: {}, postMessage: (reply: unknown) => replies.push(reply), Uint8Array });
  vm.runInContext(source, context);
  vm.runInContext('pyodide = Promise.resolve(() => { throw { type: "ParserError", message: "private-input@example.com ABCDE1234F" }; });', context);
  await context.self.onmessage({ data: { type: "parse", id: 7, pdf: new ArrayBuffer(1), password: "secret" } });
  assert.deepEqual(JSON.parse(JSON.stringify(replies)), [{ id: 7, errorType: "ParserError" }]);
});

test("a fatal Pyodide error is reported as fatal, without its message", async () => {
  const source = await readFile("src/cas/worker.js", "utf8");
  const replies: unknown[] = [];
  const context = vm.createContext({ self: {}, postMessage: (reply: unknown) => replies.push(reply), Uint8Array });
  vm.runInContext(source, context);
  vm.runInContext('pyodide = Promise.resolve(() => { throw Object.assign(new Error("Unreachable code should not be executed"), { pyodide_fatal_error: true }); });', context);
  await context.self.onmessage({ data: { type: "parse", id: 8, pdf: new ArrayBuffer(1), password: "secret" } });
  assert.deepEqual(JSON.parse(JSON.stringify(replies)), [{ id: 8, fatal: true }]);
});
