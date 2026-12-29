// The sandboxed half of check-private.ts (#379). Reads each statement it's given at
// /slots/<slot>.pdf, with the password at /slots/<slot>.password or none, parses it with casparser
// under Pyodide and prepares it as the add-on does, without Wealthfolio. Writes one line of JSON to
// standard output: a count from COUNT_KEYS or a code from SLOT_ERRORS for each slot, never anything
// read from a statement. Keeps the statements, passwords and what's read from them in memory.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { fileURLToPath } from "node:url";
import { readHoldings } from "../src/cas/holdings.ts";
import { mapStatement, rowsMissClosing, withoutClosed, withReadableNames } from "../src/cas/mapping.ts";
import type { Mapping, MappingInput } from "../src/cas/mapping.ts";
import { planImport, rowsOf, statementDay } from "../src/cas/plan.ts";
import { isDepository } from "../src/cas/types.ts";
import type { Statement } from "../src/cas/types.ts";
import { folioKey, fundKey } from "../src/lib/choices.ts";
import { readWarning } from "../src/lib/parse-warnings.ts";
import { COUNT_KEYS, SLOTS_DIR } from "./check-private.ts";
import type { FileId, SlotErrorCode, SlotResultData, WorkerJob } from "./check-private.ts";

/**
 * Made-up choices for a detailed statement: an account for each folio and an INR asset for each
 * fund, the opening units already in Wealthfolio, no existing activities and no bank account.
 * Transactions of funds whose rows don't add up stay held.
 */
const CHOICES: MappingInput = {
  target: (folio, scheme) => ({
    accountId: folioKey(folio),
    asset: { symbol: fundKey(scheme), quoteCcy: "INR", instrumentType: "MUTUALFUND" },
    openingCovered: true,
  }),
  alreadyImported: () => false,
  entered: () => false,
};

/** Whether the parser returned a statement the add-on reads. */
function supportedStatement(data: Statement) {
  if (!plainObject(data) || !Array.isArray(data.parse_warnings)) return false;
  if (isDepository(data)) return Array.isArray(data.accounts) && (data.file_type === "NSDL" || data.file_type === "CDSL");
  return Array.isArray(data.folios) && (data.file_type === "CAMS" || data.file_type === "KFINTECH") &&
    (data.cas_type === "DETAILED" || data.cas_type === "SUMMARY");
}

const plainObject = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The RULE_KEYS counts of a detailed statement's `mapping` and `rows`, `rowsOf(mapping)`: scheme
 * sections whose rows miss their closing balance, each counted once, with a row whose transaction
 * isn't held; each row with the account and nonempty source record ID of an earlier row; and held
 * transactions with any of their rows, matched by line number, among `rows`.
 */
export function ruleCounts(mapping: Pick<Mapping, "outcomes" | "transactions">, rows: ReturnType<typeof rowsOf>) {
  const unheld = new Set<Mapping["outcomes"][number]["scheme"]>();
  for (const { scheme, transaction } of mapping.outcomes) {
    if (transaction && !transaction.held) unheld.add(scheme);
  }
  const ids = new Map<string, Set<string>>();
  let duplicates = 0;
  for (const { accountId, sourceRecordId } of rows) {
    if (!sourceRecordId) continue;
    let seen = ids.get(accountId);
    if (!seen) {
      seen = new Set();
      ids.set(accountId, seen);
    }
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
function countStatement(data: Statement) {
  const counts = new Map(COUNT_KEYS.map((key) => [key, 0]));
  const add = (key: string, by = 1) => {
    const count = counts.get(key);
    if (count === undefined) throw new Error("Not a count");
    counts.set(key, count + by);
  };
  for (const text of data.parse_warnings) {
    const warning = readWarning(text);
    // Keep comparisons with baselines recorded before the CDSL ISIN warnings existed.
    const kind = warning.kind === "isin" ? (warning.isin ? "other" : "skipped") : warning.kind;
    add(`warnings.${kind}`);
  }
  if (!isDepository(data) && data.cas_type === "DETAILED") {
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
      outcomes: mapping.outcomes.filter(({ transaction }) => !transaction || !refused.has(transaction)),
    };
    const offeredRows = rowsOf(offered);
    for (const row of offeredRows) add(`rows.${row.activityType}`);
    add("heldTransactions", mapping.transactions.filter((t) => t.held).length);
    for (const { leftOut, transaction } of mapping.outcomes) {
      if (leftOut) add(`leftOut.${leftOut.kind}`);
      else if (transaction && refused.has(transaction)) add("leftOut.row");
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
export function countJson(json: string): SlotResultData {
  let data: Statement;
  try {
    data = JSON.parse(json);
  } catch {
    return { error: "ParseError" };
  }
  if (!supportedStatement(data)) return { error: "UnsupportedStatement" };
  // casparser leaves the period's dates empty when it can't find them, rather than failing.
  try {
    statementDay(data.statement_period.from);
    statementDay(data.statement_period.to);
  } catch {
    return { error: "UnreadablePeriod" };
  }
  try {
    return { counts: countStatement(data) };
  } catch {
    return { error: "PrepareError" };
  }
}

class SlotError extends Error {
  readonly code: SlotErrorCode;

  constructor(code: SlotErrorCode) {
    super(code);
    this.code = code;
  }
}

function requireFile(stat: BigIntStats | undefined, { dev, ino }: FileId) {
  if (!stat?.isFile() || stat.nlink !== 1n || String(stat.dev) !== dev || String(stat.ino) !== ino) throw new SlotError("FileChanged");
}

/** A mounted file's bytes, if it's still the file the launcher checked. */
function readMounted(path: string, file: FileId) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireFile(fstatSync(fd, { bigint: true }), file);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** `{ counts }` or `{ error }` for a slot of the job. */
type ParseStatement = (bytes: Uint8Array, password: string) => string;

function checkSlot(parse: ParseStatement, { slot, pdf, password }: WorkerJob["slots"][number]): SlotResultData {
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
    const pythonError = error as { pyodide_fatal_error?: boolean; type?: string } | undefined;
    if (pythonError?.pyodide_fatal_error) throw error;
    return { error: pythonError?.type === "IncorrectPasswordError" ? "IncorrectPasswordError" : "ParseError" };
  }
  return countJson(json);
}

async function main() {
  // Nothing but the result reaches the launcher, which discards standard error.
  for (const name of ["log", "info", "warn", "error", "debug", "trace", "dir", "dirxml", "table"] as const) console[name] = () => {};
  process.removeAllListeners("warning");
  process.on("warning", () => {});
  const job: WorkerJob = JSON.parse(readFileSync(0, "utf8"));
  // A source path can change before Bubblewrap binds it. Reject the job before using the parser.
  for (const { slot, pdf, password } of job.slots) {
    for (const [extension, file] of [["pdf", pdf], ["password", password]] as const) {
      if (file) requireFile(lstatSync(`${SLOTS_DIR}/${slot}.${extension}`, { bigint: true, throwIfNoEntry: false }), file);
    }
  }
  const { loadRuntime } = await import("../tests/runtime.ts");
  const py = await loadRuntime();
  const { parse }: { parse: ParseStatement } = py.pyimport("cas_parse");
  const results = job.slots.map((entry) => ({ slot: entry.slot, ...checkSlot(parse, entry) }));
  process.stdout.write(`${JSON.stringify({ results })}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
