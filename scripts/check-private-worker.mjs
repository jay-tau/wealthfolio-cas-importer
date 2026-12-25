// The sandboxed half of check-private.mjs (#379). Reads each statement it's given at
// /slots/<slot>.pdf, with the password at /slots/<slot>.password or none, parses it with casparser
// under Pyodide and prepares it as the add-on does, without Wealthfolio. Writes one line of JSON to
// standard output: a count from COUNT_KEYS or a code from SLOT_ERRORS for each slot, never anything
// read from a statement. Keeps the statements, passwords and what's read from them in memory.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readHoldings } from "../src/cas/holdings.ts";
import { mapStatement, rowsMissClosing, withoutClosed, withReadableNames } from "../src/cas/mapping.ts";
import { planImport, rowsOf, statementDay } from "../src/cas/plan.ts";
import { isDepository } from "../src/cas/types.ts";
import { folioKey, fundKey } from "../src/lib/choices.ts";
import { readWarning } from "../src/lib/parse-warnings.ts";
import { COUNT_KEYS, SLOTS_DIR } from "./check-private.mjs";

/**
 * Made-up choices for a detailed statement: an account for each folio and an INR asset for each
 * fund, the opening units already in Wealthfolio, no existing activities and no bank account.
 * Transactions of funds whose rows don't add up stay held.
 */
const CHOICES = {
  target: (folio, scheme) => ({
    accountId: folioKey(folio),
    asset: { symbol: fundKey(scheme), quoteCcy: "INR", instrumentType: "MUTUALFUND" },
    openingCovered: true,
  }),
  alreadyImported: () => false,
  entered: () => false,
};

/** "detailed", "summary" or "depository" for the statements the add-on reads, as `CasParser.parse` tells them; else undefined. */
function statementKind(data) {
  if (!plainObject(data) || !Array.isArray(data.parse_warnings)) return undefined;
  if (isDepository(data)) return Array.isArray(data.accounts) && (data.file_type === "NSDL" || data.file_type === "CDSL") ? "depository" : undefined;
  if (!Array.isArray(data.folios) || (data.file_type !== "CAMS" && data.file_type !== "KFINTECH")) return undefined;
  return data.cas_type === "DETAILED" ? "detailed" : data.cas_type === "SUMMARY" ? "summary" : undefined;
}

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The RULE_KEYS counts of a detailed statement's `mapping` and `rows`, `rowsOf(mapping)`: scheme
 * sections whose rows miss their closing balance, each counted once, with a row whose transaction
 * isn't held; each row with the account and nonempty source record ID of an earlier row; and held
 * transactions with any of their rows, matched by line number, among `rows`.
 */
export function ruleCounts(mapping, rows) {
  const unheld = new Set();
  for (const { scheme, transaction } of mapping.outcomes) {
    if (transaction && !transaction.held) unheld.add(scheme);
  }
  const ids = new Map();
  let duplicates = 0;
  for (const { accountId, sourceRecordId } of rows) {
    if (!sourceRecordId) continue;
    if (!ids.has(accountId)) ids.set(accountId, new Set());
    const seen = ids.get(accountId);
    if (seen.has(sourceRecordId)) duplicates++;
    else seen.add(sourceRecordId);
  }
  const offered = new Set(rows.map((row) => row.lineNumber));
  let heldOffered = 0;
  for (const { held, activity, cash, bank, arriving, receiving } of mapping.transactions) {
    if (held && [activity, cash, bank, arriving?.activity, receiving?.activity].some((row) => row && offered.has(row.lineNumber))) {
      heldOffered++;
    }
  }
  return {
    "rules.unheldUnbalancedSchemes": [...unheld].filter(rowsMissClosing).length,
    "rules.duplicateRowIds": duplicates,
    "rules.heldTransactionsOffered": heldOffered,
  };
}

/** A statement's counts. */
function countStatement(data, kind) {
  const counts = new Map(COUNT_KEYS.map((key) => [key, 0]));
  const add = (key, by = 1) => {
    if (!counts.has(key)) throw new Error("Not a count");
    counts.set(key, counts.get(key) + by);
  };
  for (const text of data.parse_warnings) {
    const warning = readWarning(text);
    // Keep comparisons with baselines recorded before the CDSL ISIN warnings existed.
    const kind = warning.kind === "isin" ? (warning.isin ? "other" : "skipped") : warning.kind;
    add(`warnings.${kind}`);
  }
  if (kind === "detailed") {
    const schemes = data.folios.flatMap((folio) => folio.schemes);
    add("folios", data.folios.length);
    add("schemes", schemes.length);
    for (const scheme of schemes) {
      add("transactionRows", scheme.transactions.length);
      add(rowsMissClosing(scheme) ? "schemesOutsideTolerance" : "schemesWithinTolerance");
    }
    const mapping = mapStatement(withoutClosed(withReadableNames(data)), CHOICES);
    const rows = rowsOf(mapping);
    // #435: what the import sends, as the plan has it with no activities and every row passing
    // Wealthfolio's check: it leaves out a gift or transmission that Wealthfolio's import could link
    // with another transaction's transfer. Count the refused statement rows as left out.
    const planned = planImport(mapping, [], rows.map((row) => ({ ...row, isValid: true })), new Map());
    const refused = new Set(planned.filter((t) => t.status === "invalid").map((t) => t.transaction));
    const offered = {
      ...mapping,
      transactions: mapping.transactions.filter((t) => !refused.has(t)),
      outcomes: mapping.outcomes.filter(({ transaction }) => !refused.has(transaction)),
    };
    const offeredRows = rowsOf(offered);
    for (const row of offeredRows) add(`rows.${row.activityType}`);
    add("heldTransactions", mapping.transactions.filter((t) => t.held).length);
    for (const { leftOut, transaction } of mapping.outcomes) {
      if (leftOut) add(`leftOut.${leftOut.kind}`);
      else if (refused.has(transaction)) add("leftOut.row");
    }
    for (const [key, count] of Object.entries(ruleCounts(offered, offeredRows))) add(key, count);
  } else {
    const holdings = readHoldings(data);
    for (const source of holdings.sources) for (const holding of source.holdings) add(`holdings.${holding.kind}`);
    add("holdingsLeftOut", holdings.leftOut.length);
    add("accountGaps", holdings.gaps?.length ?? 0);
  }
  return Object.fromEntries(counts);
}

/** `{ counts }` for casparser's JSON text, or `{ error }`. */
export function countJson(json) {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return { error: "ParseError" };
  }
  const kind = statementKind(data);
  if (!kind) return { error: "UnsupportedStatement" };
  // casparser leaves the period's dates empty when it can't find them, rather than failing.
  try {
    statementDay(data.statement_period.from);
    statementDay(data.statement_period.to);
  } catch {
    return { error: "UnreadablePeriod" };
  }
  try {
    return { counts: countStatement(data, kind) };
  } catch {
    return { error: "PrepareError" };
  }
}

class SlotError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireFile(stat, { dev, ino }) {
  if (!stat?.isFile() || stat.nlink !== 1n || String(stat.dev) !== dev || String(stat.ino) !== ino) throw new SlotError("FileChanged");
}

/** A mounted file's bytes, if it's still the file the launcher checked. */
function readMounted(path, file) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireFile(fstatSync(fd, { bigint: true }), file);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** `{ counts }` or `{ error }` for a slot of the job. */
function checkSlot(parse, { slot, pdf, password }) {
  let bytes;
  let text = "";
  try {
    bytes = readMounted(`${SLOTS_DIR}/${slot}.pdf`, pdf);
    if (password) {
      // As typed into the add-on: every character, nothing trimmed.
      const raw = readMounted(`${SLOTS_DIR}/${slot}.password`, password);
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      } catch {
        throw new SlotError("PasswordNotUtf8");
      }
    }
  } catch (error) {
    if (error instanceof SlotError) return { error: error.code };
    throw error;
  }
  let json;
  try {
    json = parse(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), text);
  } catch (error) {
    // The message can hold text from the statement; only the exception's type is kept.
    if (error?.pyodide_fatal_error) throw error;
    return { error: error?.type === "IncorrectPasswordError" ? "IncorrectPasswordError" : "ParseError" };
  }
  return countJson(json);
}

async function main() {
  // Nothing but the result reaches the launcher, which discards standard error.
  for (const name of ["log", "info", "warn", "error", "debug", "trace", "dir", "dirxml", "table"]) console[name] = () => {};
  process.removeAllListeners("warning");
  process.on("warning", () => {});
  const job = JSON.parse(readFileSync(0, "utf8"));
  // A source path can change before Bubblewrap binds it. Reject the job before using the parser.
  for (const { slot, pdf, password } of job.slots) {
    for (const [extension, file] of [["pdf", pdf], ["password", password]]) {
      if (file) requireFile(lstatSync(`${SLOTS_DIR}/${slot}.${extension}`, { bigint: true, throwIfNoEntry: false }), file);
    }
  }
  const { loadRuntime } = await import("../tests/runtime.mjs");
  const py = await loadRuntime();
  const parse = py.pyimport("cas_parse").parse;
  const results = job.slots.map((entry) => ({ slot: entry.slot, ...checkSlot(parse, entry) }));
  process.stdout.write(`${JSON.stringify({ results })}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
