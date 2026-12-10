import type { ActivityCharge, ActivityImport, ActivityType } from "@wealthfolio/addon-sdk";
import { hasSegregatedMarker, readableName } from "../lib/fund-name.ts";
import { plural } from "../lib/plural.ts";
import { grouped, longDate, movements, quantity as quantityText, rupees } from "../lib/review-format.ts";
import { sha256 } from "../lib/sha256.ts";
import { abs, add, cmp, dec, type Dec, format, isZero, mul, neg, step, sub } from "./decimal.ts";
import { fundRef } from "./plan.ts";
import type { CasData, CasFolio, CasScheme, CasTransaction, TransactionType } from "./types.ts";

// casparser's statement → the rows sent to Wealthfolio's `activities.checkImport` and
// `activities.import`. Pure: the user's choices come in, rows and warnings come out.

/** The fund the user confirmed from `market.searchTicker`. No `assetId`, so import keys stay stable. */
export interface FundAsset {
  symbol: string;
  exchangeMic?: string;
  quoteCcy: string;
  instrumentType: string;
  providerId?: string;
  providerSymbol?: string;
}

export interface SchemeTarget {
  accountId: string;
  asset: FundAsset;
  /** Wealthfolio already has the units in `scheme.open`, with their original costs and dates. */
  openingCovered: boolean;
  /** The Wealthfolio account purchases are paid from and redemptions and payouts paid into, if any. */
  bankAccountId?: string;
  /** The user chose to import the scheme's rows even though they don't add up to its closing balance. */
  importUnbalanced?: boolean;
}

export interface MappingInput {
  /** The account chosen for the folio and the asset for the fund; undefined leaves the scheme out. */
  target(folio: CasFolio, scheme: CasScheme): SchemeTarget | undefined;
  /** Whether Wealthfolio has this row by ID or by matching values. Asked about reversals. */
  alreadyImported(activity: ActivityImport): boolean;
  /** Whether the add-on recorded this ID in the account. The ID may belong to another fund. */
  hasRecord?(accountId: string, id: string): boolean;
  /**
   * Whether Wealthfolio has activities that may be this gift's row, entered by hand or imported:
   * `giftEntries` in `plan.ts`. Asked about gifts left out because both sides go to one account.
   */
  entered?(activity: ActivityImport): boolean;
}

export interface MappedTransaction {
  /** Its folio's fund house, which tells it from another fund house's folio with its number. */
  amc: string;
  folio: string;
  scheme: string;
  /** The statement's transaction, then the charges in its `tax`. */
  rows: CasTransaction[];
  activity: ActivityImport;
  /**
   * The fund account's cash row that balances `activity`: a DEPOSIT or WITHDRAWAL, or a transfer
   * from or to the bank account. A reinvested dividend balances itself.
   */
  cash?: ActivityImport;
  /** The bank account's side of a transfer in `cash`. Wealthfolio links the two when it imports them together. */
  bank?: ActivityImport;
  /**
   * A merger's new fund: its scheme, rows and `CONVERSION_IN` row. `activity` is then the old fund's
   * `CONVERSION_OUT` row, and the two are imported together or not at all.
   */
  arriving?: { scheme: string; rows: CasTransaction[]; activity: ActivityImport };
  /** For a merger: the earlier sale, withdrawal, purchase and deposit, without price or amount when unknown. */
  earlier?: ActivityImport[];
  /**
   * A gift between two folios of this statement, in different accounts: the receiving folio's
   * `TRANSFER_IN`. `activity` is then the giving folio's `TRANSFER_OUT`, and Wealthfolio's import
   * links the two, as they have the same day, fund, units and price.
   */
  receiving?: { folio: string; scheme: string; rows: CasTransaction[]; activity: ActivityImport };
  /** Fields of `activity` whose values stand in for ones the statement doesn't give. */
  standIns?: (keyof ActivityImport)[];
  /**
   * The funds whose rows don't add up that hold it back, its own or a merger's or gift's other side's:
   * it isn't checked or imported until the user chooses to import each with its difference.
   * Wealthfolio may have it already.
   */
  held?: { folio: CasFolio; scheme: CasScheme }[];
}

export interface MappingWarning {
  /** The folio's fund house, which tells it from another fund house's folio with its number. */
  amc: string;
  folio: string;
  scheme: string;
  /** The statement section, even when two sections of the same folio print the same name. */
  section: CasScheme;
  /** Empty when the warning is about the whole scheme. */
  rows: CasTransaction[];
  message: string;
  /** False for a caveat on rows that are imported. */
  leftOut: boolean;
  /**
   * The scheme's rows don't add up to its closing balance. Its transactions are held back until
   * `SchemeTarget.importUnbalanced` is set.
   */
  unbalanced?: true;
  /** For `unbalanced`: the units the rows add up to, and the statement's closing units. */
  units?: { added: string; closing: string };
}

/**
 * Why a statement row isn't part of a transaction: its scheme has no account or fund (`unchosen`),
 * starts with units Wealthfolio doesn't have (`opening`) or is left out as a whole for another reason
 * (`scheme`); it's a reversed row or its reversal (`reversal`); or the row itself can't be imported
 * (`row`). A row of a fund whose rows don't add up is part of a `held` transaction.
 */
export type LeftOutKind = "unchosen" | "opening" | "scheme" | "reversal" | "row";

/**
 * A statement row that records something, and what the import does with it: every row of the
 * statement's schemes but event-only rows and charges added to a transaction. A merger's or a gift's
 * two rows share their transaction.
 */
export interface RowOutcome {
  folio: CasFolio;
  scheme: CasScheme;
  row: CasTransaction;
  transaction?: MappedTransaction;
  leftOut?: { kind: LeftOutKind; reason: string };
}

export interface Mapping {
  transactions: MappedTransaction[];
  warnings: MappingWarning[];
  /** Each statement row's outcome, in the statement's order. */
  outcomes: RowOutcome[];
}

const CURRENCY = "INR";
const PAISA = dec("0.01");
const HALF = dec("0.5");
const ZERO = dec("0");
/** An amount in a message as the Review screen writes rupees: "₹1,02,310.50". What's imported keeps every decimal. */
const shown = (amount: Dec) => rupees(format(amount));
/** Units in a message as the Review screen writes them: "1,000.000 units". What's imported keeps them as printed. */
const shownUnits = (units: string) => quantityText("unit", units);
/** casparser's tolerance when it checks the rows against the printed unit balances. */
export const UNIT_TOLERANCE = dec("0.005");

type Kind = "buy" | "sell" | "payout" | "reinvest" | "gift" | "segregation" | "bonus";

/**
 * The transaction a row of each type casparser declares makes, if any. Charges, reversals and the
 * rows #1 leaves for later make none.
 */
const KINDS: Record<TransactionType, Kind | null> = {
  PURCHASE: "buy",
  PURCHASE_SIP: "buy",
  SWITCH_IN: "buy",
  SWITCH_IN_MERGER: "buy",
  REDEMPTION: "sell",
  SWITCH_OUT: "sell",
  SWITCH_OUT_MERGER: "sell",
  DIVIDEND_PAYOUT: "payout",
  DIVIDEND_REINVEST: "reinvest",
  GIFT_IN: "gift",
  GIFT_OUT: "gift",
  SEGREGATION: "segregation",
  BONUS: "bonus",
  // Added to a transaction: see CHARGES.
  STAMP_DUTY_TAX: null,
  STT_TAX: null,
  TDS_TAX: null,
  // Matched with the trade it reverses.
  REVERSAL: null,
  // Left out: see UNSUPPORTED.
  TRANSMISSION_IN: null,
  TRANSMISSION_OUT: null,
  MISC: null,
  UNKNOWN: null,
};

/**
 * The transaction a row of this type makes, if any. A type casparser adds later makes none, and is
 * left out with UNKNOWN's warning, though `CasParser.parse` rejects a statement with one.
 */
const kindOf = (type: TransactionType) => KINDS[type] ?? undefined;

/** A bounced purchase casparser still types as a redemption. */
export const isBouncedPurchase = ({ type, description }: CasTransaction) =>
  type === "REDEMPTION" && /\baccount\s+closed\s+or\s+transferred\b/i.test(description);

const SWITCH_WORDS = /switch|\bs\s*t\s*p\b|systematic\s+transfer/i;
const OLD_REVERSAL_WORDS = /reversal|rejection|dishonoured|mismatch|insufficient\s+balance|payment\s+not\s+received/i;

/** How casparser 1.4.1 would type a row reclassified in 1.5.0. */
function earlierType(row: CasTransaction): TransactionType {
  const { type, units, description } = row;
  if (type !== "REVERSAL" && type !== "BONUS" && type !== "TRANSMISSION_IN" && type !== "TRANSMISSION_OUT") return type;
  if (units === null || isZero(dec(units))) return type;
  const added = dec(units).n > 0n;
  if (!added && type === "REVERSAL" && OLD_REVERSAL_WORDS.test(description)) return type;
  if (SWITCH_WORDS.test(description)) {
    if (/merger/i.test(description)) return added ? "SWITCH_IN_MERGER" : "SWITCH_OUT_MERGER";
    return added ? "SWITCH_IN" : "SWITCH_OUT";
  }
  if (added && /segregat/i.test(description)) return "SEGREGATION";
  if (added && /sip|systematic|instal+ment|sys.+?invest/is.test(description)) return "PURCHASE_SIP";
  return added ? "PURCHASE" : "REDEMPTION";
}

/**
 * Charge rows, and the transactions each kind can belong to. A charge on a gift's or a segregated
 * portfolio's credit's day may be theirs, which their rows can't carry, so it keeps them out.
 */
const CHARGES: Partial<Record<TransactionType, { name: string; label: string; kinds: Kind[] }>> = {
  STAMP_DUTY_TAX: { name: "stamp duty", label: "Stamp duty", kinds: ["buy", "reinvest", "gift", "segregation"] },
  STT_TAX: { name: "STT", label: "STT", kinds: ["sell", "gift", "segregation"] },
  TDS_TAX: { name: "TDS", label: "TDS", kinds: ["sell", "payout", "reinvest", "gift", "segregation"] },
};

/** Rows whose money comes from or goes to the investor's bank account. */
const BANKED = new Set<TransactionType>(["PURCHASE", "PURCHASE_SIP", "REDEMPTION", "DIVIDEND_PAYOUT"]);

/** Rows #1 leaves for later. */
const UNSUPPORTED: Partial<Record<TransactionType, string>> = {
  UNKNOWN: "casparser couldn't tell what this row is, so it isn't imported.",
  MISC: "casparser couldn't tell what this row is, so it isn't imported.",
  TRANSMISSION_IN: "Units received by transmission aren't imported yet.",
  TRANSMISSION_OUT: "Units passed on by transmission aren't imported yet.",
};

/** Wealthfolio deletes both sides of a linked transfer, and the bank's side may be the user's own row. */
const REVERSAL_CASH_NOTE =
  "If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.";
const MERGER_REVERSAL_NOTE =
  "Review both sides of the merger against the PDF. In Wealthfolio, check the conversion or any trades and cash from an older import.";

interface Scheme {
  folio: CasFolio;
  scheme: CasScheme;
  target?: SchemeTarget;
  /** Leaves out the whole scheme. */
  problem?: string;
  /** What `problem` is about. */
  problemKind?: "unchosen" | "opening" | "scheme";
  /** How the rows miss the closing balance. Holds back the scheme's transactions unless `target.importUnbalanced`. */
  unbalanced?: string;
  /** The units the rows add up to, and the closing units, when they miss. */
  units?: { added: string; closing: string };
  entries: Entry[];
}

interface Entry {
  scheme: Scheme;
  index: number;
  row: CasTransaction;
  kind?: Kind;
  /** For a charge row: whether it was added to a transaction. */
  attached?: boolean;
  charges: CasTransaction[];
  /** Leaves out the transaction and its cash. */
  problem?: string;
  reverses?: Entry;
  reversedBy?: Entry;
  /** Later reversals that also match this trade after `reversedBy` was matched with it. They aren't imported. */
  alsoMatchedBy?: Entry[];
  /** Why a purchase matched with a reversal may have put this redemption's units back. */
  putBackNotes?: string[];
  /** The reversal names a merger, even when an older parser saw an ordinary trade. */
  mergerReversal?: boolean;
  /** A bounced purchase casparser still types as a redemption: "Account Closed OR Transferred". */
  bounce?: boolean;
  /** The merger leg this reversal could undo. */
  undoesMerger?: "SWITCH_IN_MERGER" | "SWITCH_OUT_MERGER";
  /** The other leg of a merger. */
  partner?: Entry;
  /** The other side of a gift between two folios of this statement. */
  counterpart?: Entry;
  rows?: {
    activity: ActivityImport;
    cash?: ActivityImport;
    bank?: ActivityImport;
    /** Imported, with this caveat. */
    note?: string;
    /** A merger's rows as v1.2.0 and earlier imported them. */
    earlier?: ActivityImport[];
    standIns?: (keyof ActivityImport)[];
  };
}

export function mapStatement(data: CasData, input: MappingInput): Mapping {
  const schemes = data.folios.flatMap((folio) =>
    folio.schemes.map((scheme) => readScheme(folio, scheme, data.statement_period.from, input)),
  );
  for (const folio of data.folios) matchMergers(schemes.filter((s) => s.folio === folio));
  matchGifts(schemes);
  const wrongAsset = checkSegregated(schemes);
  const ids = rowIds(schemes);
  for (const entry of schemes.flatMap((s) => s.entries)) {
    const target = entry.scheme.target;
    if (!entry.kind || entry.problem || entry.scheme.problem || !target) continue;
    const rows = rowsFor(entry, entry.kind, target);
    if (typeof rows === "string") entry.problem = rows;
    else {
      if (entry.kind === "sell" && segregated(entry.scheme)) rows.note = [rows.note, SEGREGATED_PAYOUT].filter(Boolean).join(" ");
      entry.rows = identify(rows, entry, ids.get(entry.scheme)![entry.index]);
    }
  }
  const fails = (entry: Entry) => !!(entry.problem || entry.scheme.problem);
  for (const scheme of schemes) {
    for (const entry of scheme.entries) {
      if (entry.partner && !fails(entry)) {
        if (entry.partner.reversedBy) entry.problem = "A reversal matches the other half of this merger, so neither half is imported.";
        else if (fails(entry.partner)) entry.problem = "The other half of this merger can't be imported, so neither half is.";
      }
    }
  }
  pairGifts(schemes, fails, input);

  const mapping: Mapping = { transactions: [], warnings: [], outcomes: [] };
  // Each counted row's transaction, or why it's left out, resolved once every transaction is made.
  const made = new Map<Entry, MappedTransaction>();
  const counted: { entry: Entry; leftOut?: RowOutcome["leftOut"] }[] = [];
  let lineNumber = 0;
  const number = (activity: ActivityImport) => ({ ...activity, lineNumber: ++lineNumber });
  for (const state of schemes) {
    const { folio, scheme, target, problem, unbalanced, units, entries } = state;
    const where = { amc: folio.amc, folio: folio.folio, scheme: scheme.scheme };
    const warn = (rows: CasTransaction[], message: string, leftOut = true) =>
      mapping.warnings.push({ ...where, section: scheme, rows, message, leftOut });
    if (problem) {
      warn([], problem);
      for (const entry of entries) {
        if (entry.attached) continue;
        if (target && !wrongAsset.has(state)) {
          // Nothing of this fund is imported, but Wealthfolio can have a reversed trade, or the
          // reversal, from an earlier import.
          const id = ids.get(state)![entry.index];
          const original = entry.reverses;
          // The original's rows aren't built for a fund left out whole, and the warning needs them
          // to tell whether Wealthfolio has them.
          const built = original?.kind && !original.problem && rowsFor(original, original.kind, target);
          const checked = original && typeof built === "object" ? { ...original, rows: identify(built, original, ids.get(state)![original.index]) } : original;
          // An unmatched reversal keeps its own warning too, as the fund's problem doesn't say to check it,
          // and so does a redemption that a purchase a reversal undoes may have put back.
          const message = checked
            ? withEarlierReversal(reversalMessage(checked, input), entry, target, id, input)
            : (entry.row.type === "REVERSAL" || entry.bounce) && entry.problem
              ? withEarlierReversal(entry.problem, entry, target, id, input)
              : (entry.putBackNotes?.join(" ") ?? earlierReversalNote(entry, target, id, input));
          if (message) warn([...(original ? [original.row, ...original.charges] : []), entry.row, ...entry.charges], message);
        }
        counted.push({ entry, leftOut: { kind: state.problemKind ?? "scheme", reason: problem } });
      }
      continue;
    }
    if (unbalanced) {
      const held = heldBack(state);
      const message = held
        ? `${unbalanced} None of this fund's rows are imported unless you choose to import it with this difference: then check them against the PDF.`
        : `${unbalanced} Its rows are imported with this difference, as you chose: check them against the PDF, and after importing add or correct the missing rows in Wealthfolio.`;
      mapping.warnings.push({ ...where, section: scheme, rows: [], message, leftOut: held, unbalanced: true, units });
    }
    for (const entry of entries) {
      const rows = [entry.row, ...entry.charges];
      if (entry.attached) continue;
      if (entry.reverses) {
        const original = entry.reverses;
        const message = withEarlierReversal(reversalMessage(original, input), entry, target!, ids.get(state)![entry.index], input);
        warn([original.row, ...original.charges, ...rows], message);
        const leftOut = { kind: "reversal" as const, reason: message };
        counted.push({ entry: original, leftOut }, { entry, leftOut });
      } else if (entry.reversedBy) {
        continue;
      } else if (entry.problem) {
        const problem = withEarlierReversal(entry.problem, entry, target!, ids.get(state)![entry.index], input);
        warn(rows, problem);
        counted.push({ entry, leftOut: { kind: "row", reason: problem } });
      } else if (entry.rows && entry.partner) {
        counted.push({ entry });
        // The old fund's side carries both rows of the conversion.
        if (entry.row.type === "SWITCH_IN_MERGER") continue;
        const into = entry.partner;
        const [leaving, arriving] = [entry.rows, into.rows!];
        const transaction: MappedTransaction = {
          ...where,
          rows,
          activity: number(leaving.activity),
          arriving: { scheme: into.scheme.scheme.scheme, rows: [into.row, ...into.charges], activity: number(arriving.activity) },
          earlier: leaving.earlier && arriving.earlier && [...leaving.earlier, ...arriving.earlier],
          ...heldBy(entry, into),
        };
        mapping.transactions.push(transaction);
        made.set(entry, transaction).set(into, transaction);
      } else if (entry.rows && entry.counterpart) {
        counted.push({ entry });
        // The giving folio's side carries both rows of the transfer.
        if (entry.row.type === "GIFT_IN") continue;
        const into = entry.counterpart;
        const transaction: MappedTransaction = {
          ...where,
          rows,
          activity: number(entry.rows.activity),
          receiving: {
            folio: into.scheme.folio.folio,
            scheme: into.scheme.scheme.scheme,
            rows: [into.row, ...into.charges],
            activity: number(into.rows!.activity),
          },
          ...heldBy(entry, into),
        };
        mapping.transactions.push(transaction);
        made.set(entry, transaction).set(into, transaction);
        if (entry.rows.note) warn(rows, entry.rows.note, false);
      } else if (entry.rows) {
        const { activity, cash, bank, note, standIns } = entry.rows;
        const transaction: MappedTransaction = {
          ...where,
          rows,
          activity: number(activity),
          cash: cash && number(cash),
          bank: bank && number(bank),
          ...(standIns && { standIns }),
          ...heldBy(entry),
        };
        mapping.transactions.push(transaction);
        made.set(entry, transaction);
        counted.push({ entry });
        if (note) warn(rows, note, false);
      } else {
        // Not expected: every other row has a problem or rows.
        counted.push({ entry, leftOut: { kind: "row", reason: "This row isn't imported." } });
      }
    }
  }
  mapping.outcomes = counted.map(({ entry, leftOut }) => {
    const { folio, scheme } = entry.scheme;
    const transaction = leftOut ? undefined : made.get(entry);
    return {
      folio,
      scheme,
      row: entry.row,
      ...(transaction ? { transaction } : { leftOut: leftOut ?? { kind: "row" as const, reason: "This row isn't imported." } }),
    };
  });
  return mapping;
}

/** The scheme's rows don't add up to its closing balance, and the user didn't choose to import them anyway. */
const heldBack = (scheme: Scheme) => !!scheme.unbalanced && !scheme.target?.importUnbalanced;

/** `MappedTransaction.held` for a transaction of these entries, a merger's or gift's two sides, when any is held back. */
function heldBy(...entries: Entry[]): Pick<MappedTransaction, "held"> {
  const held = entries.filter((entry) => heldBack(entry.scheme)).map(({ scheme: { folio, scheme } }) => ({ folio, scheme }));
  return held.length ? { held } : {};
}

/** Event-only rows, such as a nominee registration, and payments that failed. */
function recordsNothing(row: CasTransaction) {
  if (row.type === "MISC" && (row.amount === null || isZero(dec(row.amount)))) return true;
  return (
    (row.type === "UNKNOWN" || row.type === "MISC") &&
    (row.units === null || isZero(dec(row.units))) &&
    /\breject(?:ed|ion)\b|dishonoured|insufficient\s+(?:balance|funds)|payment\s+not\s+received/i.test(row.description)
  );
}

/** A row whose printed unit balance differs from the units held before it. */
function changesBalance(scheme: CasScheme, index: number) {
  const { balance } = scheme.transactions[index];
  return balance !== null && cmp(dec(balance), unitsHeldBefore(scheme, index)) !== 0;
}

/** Rows that record nothing and leave the unit balance as it was. */
const skipped = (scheme: CasScheme, index: number) =>
  recordsNothing(scheme.transactions[index]) && !changesBalance(scheme, index);

/**
 * Whether a scheme's rows don't add up to its closing balance: casparser's close_calculated, the
 * opening units plus every row's units, differs from the closing units by more than casparser's
 * tolerance. Such a fund is asked about on a detailed Review screen once its rows would be imported,
 * unless Wealthfolio has every transaction of it already.
 */
export const rowsMissClosing = (scheme: CasScheme) =>
  cmp(abs(sub(dec(scheme.close), dec(scheme.close_calculated))), UNIT_TOLERANCE) > 0;

/** A scheme with no units at either end and nothing to import, such as one sold before the statement. */
export const closedScheme = (scheme: CasScheme) =>
  isZero(dec(scheme.open)) && isZero(dec(scheme.close)) && scheme.transactions.every((_, index) => skipped(scheme, index));

/** The statement without closed schemes, which need no account or fund, or the folios they leave empty. */
export function withoutClosed(data: CasData): CasData {
  const folios = data.folios.map((folio) => ({ ...folio, schemes: folio.schemes.filter((s) => !closedScheme(s)) }));
  return { ...data, folios: folios.filter((folio) => folio.schemes.length > 0) };
}

/**
 * The statement with each scheme's name as `readableName` gives it, which detailed imports show,
 * search and save, since they keep no printed details. A name with nothing readable reads as the
 * scheme's ISIN, or else its registrar's scheme code.
 */
export function withReadableNames(data: CasData): CasData {
  const folios = data.folios.map((folio) => ({
    ...folio,
    schemes: folio.schemes.map((s) => ({ ...s, scheme: readableName(s.scheme) || s.isin || s.rta_code || "" })),
  }));
  return { ...data, folios };
}

function readScheme(folio: CasFolio, scheme: CasScheme, from: string, input: MappingInput): Scheme {
  const target = input.target(folio, scheme);
  const state: Scheme = { folio, scheme, target, entries: [] };
  if (!target) {
    state.problem = "No Wealthfolio account or fund is chosen for this scheme, so its transactions are left out.";
    state.problemKind = "unchosen";
  } else if (!isZero(dec(scheme.open)) && !target.openingCovered) {
    state.problem = `The statement starts with ${scheme.open} units bought before ${from}. Import that earlier history, or add the units with their original costs and dates, before this scheme's transactions.`;
    state.problemKind = "opening";
  }
  if (rowsMissClosing(scheme)) {
    const calculated = dec(scheme.close_calculated);
    const gap = abs(sub(dec(scheme.close), calculated));
    state.unbalanced = `The rows take the unit balance from ${format(dec(scheme.open))} to ${format(calculated)}, but the statement's closing balance is ${format(dec(scheme.close))}, ${format(gap)} units apart: a row was probably dropped or misread.`;
    state.units = { added: format(calculated), closing: format(dec(scheme.close)) };
  }

  scheme.transactions.forEach((row, index) => {
    if (skipped(scheme, index)) return;
    const entry: Entry = { scheme: state, index, row, kind: kindOf(row.type), charges: [] };
    if (recordsNothing(row)) {
      // casparser returns transmission and transformation restatements with only a balance.
      entry.problem = `This row changes the unit balance from ${format(unitsHeldBefore(scheme, index))} to ${format(dec(row.balance!))} without listing any units, so it isn't imported.`;
    } else if (isBouncedPurchase(row)) {
      entry.kind = undefined;
      entry.bounce = true;
      entry.problem = "This row may record a failed purchase. Check it and the purchase against the PDF before reconciling any trades and cash in Wealthfolio.";
    } else if (!entry.kind && !CHARGES[row.type] && row.type !== "REVERSAL") {
      entry.problem = UNSUPPORTED[row.type] ?? UNSUPPORTED.UNKNOWN;
    }
    state.entries.push(entry);
  });

  for (const charge of state.entries) {
    const rule = CHARGES[charge.row.type];
    if (!rule) continue;
    // casparser prints a charge after its transaction, on the same day, but doesn't link them.
    const candidates = state.entries.filter((entry) => {
      if (entry.row.date !== charge.row.date || CHARGES[entry.row.type] || recordsNothing(entry.row)) return false;
      // A row retyped in 1.5.0 can still own the same charges.
      const kind = kindOf(earlierType(entry.row));
      return !kind || rule.kinds.includes(kind);
    });
    if (candidates.length === 0) {
      charge.problem = `There's no transaction on this day to add this ${rule.name} to.`;
      continue;
    }
    charge.attached = true;
    const owner = equalOwner(state.entries, charge, candidates);
    if (owner) {
      owner.charges.push(charge.row);
      continue;
    }
    for (const entry of candidates) {
      if (candidates.length > 1) {
        entry.problem ??= `Can't tell which of the ${candidates.length} transactions on this day the ${charge.row.amount === null ? "" : `${rupees(charge.row.amount)} `}${rule.name} belongs to.`;
      } else if (entry.charges.some((other) => other.type === charge.row.type)) {
        entry.problem ??= `More than one ${rule.name} row follows this transaction.`;
      }
      entry.charges.push(charge.row);
    }
  }

  for (const reversal of state.entries) {
    if (reversal.row.type !== "REVERSAL") continue;
    const { units, amount, description } = reversal.row;
    // Use the description when it names the trade. A switch and a bank trade can have the same
    // units and amount, including when the real original is on an earlier statement.
    const restores = units !== null && dec(units).n > 0n;
    const namesSwitch = SWITCH_WORDS.test(description);
    const namesSale = /redemption|units extinguished|systematic\s+withdrawal|\bswp\b/i.test(description);
    // Either way, a payment that failed undoes a purchase.
    const bounced = /dishonoured|payment\s+not\s+received|insufficient\s+balance/i.test(description);
    const namesPurchase = !namesSale && (bounced || /purchase|\bsip\b|\bsys(?:tematic|\.)?\s+invest|\binstal+ment\b|from your bank/i.test(description));
    const namesTrade = namesSale || namesPurchase;
    const merger = namesSwitch ? /merger/i.test(description) : !namesTrade && /\bmerger\b/i.test(description);
    const switched = namesSwitch || merger;
    if (!switched && !namesTrade && /reinvest/i.test(description) && /\b(?:idcw|dividend)\b|\bdiv\./i.test(description)) {
      reversal.problem = "This reversal of a reinvested dividend isn't imported. Check the dividend and its reversal against the PDF.";
      continue;
    }
    const directionWords = namesSwitch
      ? /\b(?:switch|s\s*t\s*p|systematic\s+transfer(?:\s+plan)?)(?:\s*\([^)]*\))?\)?[\s-]+(in|out)\b/i
      : /\bmerger[\s-]+(in|out)\b/i;
    const switchDirection = directionWords.exec(description)?.[1].toLowerCase();
    reversal.mergerReversal = merger;
    // #426: a reversal with fewer units that names bonus units, and not a sale, undoes a bonus
    // allotment, never a paid trade.
    if (!switched && !namesSale && units !== null && dec(units).n < 0n && /bonus/i.test(description) && !/transmission|segregat/i.test(description)) {
      matchBonusReversal(state, reversal);
      continue;
    }
    // Bonus and segregation can appear in the description of a sale or switch.
    if (/transmission/i.test(description) || (!switched && (!restores || !namesSale) && /bonus|segregat/i.test(description))) {
      reversal.problem = "This reversal of a unit movement isn't imported. Check both rows against the PDF.";
      continue;
    }
    const sameDirection = switched ? switchDirection === (restores ? "in" : "out") : (restores ? namesPurchase : namesSale);
    if (sameDirection) {
      const cleanup = merger ? MERGER_REVERSAL_NOTE : "Reconcile the affected trades and cash in Wealthfolio using the PDF.";
      reversal.problem = `The units on this row move in the same direction as the named trade, so the reversal isn't imported. Check whether it undoes an earlier reversal. ${cleanup}`;
      continue;
    }
    const trade: TransactionType[] = restores ? ["REDEMPTION"] : ["PURCHASE", "PURCHASE_SIP"];
    if (merger) reversal.undoesMerger = restores ? "SWITCH_OUT_MERGER" : "SWITCH_IN_MERGER";
    const direction = reversal.undoesMerger ?? (restores ? "SWITCH_OUT" : "SWITCH_IN");
    const undoes = switched ? [direction] : trade;
    const what = switched ? REVERSED_WORDS[direction]! : !namesTrade ? "trade" : restores ? "redemption" : "purchase";
    const oppositeUnits = units === null ? null : format(neg(dec(units)));
    const oppositeAmount = amount === null ? null : format(neg(dec(amount)));
    const unnamed = !switched && !namesTrade;
    const matches = (entry: Entry) => entry.index < reversal.index && oppositeUnits !== null &&
      sameNumber(entry.row.units, oppositeUnits) &&
      (merger ? sameNumber(entry.row.amount ?? "0", oppositeAmount ?? "0") : oppositeAmount !== null && sameNumber(entry.row.amount, oppositeAmount));
    const candidates = state.entries.filter((entry) =>
      (entry.row.type === "REVERSAL" || (entry.kind && undoes.includes(entry.row.type) && !entry.reversedBy)) && matches(entry));
    const earlierReversal = candidates.find((entry) => entry.row.type === "REVERSAL");
    if (earlierReversal) {
      reversal.problem = `An earlier reversal, ${reversalLabel(earlierReversal.row)}, has opposite units and amount, so this row isn't imported. Check both reversals against the PDF before reconciling the affected trades and cash in Wealthfolio.`;
      continue;
    }
    // A bounced payment casparser types as a redemption has no kind, but a credit can undo it too.
    const bounce = restores && !switched && state.entries.find((entry) => entry.bounce && matches(entry));
    if (bounce) {
      reversal.problem = `An earlier bounced payment ${reversalLabel(bounce.row)} has opposite units and amount, so this row isn't imported. Check it, the bounced purchase and any redemption it may undo against the PDF before reconciling the affected trades and cash in Wealthfolio.`;
      for (const sale of candidates) {
        sale.problem ??= `The reversal ${reversalLabel(reversal.row)} may undo this redemption or the bounced payment ${reversalLabel(bounce.row)}, so this redemption isn't imported. Check them against the PDF.`;
      }
      continue;
    }
    const possibleSwitch = unnamed && !candidates.length && state.entries.find((entry) => entry.row.type === direction && !entry.reversedBy && matches(entry));
    if (possibleSwitch) {
      reversal.problem = `An earlier switch ${reversalLabel(possibleSwitch.row)} has opposite units and amount. This reversal isn't imported. Check both rows and any other possible matches against the PDF before reconciling the affected trades and cash in Wealthfolio.`;
      continue;
    }
    if (candidates.length === 1) {
      reversal.reverses = candidates[0];
      candidates[0].reversedBy = reversal;
    } else {
      const unmatched = candidates.length === 0;
      // Trades an earlier reversal is already matched with.
      const claimed = state.entries.filter((entry) => entry.kind && undoes.includes(entry.row.type) && entry.reversedBy && matches(entry));
      for (const trade of claimed) (trade.alsoMatchedBy ??= []).push(reversal);
      const earlierPairs = claimed.map((trade) =>
        `The ${REVERSED_WORDS[trade.row.type] ?? "purchase"} ${reversalLabel(trade.row)} has opposite units and amount, but the earlier reversal ${reversalLabel(trade.reversedBy!.row)} is matched with it`,
      );
      const ambiguity = `${plural(candidates.length, what, movements(what))} in the statement could be the one this reverses`;
      let reason: string;
      if (earlierPairs.length) {
        reason = `${[...(unmatched ? [] : [ambiguity]), ...earlierPairs].join(". ")}, so this reversal isn't imported`;
      } else if (unmatched) {
        reason = `No matching ${what} was found in the statement, so the reversal isn't imported`;
      } else {
        reason = `${ambiguity}, so the reversal isn't imported`;
      }
      const cleanup = `Find in the PDF which ${what} it reverses. ${unmatched ? "Delete" : "After importing, delete"} saved trade and cash rows only after checking that they belong to that trade and fund.`;
      reversal.problem = `${reason}. ${merger ? MERGER_REVERSAL_NOTE : `${cleanup} ${REVERSAL_CASH_NOTE}`}`;
    }
  }

  // casparser 1.5.0 types a row that puts redeemed units back as a reversal when its description
  // says so; with other words, it returns a purchase.
  // shortcut: equal units and amounts can also be a new purchase, but such a row has no other signal.
  const purchases = state.entries.filter((entry) => entry.row.type === "PURCHASE" || entry.row.type === "PURCHASE_SIP");
  // Earlier unpaired redemptions with a purchase's opposite units and amount.
  const putBack = (purchase: Entry) => {
    const { units, amount } = purchase.row;
    if (units === null || amount === null || dec(units).n <= 0n || dec(amount).n <= 0n) return [];
    return state.entries.filter(
      (entry) =>
        entry.index < purchase.index &&
        entry.kind &&
        entry.row.type === "REDEMPTION" &&
        !entry.reversedBy &&
        entry.row.units !== null &&
        cmp(dec(entry.row.units), neg(dec(units))) === 0 &&
        entry.row.amount !== null &&
        cmp(dec(entry.row.amount), neg(dec(amount))) === 0,
    );
  };
  for (const restore of purchases) {
    if (restore.reversedBy) continue;
    const candidates = putBack(restore);
    if (candidates.length === 1) {
      restore.reverses = candidates[0];
      candidates[0].reversedBy = restore;
    }
  }
  // An explicit reversal may undo a purchase on an earlier statement, leaving the purchase it claimed
  // to put back a redemption that nothing else pairs. Only explicit reversals have claimed purchases by now.
  for (const purchase of purchases) {
    const reversal = purchase.reversedBy;
    if (!reversal) continue;
    for (const sale of putBack(purchase)) {
      const note = `The purchase ${reversalLabel(purchase.row)} has opposite units and amount and may put this redemption's units back, and the reversal ${reversalLabel(reversal.row)} may undo that purchase, so this redemption isn't imported. Check all three rows against the PDF.`;
      sale.problem = sale.problem ? `${sale.problem} ${note}` : note;
      (sale.putBackNotes ??= []).push(note);
    }
  }

  // Keep an equal row that may have restored a redemption in its existing pair for manual review.
  for (const bounce of state.entries) {
    if (!bounce.bounce) continue;
    const opposite = (figure: string | null) => (figure === null ? null : format(neg(dec(figure))));
    const [units, amount] = [opposite(bounce.row.units), opposite(bounce.row.amount)];
    if (units === null || amount === null) continue;
    const candidates = state.entries.filter(
      (entry) =>
        entry.index < bounce.index &&
        (entry.row.type === "PURCHASE" || entry.row.type === "PURCHASE_SIP") &&
        !entry.reversedBy &&
        sameNumber(entry.row.units, units) &&
        sameNumber(entry.row.amount, amount),
    );
    const [purchase] = candidates;
    if (candidates.length === 1 && !purchase.reverses) {
      bounce.reverses = purchase;
      purchase.reversedBy = bounce;
    } else {
      const restoration = candidates.find((entry) => entry.reverses);
      if (restoration?.reverses) {
        bounce.problem = `The earlier row ${reversalLabel(restoration.row)} has opposite units and amount, but it may undo the redemption ${reversalLabel(restoration.reverses.row)}. Check all three rows against the PDF before reconciling any trades and cash in Wealthfolio.`;
      }
      for (const candidate of candidates) {
        if (candidate.reverses) continue;
        candidate.problem ??= `The row ${reversalLabel(bounce.row)} may record this purchase failing, so it isn't imported. Check both rows against the PDF.`;
      }
    }
  }
  return state;
}

/** A blank amount or ₹0: a bonus allotment's, or its reversal's, which no payment goes with. */
const noPayment = (amount: string | null) => amount === null || isZero(dec(amount));

/** A printed amount with its sign and every decimal, so a nonzero one never reads as ₹0: "₹50", "-₹0.004". */
const printed = (amount: string) => `${dec(amount).n < 0n ? "-" : ""}₹${grouped(format(abs(dec(amount))))}`;

/** The charges on a row's day that went with it: "stamp duty", "STT and TDS". */
const chargeNames = (charges: CasTransaction[]) => [...new Set(charges.map((charge) => CHARGES[charge.type]!.name))].join(" and ");

/**
 * #426: a bonus reversal, with fewer units, is matched with the one earlier bonus allotment of its
 * fund with the opposite units, and both are left out. Neither may have a payment, a blank amount and
 * ₹0 being the same, as casparser's gains report reads them, nor a charge. A partial reversal, one of
 * several allotments together, or one of an allotment on an earlier statement isn't matched: the
 * allotments are imported and the reversal is left out, saying which allotments it may undo.
 */
function matchBonusReversal(state: Scheme, reversal: Entry) {
  const { units, amount } = reversal.row;
  if (!noPayment(amount)) {
    reversal.problem = `This bonus reversal lists ${printed(amount!)}, which reversing bonus units allotted without a payment doesn't have, so it isn't imported. Check it and the allotment it undoes against the PDF.`;
    return;
  }
  if (reversal.charges.length) {
    reversal.problem = `This bonus reversal has ${chargeNames(reversal.charges)} on its day, which reversing bonus units allotted without a payment doesn't have, so it isn't imported. Check it and the allotment it undoes against the PDF.`;
    return;
  }
  const opposite = format(neg(dec(units!)));
  const matches = (entry: Entry) => entry.index < reversal.index && sameNumber(entry.row.units, opposite);
  const earlierReversal = state.entries.find((entry) => entry.row.type === "REVERSAL" && matches(entry) && noPayment(entry.row.amount));
  if (earlierReversal) {
    reversal.problem = `An earlier reversal, ${reversalLabel(earlierReversal.row)}, has opposite units and no amount either, so this row isn't imported. Check both reversals against the PDF before correcting the fund's bonus units in Wealthfolio.`;
    return;
  }
  const allotments = state.entries.filter((entry) => entry.row.type === "BONUS" && entry.index < reversal.index);
  // What `bonusRows` imports: an allotment with an amount, a charge or another problem is left out.
  const imported = (entry: Entry) => !entry.problem && !entry.charges.length && noPayment(entry.row.amount) &&
    entry.row.units !== null && dec(entry.row.units).n > 0n;
  const candidates = allotments.filter((entry) => !entry.reversedBy && matches(entry));
  // One left out can't be told from the one it undoes.
  const unsafe = candidates.find((entry) => !imported(entry));
  if (unsafe) {
    reversal.problem = `The bonus allotment ${reversalLabel(unsafe.row)} has opposite units but isn't imported, so this reversal isn't either. Check both rows against the PDF.`;
    return;
  }
  if (candidates.length === 1) {
    reversal.reverses = candidates[0];
    candidates[0].reversedBy = reversal;
    return;
  }
  // Allotments an earlier reversal is already matched with.
  const claimed = allotments.filter((entry) => entry.reversedBy && matches(entry));
  for (const allotment of claimed) (allotment.alsoMatchedBy ??= []).push(reversal);
  const reasons = [
    ...(candidates.length ? [`${candidates.length} bonus allotments in the statement could be the one this reverses`] : []),
    ...claimed.map((allotment) => `The bonus allotment ${reversalLabel(allotment.row)} has opposite units, but the earlier reversal ${reversalLabel(allotment.reversedBy!.row)} is matched with it`),
  ];
  // The allotments it may undo in part, or together, are imported unless a reversal is matched with them.
  const others = allotments.filter((entry) => !entry.reversedBy && imported(entry));
  const named = (entries: Entry[]) => listed(entries.map((entry) => `${reversalLabel(entry.row)} of ${shownUnits(entry.row.units!)}`));
  const may = candidates.length
    ? ""
    : others.length === 1
      ? ` It may undo part of the bonus allotment ${named(others)}, or an allotment on an earlier statement.`
      : others.length
        ? ` It may undo part of one of the bonus allotments ${named(others)}, several of them together, or an allotment on an earlier statement.`
        : " It may undo an allotment on an earlier statement.";
  const reason = reasons.length ? reasons.join(". ") : "No bonus allotment in the statement has the opposite units";
  const after = candidates.length || others.length ? "After importing, in" : "In";
  reversal.problem = `${reason}, so this reversal isn't imported.${may} Find in the PDF which bonus units it reverses. ${after} Wealthfolio's activities, lower the units of the bonus purchases at ₹0 it undoes, keeping their dates and ₹0 amounts, or delete one it undoes in full, only after checking that it belongs to this fund. A deleted allotment comes back if you import a statement that lists it again.`;
}

/** Two printed numbers that are equal, or both missing. */
const sameNumber = (a: string | null, b: string | null) => (a === null || b === null ? a === b : cmp(dec(a), dec(b)) === 0);

/**
 * #262: the transaction a charge goes with when its day has more than one it can belong to, all
 * equal (type, units and amount), and its kind has one equal positive charge row on that day for
 * each. The charges then go one to each, in the statement's order; any pairing imports the same
 * activities. Otherwise there's none, and the caller leaves the candidates out.
 */
function equalOwner(entries: Entry[], charge: Entry, candidates: Entry[]): Entry | undefined {
  const [first] = candidates;
  if (candidates.length < 2) return undefined;
  const type = earlierType(first.row);
  const equal = candidates.every(
    ({ row }) => earlierType(row) === type && sameNumber(row.units, first.row.units) && sameNumber(row.amount, first.row.amount),
  );
  if (!kindOf(type) || !equal) return undefined;
  const charges = entries.filter(({ row }) => row.type === charge.row.type && row.date === charge.row.date);
  const amount = charge.row.amount;
  if (charges.length !== candidates.length || amount === null || dec(amount).n <= 0n) return undefined;
  return charges.every(({ row }) => sameNumber(row.amount, amount)) ? candidates[charges.indexOf(charge)] : undefined;
}

/** #1: a merger is imported as a fund conversion only when both legs can be matched. */
function matchMergers(schemes: Scheme[]) {
  const entries = schemes.flatMap((s) => s.entries);
  const isLeg = (type: TransactionType) => type === "SWITCH_OUT_MERGER" || type === "SWITCH_IN_MERGER";
  const legs = entries.filter((e) => isLeg(e.row.type));
  const reversals = entries.filter((e) => e.row.type === "REVERSAL" && !e.reverses && (
    isLeg(earlierType(e.row)) || (e.undoesMerger && legs.some((leg) =>
      leg.scheme === e.scheme && leg.row.date === e.row.date && leg.row.type === e.undoesMerger))
  ));
  for (const leg of legs) {
    const reversal = reversals.find((entry) => entry.row.date === leg.row.date);
    if (reversal) {
      leg.problem ??= `The reversal ${reversalLabel(reversal.row)} could affect this conversion. Neither half is imported. ${MERGER_REVERSAL_NOTE}`;
      continue;
    }
    const sameDay = legs.filter((other) => other.row.date === leg.row.date);
    const outs = sameDay.filter((e) => e.row.type === "SWITCH_OUT_MERGER");
    const ins = sameDay.filter((e) => e.row.type === "SWITCH_IN_MERGER");
    if (outs.length === 1 && ins.length === 1) {
      leg.partner = leg === outs[0] ? ins[0] : outs[0];
    } else {
      leg.problem ??= `Can't match this merger with its other half: the folio has ${plural(outs.length, "merger sale")} and ${plural(ins.length, "merger purchase")} on this day.`;
    }
  }
}

const reversalLabel = (row: CasTransaction) => `on ${longDate(row.date)} (“${readableName(row.description)}”)`;

/** "A", "A and B", "A, B and C". */
const listed = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** The fund as the statement names it, by ISIN or else by registrar code. */
const statementFund = ({ scheme }: Scheme) => scheme.isin ?? `${scheme.rta}|${scheme.rta_code}`;
const confirmedFund = ({ target }: Scheme) => target && fundRef(target.asset.symbol, target.asset.exchangeMic);
/** The units × NAV Wealthfolio's import compares when it links a transfer in with a transfer out. */
const giftValue = ({ row }: Entry) => (row.units !== null && row.nav !== null ? mul(abs(dec(row.units)), dec(row.nav)) : undefined);
/** The folio number casparser reads from a gift's description: the folio's first run of digits. */
const folioNumber = (folio: string) => folio.match(/\d+/)?.[0];

/**
 * #1: a gift whose other side is in this statement too. Wealthfolio's import links a transfer out
 * and a transfer in of one day, symbol and value in two accounts, whatever else they say, so a gift
 * that another gift the other way could be taken for is left out.
 */
function matchGifts(schemes: Scheme[]) {
  const gifts = schemes.filter((s) => s.target).flatMap((s) => s.entries.filter((e) => e.kind === "gift"));
  const opposite = (a: Entry, b: Entry) => a.row.type !== b.row.type && a.row.date === b.row.date;
  // The import compares symbols without exchanges: two accounts, one day, symbol and value.
  const linkable = (a: Entry, b: Entry) => {
    const [x, y] = [giftValue(a), giftValue(b)];
    const symbol = a.scheme.target?.asset.symbol.trim().toUpperCase();
    return opposite(a, b) && !!symbol && symbol === b.scheme.target?.asset.symbol.trim().toUpperCase() &&
      a.scheme.target!.accountId !== b.scheme.target!.accountId && !!x && !!y && cmp(x, y) === 0;
  };
  // At least one side names the other's folio, and neither names another.
  const names = (a: Entry, b: Entry) => {
    const [x, y] = [folioNumber(a.scheme.folio.folio), folioNumber(b.scheme.folio.folio)];
    const { gift_folio: toB } = a.row;
    const { gift_folio: toA } = b.row;
    return (toB === y || toA === x) && (!toB || toB === y) && (!toA || toA === x);
  };
  const named = (a: Entry, b: Entry) =>
    a.scheme.folio !== b.scheme.folio && opposite(a, b) && statementFund(a.scheme) === statementFund(b.scheme) && names(a, b);
  const sides = (a: Entry, b: Entry) =>
    named(a, b) &&
    a.row.units !== null && b.row.units !== null && cmp(dec(a.row.units), neg(dec(b.row.units))) === 0 &&
    a.row.nav !== null && b.row.nav !== null && cmp(dec(a.row.nav), dec(b.row.nav)) === 0;
  for (const gift of gifts) {
    const candidates = gifts.filter((other) => sides(gift, other));
    const [other] = candidates;
    if (candidates.length === 1 && gifts.filter((g) => sides(other, g)).length === 1) gift.counterpart = other;
  }
  for (const gift of gifts) {
    // An unpaired other side, named but with other units or NAV, or none: one of the two rows is
    // misread. Two gifts between the same folios on one day pair by their own units first.
    const misread = gifts.filter((g) =>
      !gift.counterpart && !g.counterpart && named(gift, g) && !sides(gift, g));
    if (misread.length) {
      gift.problem ??= `This gift and its other side, in folio ${misread[0].scheme.folio.folio}, don't have opposite units and the same NAV, so neither side is imported. Check both rows against the PDF.`;
    }
    // A gift left out here takes its other side with it, in `pairGifts`.
    const rivals = gifts.filter((g) => g !== gift.counterpart && linkable(gift, g));
    if (rivals.length) {
      gift.problem ??=
        "Wealthfolio's import could link this gift with another gift the other way on this day, with the same symbol and value, that may not be its other side, so it isn't imported. Enter these gifts in Wealthfolio by hand.";
    }
  }
}

/**
 * A gift as a transfer of its units at the day's NAV, with no cash. On its own it's external: units
 * received cost their value that day, and units given leave at their cost in Wealthfolio.
 */
function giftRows(entry: Entry, target: SchemeTarget): NonNullable<Entry["rows"]> | string {
  const { row } = entry;
  const into = row.type === "GIFT_IN";
  if (entry.charges.length) {
    const names = [...new Set(entry.charges.map((charge) => CHARGES[charge.type]!.name))].join(" and ");
    return `This gift has ${names} on its day, which a transfer can't carry without a cash movement the statement doesn't show, so it isn't imported.`;
  }
  if (row.units === null || dec(row.units).n * (into ? 1n : -1n) <= 0n) return "This row has no units, or units with the wrong sign.";
  if (row.nav === null || dec(row.nav).n <= 0n) return "This gift has no NAV, so its value on the day isn't known and it isn't imported.";
  const quantity = row.units.replace(/^-/, "");
  const units = dec(quantity);
  const nav = dec(row.nav);
  const tolerance = add(mul(mul(nav, HALF), step(units.scale)), PAISA);
  const printed = row.amount === null ? undefined : abs(dec(row.amount));
  const differs = printed && cmp(abs(sub(printed, mul(units, nav))), tolerance) > 0;
  return {
    activity: {
      ...baseRow(entry, target),
      ...assetOf(entry, target),
      activityType: into ? "TRANSFER_IN" : "TRANSFER_OUT",
      quantity,
      unitPrice: row.nav,
      isExternal: true,
    },
    note: differs
      ? `The statement's ${shown(printed)} differs from ${shownUnits(quantity)} × NAV ${row.nav} by more than the units' rounding. It's imported at NAV ${row.nav}.`
      : undefined,
  };
}

/**
 * Both sides of a gift go together, in two accounts, as a transfer Wealthfolio links: the
 * receiving account keeps the giving account's costs and purchase dates. When the user leaves one
 * side's folio or fund out, the other is a gift on its own.
 */
function pairGifts(schemes: Scheme[], fails: (entry: Entry) => boolean, input: MappingInput) {
  const gifts = schemes.flatMap((s) => s.entries.filter((e) => e.kind === "gift"));
  for (const out of gifts.filter((g) => g.counterpart && g.row.type === "GIFT_OUT")) {
    const into = out.counterpart!;
    const failed = [out, into].filter(fails);
    const problem = failed.length
      ? "The other side of this gift can't be imported, so neither side is."
      : confirmedFund(out.scheme) !== confirmedFund(into.scheme)
        ? "The two sides of this gift are confirmed as different Wealthfolio assets, so neither side is imported. Choose Change beside each and confirm the same fund for both."
        : out.scheme.target!.accountId === into.scheme.target!.accountId
          ? [out, into].some((side) => side.rows && input.entered?.(side.rows.activity))
            ? "Both sides of this gift go to the same Wealthfolio account, so its units stay there and neither side is imported. Wealthfolio has a transfer or trade of these units on this day, which changes their cost and purchase dates: delete it, with its other side or cash."
            : "Both sides of this gift go to the same Wealthfolio account, so its units stay there and neither side is imported."
          : undefined;
    for (const side of [out, into]) if (problem && !failed.includes(side)) side.problem = problem;
  }
  for (const gift of gifts) {
    const { rows } = gift;
    if (!rows || gift.problem) continue;
    const notes = [rows.note];
    if (gift.counterpart) {
      delete rows.activity.isExternal;
      if (gift.row.type === "GIFT_OUT") {
        notes.unshift(`A gift to folio ${gift.counterpart.scheme.folio.folio}: Wealthfolio links this transfer out with that folio's transfer in, so the units keep the costs and purchase dates Wealthfolio has for them here.`);
        notes.push(gift.counterpart.rows?.note);
      }
    } else if (gift.row.type === "GIFT_IN") {
      notes.unshift(`Imported at NAV ${gift.row.nav}, the units' value on the day of the gift: Wealthfolio counts their cost and holding period from that day. For tax, a gift keeps the giver's cost and purchase dates, which the statement doesn't show.`);
    }
    rows.note = notes.filter(Boolean).join(" ") || undefined;
  }
}

/**
 * A segregated portfolio: either parser version labels a row `SEGREGATION`, or the fund has its own
 * marker, "Segregated Portfolio" or a dated note such as AMFI's "(Segregated - 06032020)". A main
 * fund's note counting its segregated portfolios, such as AMFI's "(no. of segregated portfolio-1)",
 * doesn't make it one.
 */
const segregated = ({ scheme }: Scheme) =>
  scheme.transactions.some((row) => earlierType(row) === "SEGREGATION") || hasSegregatedMarker(scheme.scheme);

/**
 * #1: a segregated portfolio confirmed as the same Wealthfolio asset as a fund that isn't one, such as
 * its main fund found by name, would add its units to that fund and sell them at its own NAV.
 * Its reversals would also be checked against the other fund's activities.
 */
function checkSegregated(schemes: Scheme[]) {
  const wrongAsset = new Set<Scheme>();
  for (const state of schemes.filter((s) => s.target && segregated(s))) {
    const other = schemes.find((s) => s.target && !segregated(s) && confirmedFund(s) === confirmedFund(state));
    if (other) {
      wrongAsset.add(state);
      if (state.problem) continue;
      state.problem = `This segregated portfolio is confirmed as the same Wealthfolio asset as ${other.scheme.scheme}, so its transactions are left out. Choose Change on its fund and confirm the segregated portfolio's own fund: search its ISIN or AMFI scheme code.`;
      state.problemKind = "scheme";
    }
  }
  return wrongAsset;
}

const SEGREGATION_NOTE =
  "Units credited in a segregated portfolio, imported at a stand-in cost of ₹0 with no cash. For tax, they cost the main portfolio units' cost × the segregated assets' NAV ÷ the whole portfolio's NAV just before segregation, and the main portfolio units' cost goes down by as much, but the statement doesn't give these NAVs. Wealthfolio can't move part of a holding's cost to another fund, so the main fund keeps its whole cost there: unless that share is zero, each fund's cost and later gains in Wealthfolio differ from those for tax. Wealthfolio also counts these units' holding period from this day; for tax, they're held from when the main portfolio's units were bought.";

/** On a later statement too, where the credit is in Wealthfolio already. */
const SEGREGATED_PAYOUT =
  "A payout from a segregated portfolio: Wealthfolio counts its gain against the cost it has for these units, a stand-in ₹0 if the add-on imported them. For tax, they cost a share of the main portfolio units' cost and are held from when those were bought.";

/**
 * #1: units a segregated portfolio credits, as a purchase with a zero total: no cash moves, and
 * the units cost ₹0 until the user corrects it. No unit price, which Wealthfolio would save as the
 * day's NAV of a fund priced by hand.
 */
function segregationRows(entry: Entry, target: SchemeTarget): NonNullable<Entry["rows"]> | string {
  const { row } = entry;
  if (entry.charges.length) {
    const names = [...new Set(entry.charges.map((charge) => CHARGES[charge.type]!.name))].join(" and ");
    return `This segregated portfolio credit has ${names} on its day, which a purchase at ₹0 can't carry without a cash movement the statement doesn't show, so it isn't imported.`;
  }
  if (row.units === null || dec(row.units).n <= 0n) return "This row has no units, or units with the wrong sign.";
  if (row.amount !== null && !isZero(dec(row.amount))) {
    return `This segregated portfolio row lists ${shown(abs(dec(row.amount)))}, which units credited without a payment don't have, so it isn't imported. Check it against the PDF.`;
  }
  return {
    activity: { ...baseRow(entry, target), ...assetOf(entry, target), activityType: "BUY", quantity: row.units, amount: "0" },
    note: SEGREGATION_NOTE,
    standIns: ["amount"],
  };
}

const BONUS_NOTE =
  "A bonus allotment, imported at ₹0 with no cash: for tax, bonus units cost nothing and are held from their allotment.";

/**
 * #426: bonus units, allotted without a payment, as a purchase with a zero total: a lot of their own,
 * dated on the allotment, at their cost for tax, so the ₹0 is no stand-in. No cash moves, and there's
 * no unit price, which Wealthfolio would save as the day's NAV of a fund priced by hand. An amount or
 * a charge can mean the row is a purchase, so such a row is left out.
 */
function bonusRows(entry: Entry, target: SchemeTarget): NonNullable<Entry["rows"]> | string {
  const { row } = entry;
  if (entry.charges.length) {
    return `This bonus row has ${chargeNames(entry.charges)} on its day, which bonus units allotted without a payment don't have, so it isn't imported. Check it against the PDF.`;
  }
  if (row.units === null || dec(row.units).n <= 0n) return "This row has no units, or units with the wrong sign.";
  if (!noPayment(row.amount)) {
    return `This bonus row lists ${printed(row.amount!)}, which bonus units allotted without a payment don't have, so it isn't imported. Check it against the PDF. Unless Wealthfolio has it already, add it there as the PDF shows it: as a purchase, or as bonus units with a ₹0 amount and no price in Wealthfolio's activities.`;
  }
  return {
    activity: { ...baseRow(entry, target), ...assetOf(entry, target), activityType: "BUY", quantity: row.units, amount: "0" },
    note: BONUS_NOTE,
  };
}

/** A row a reversal undoes, as its warning names it; any other is a purchase. */
const REVERSED_WORDS: Partial<Record<TransactionType, string>> = {
  BONUS: "bonus allotment",
  REDEMPTION: "redemption",
  SWITCH_IN: "switch in",
  SWITCH_OUT: "switch out",
  SWITCH_IN_MERGER: "merger purchase",
  SWITCH_OUT_MERGER: "merger sale",
};

function reversalMessage(original: Entry, input: MappingInput) {
  // As printed, and as Wealthfolio has it.
  const what = REVERSED_WORDS[original.row.type] ?? "purchase";
  const later = original.alsoMatchedBy ?? [];
  const others = later.length
    ? ` ${later.length === 1 ? "The later reversal" : "The later reversals"} ${listed(later.map((entry) => reversalLabel(entry.row)))} also ${later.length === 1 ? "matches" : "match"} this ${what} and ${later.length === 1 ? "isn't" : "aren't"} imported.`
    : "";
  // A single match by figures can be a lookalike for a trade on an earlier statement.
  const omitted = `This ${what} matches the reversal by units and amount, so neither row is imported. Check in the PDF that the reversal undoes this ${what}. It may undo a trade on an earlier statement.${others}`;
  if (original.row.type === "SWITCH_IN_MERGER" || original.row.type === "SWITCH_OUT_MERGER") {
    return `${omitted} ${MERGER_REVERSAL_NOTE}`;
  }
  const { rows } = original;
  const saved = (row?: ActivityImport) => row?.sourceRecordId && input.hasRecord?.(row.accountId, row.sourceRecordId);
  const hasMatch = rows && (saved(rows.activity) || saved(rows.cash) || saved(rows.bank) ||
    input.alreadyImported(rows.activity) || (rows.cash && input.alreadyImported(rows.cash)));
  if (original.row.type === "BONUS") {
    // Matched only without a payment, so it's never a trade's lookalike.
    const pair = `This bonus allotment has the opposite units to the reversal, and neither has a payment, so neither row is imported. Check in the PDF that the reversal undoes this allotment. It may undo an allotment on an earlier statement.${others}`;
    return hasMatch
      ? `${pair} Wealthfolio has a possible match for this allotment's purchase at ₹0. Delete it only after confirming the fund and checking that it came from an earlier import of this allotment.`
      : pair;
  }
  if (original.kind === "sell" && original.reversedBy?.row.type !== "REVERSAL") {
    const putBack = "A later row has the opposite units and amount to this redemption. This could be a reversal or a new purchase, so neither row is imported. Check the statement and handle these rows by hand.";
    if (!rows || hasMatch) {
      return `${putBack} Delete saved sale and cash rows only after confirming this is a reversal and checking that those rows belong to the sale and fund it reverses. ${REVERSAL_CASH_NOTE}`;
    }
    return putBack;
  }
  const activity = original.kind === "sell" ? "sale" : "purchase";
  if (!rows) {
    return `${omitted} If Wealthfolio has the ${activity} from an earlier import, delete it and its cash only after confirming the fund and checking that those rows came from that trade. ${REVERSAL_CASH_NOTE}`;
  }
  if (hasMatch) {
    return `${omitted} Wealthfolio has a possible match for the ${activity} or its cash. Delete saved rows only after confirming the fund and checking that those rows came from an earlier import of this trade. ${REVERSAL_CASH_NOTE}`;
  }
  return omitted;
}

/** Rows that an older import may have saved before casparser recognized this reversal, or for a bounced purchase it still types as a redemption. */
function earlierReversalNote(entry: Entry, target: SchemeTarget, id: string, input: MappingInput): string | undefined {
  if (entry.row.type === "BONUS") return earlierBonusNote(entry, target, id, input);
  if (entry.row.type !== "REVERSAL" && !entry.bounce) return undefined;
  const type = earlierType(entry.row);
  const kind = kindOf(type);
  if (!kind) return undefined;
  const { accountId, bankAccountId } = target;
  const hasRecord = input.hasRecord ?? (() => false);
  const mergerNote = entry.mergerReversal
    ? "A saved Wealthfolio row may be an earlier import of this merger reversal. Verify the fund and both sides of the conversion or any earlier trades and cash in Wealthfolio."
    : undefined;
  const as = kind === "sell" ? "sale" : "purchase";
  const it = entry.bounce ? "row" : "reversal";
  const bank = BANKED.has(type) && bankAccountId && hasRecord(bankAccountId, `${id}:bank`);
  if (hasRecord(accountId, id) || hasRecord(accountId, `${id}:cash`) || bank) {
    return mergerNote ?? `A saved Wealthfolio row may be the ${as} or cash from an earlier import of this ${it}. Delete the ${as} and cash only after confirming the fund and checking that those rows came from this ${it}. ${REVERSAL_CASH_NOTE}`;
  }
  // Older imports had no row IDs. The same trade or cash amount can come from another source.
  const earlier = { ...entry, row: { ...entry.row, type }, kind };
  const rows = rowsFor(earlier, kind, target);
  if (typeof rows !== "string" && (input.alreadyImported(rows.activity) || (rows.cash && input.alreadyImported(rows.cash)))) {
    return mergerNote ?? `Wealthfolio has a ${as} or cash matching this ${it}. Delete those rows only after confirming the fund and checking that they came from an earlier import of this ${it}. ${REVERSAL_CASH_NOTE}`;
  }
  return undefined;
}

/**
 * #426: what to do about the purchase an earlier version may have imported for a bonus row that's left
 * out. casparser 1.4.1 read bonus units as a purchase, and the add-on imported one only with a payment,
 * so only a bonus row with a positive amount can have one.
 */
function earlierBonusNote(entry: Entry, target: SchemeTarget, id: string, input: MappingInput): string | undefined {
  const { amount } = entry.row;
  if (amount === null || dec(amount).n <= 0n) return undefined;
  const type = earlierType(entry.row);
  const kind = kindOf(type);
  if (kind !== "buy") return undefined;
  const { accountId, bankAccountId } = target;
  const hasRecord = input.hasRecord ?? (() => false);
  const bank = BANKED.has(type) && bankAccountId && hasRecord(bankAccountId, `${id}:bank`);
  const rows = rowsFor({ ...entry, row: { ...entry.row, type }, kind }, kind, target);
  const found = hasRecord(accountId, id) || hasRecord(accountId, `${id}:cash`) || bank
    ? "A saved Wealthfolio row may be the purchase or cash from an earlier import of this bonus row, which earlier versions of the add-on read as a purchase."
    : typeof rows !== "string" && (input.alreadyImported(rows.activity) || (rows.cash && input.alreadyImported(rows.cash)))
      ? "Wealthfolio has a purchase or cash matching this bonus row, perhaps from an earlier import that read it as a purchase."
      : undefined;
  return found && `${found} If the PDF shows bonus units, change that purchase in Wealthfolio's activities to a ₹0 amount with no price, and delete its cash, only after confirming the fund and checking that those rows came from this row. If it shows a purchase, keep them. ${REVERSAL_CASH_NOTE}`;
}

/** A reversal's warning, with what to delete when an earlier import added the reversal as a trade; the cash note last. */
function withEarlierReversal(message: string, reversal: Entry, target: SchemeTarget, id: string, input: MappingInput) {
  const note = earlierReversalNote(reversal, target, id, input);
  if (!note) return message;
  const base = message.endsWith(REVERSAL_CASH_NOTE) && note.endsWith(REVERSAL_CASH_NOTE)
    ? message.slice(0, -REVERSAL_CASH_NOTE.length).trimEnd()
    : message;
  return `${base} ${note}`;
}

function unitsHeldBefore(scheme: CasScheme, index: number) {
  let units = ZERO;
  for (let i = index - 1; i >= 0; i--) {
    const row = scheme.transactions[i];
    if (row.balance !== null) return add(dec(row.balance), units);
    if (row.units !== null) units = add(units, dec(row.units));
  }
  return add(dec(scheme.open), units);
}

const baseRow = (entry: Entry, target: SchemeTarget) => ({
  accountId: target.accountId,
  currency: CURRENCY,
  date: entry.row.date,
  isDraft: false,
  isValid: true,
});

const assetOf = (entry: Entry, target: SchemeTarget) => ({
  symbol: target.asset.symbol,
  exchangeMic: target.asset.exchangeMic,
  quoteCcy: target.asset.quoteCcy,
  instrumentType: target.asset.instrumentType,
  providerId: target.asset.providerId,
  providerSymbol: target.asset.providerSymbol,
  symbolName: entry.scheme.scheme.scheme,
});

/**
 * One fund's side of a merger, as a row of a fund conversion: the new fund's units keep the old
 * ones' cost and purchase dates, and no cash moves. Wealthfolio pairs the two rows by their group,
 * and refuses either without the other.
 */
function conversionRows(entry: Entry, target: SchemeTarget): NonNullable<Entry["rows"]> | string {
  const { row, partner } = entry;
  const leaving = row.type === "SWITCH_OUT_MERGER";
  const other = partner!.scheme.target;
  if (!other) return "The other half of this merger can't be imported, so neither half is.";
  if (entry.charges.length) {
    const names = [...new Set(entry.charges.map((charge) => CHARGES[charge.type]!.name))].join(" and ");
    return `This merger lists ${names}, which a fund conversion in Wealthfolio can't carry, so neither half is imported.`;
  }
  if (row.units === null || dec(row.units).n * (leaving ? -1n : 1n) <= 0n) return "This row has no units, or units with the wrong sign.";
  if (other.accountId !== target.accountId) {
    return "This merger's funds go to different Wealthfolio accounts, and a fund conversion stays in one, so neither half is imported.";
  }
  if (fundRef(other.asset.symbol, other.asset.exchangeMic) === fundRef(target.asset.symbol, target.asset.exchangeMic)) {
    return "Both funds of this merger are confirmed as the same Wealthfolio asset, so neither half is imported. Choose Change beside each and confirm each scheme's own fund.";
  }
  const [out, into] = leaving ? [entry, partner!] : [partner!, entry];
  const earlier = row.nav !== null && dec(row.nav).n > 0n
    ? buildRows({ ...entry, row: { ...row, amount: format(mul(dec(row.units), dec(row.nav))) } }, target)
    : buildRows(entry, target);
  return {
    activity: {
      ...baseRow(entry, target),
      ...assetOf(entry, target),
      activityType: "ADJUSTMENT",
      subtype: leaving ? "CONVERSION_OUT" : "CONVERSION_IN",
      quantity: row.units.replace(/^-/, ""),
      sourceGroupId: mergerGroup(target.accountId, out, into),
    },
    earlier: typeof earlier === "string"
      ? [
          { ...baseRow(entry, target), ...assetOf(entry, target), activityType: leaving ? "SELL" : "BUY", quantity: row.units.replace(/^-/, "") },
          { ...baseRow(entry, target), activityType: leaving ? "WITHDRAWAL" : "DEPOSIT", symbol: "" },
        ]
      : [earlier.activity, earlier.cash!],
  };
}

/**
 * The same for a merger on every statement that lists it, and different for each merger: a folio
 * has one on a day at most, or `matchMergers` leaves them out. Wealthfolio's groups span accounts,
 * so the account goes in too: importing the folio into another account makes another conversion.
 * The folio number goes in hashed, which keeps it out of view, not secret.
 */
function mergerGroup(accountId: string, out: Entry, into: Entry) {
  // A statement can omit the ISIN or print another registrar code for the same confirmed fund.
  const fund = ({ target }: Scheme) => fundRef(target!.asset.symbol, target!.asset.exchangeMic);
  const folio = out.scheme.folio.folio.replace(/\s+/g, "");
  const key = [accountId, folio, out.row.date, fund(out.scheme), fund(into.scheme)].join("|");
  return `cas-importer-merger:${sha256(`cas-importer merger ${key}`)}`;
}

/**
 * #5: each statement row's ID, the same on every statement that lists the row and different for
 * every other transaction: hash its folio, day, units and amount, and how many equal transaction
 * rows of the folio come before it. Preserve positions assigned before casparser retyped some rows
 * as unsupported or reversed. A day's rows are all on a statement or all off it. The fund
 * is left out, as one statement can omit its ISIN or print another registrar code than another
 * (see `mergerGroup`), and the confirmed fund can change; so is the fund house, whose printed name
 * changes when it's renamed. Two funds' rows in one folio, or two fund houses' folios with the same
 * number, are equal only with the same units and amount on one day: the count tells those apart,
 * though statements that list them in another order can swap which equal activity each matches.
 * casparser's type is left out too, as a later casparser can read the same row as another type.
 *
 * #426: a bonus allotment without a payment, which no earlier version imported, has an ID of its own
 * that reads a blank amount and ₹0 alike, as two statements can print the same allotment either way:
 * its folio, day and units, and how many such allotments of the folio come before it. It still counts
 * as the purchase casparser 1.4.1 read it as, so the rows after it keep their IDs.
 */
function rowIds(schemes: Scheme[]) {
  const ids = new Map<Scheme, string[]>();
  const counts = new Map<string, number>();
  const allotments = new Map<string, number>();
  const value = (d: string | null) => (d === null ? "" : format(dec(d)));
  for (const state of schemes) {
    const { folio, scheme } = state;
    ids.set(state, scheme.transactions.map((row) => {
      const where = [folio.folio.replace(/\s+/g, ""), row.date, value(row.units)].join("|");
      const key = `${where}|${value(row.amount)}`;
      const count = counts.get(key) ?? 0;
      if (kindOf(earlierType(row))) counts.set(key, count + 1);
      if (row.type === "BONUS" && noPayment(row.amount)) {
        const before = allotments.get(where) ?? 0;
        allotments.set(where, before + 1);
        return sha256(`cas-importer bonus ${where}|${before}`);
      }
      return sha256(`cas-importer row ${key}|${count}`);
    }));
  }
  return ids;
}

/** A PAN: five letters, four digits and a letter. */
const PAN = /\b[A-Z]{5}\d{4}[A-Z]\b/gi;

/**
 * The statement row's ID on each activity it makes: its transaction, the transaction's cash and
 * the bank's side of that, each with its own suffix, since Wealthfolio matches IDs per account.
 * Each carries what the statement says about the row, without PANs, which Wealthfolio keeps with
 * the activity.
 */
function identify(rows: NonNullable<Entry["rows"]>, entry: Entry, id: string): NonNullable<Entry["rows"]> {
  const { folio, scheme } = entry.scheme;
  const { type, description } = entry.row;
  const tag = <T extends ActivityImport | undefined>(row: T, suffix = "") =>
    row && {
      ...row,
      sourceRecordId: `${id}${suffix}`,
      metadata: { folio: folio.folio, registrar: scheme.rta, casparserType: type, description: description.replace(PAN, "[PAN]") },
    };
  return { ...rows, activity: tag(rows.activity), cash: tag(rows.cash, ":cash"), bank: tag(rows.bank, ":bank") };
}

/** A transaction's rows, by its kind, or why it isn't imported. A matched merger's are a fund conversion's. */
function rowsFor(entry: Entry, kind: Kind, target: SchemeTarget): NonNullable<Entry["rows"]> | string {
  if (entry.partner) return conversionRows(entry, target);
  switch (kind) {
    case "buy":
    case "sell":
    case "payout":
    case "reinvest":
      return buildRows(entry, target);
    case "gift":
      return giftRows(entry, target);
    case "segregation":
      return segregationRows(entry, target);
    case "bonus":
      return bonusRows(entry, target);
  }
}

function buildRows(entry: Entry, target: SchemeTarget): NonNullable<Entry["rows"]> | string {
  const { row, kind } = entry;
  const sign = kind === "sell" ? -1n : 1n;
  // casparser 1.5.0 returns bonus units, and units passed on by transmission, as purchases or
  // redemptions when their descriptions don't say so.
  const plain = row.type === "PURCHASE" || row.type === "PURCHASE_SIP" || row.type === "REDEMPTION";
  if (plain && (row.amount === null || isZero(dec(row.amount))) && row.units !== null && dec(row.units).n * sign > 0n) {
    return kind === "buy"
      ? "This purchase row adds units without a payment and doesn't say why, so it isn't imported. Check it against the PDF."
      : "Units removed without a payment, such as a transmission or a move to another folio, aren't imported yet.";
  }
  if (row.amount === null || dec(row.amount).n * sign <= 0n) return "This row has no amount, or one with the wrong sign.";
  const printed = abs(dec(row.amount));
  let charges = ZERO;
  const lines: ActivityCharge[] = [];
  for (const charge of entry.charges) {
    if (charge.amount === null || dec(charge.amount).n <= 0n) return "One of this transaction's charges has no positive amount.";
    charges = add(charges, dec(charge.amount));
    lines.push({ category: "tax", label: CHARGES[charge.type]!.label, amount: format(dec(charge.amount)) });
  }
  const names = `${shown(charges)} ${[...new Set(entry.charges.map((charge) => CHARGES[charge.type]!.name))].join(" and ")}`;
  const base = baseRow(entry, target);
  const tax = isZero(charges) ? {} : { tax: format(charges), charges: lines };
  const asset = assetOf(entry, target);
  // A purchase is paid from the bank account and a redemption or payout paid into it, when there
  // is one; a switch's or merger's money stays with the fund house.
  const bankAccountId = BANKED.has(row.type) ? target.bankAccountId : undefined;
  /** The cash rows for `amount` moving into the fund account, or out of it. */
  const cash = (into: boolean, amount: Dec) => {
    const cashRow = (accountId: string, activityType: ActivityType): ActivityImport => ({
      ...base,
      accountId,
      activityType,
      symbol: "",
      amount: format(amount),
    });
    if (!bankAccountId) return { cash: cashRow(target.accountId, into ? "DEPOSIT" : "WITHDRAWAL") };
    return {
      cash: cashRow(target.accountId, into ? "TRANSFER_IN" : "TRANSFER_OUT"),
      bank: cashRow(bankAccountId, into ? "TRANSFER_OUT" : "TRANSFER_IN"),
    };
  };

  if (kind === "payout") {
    let gross = printed;
    if (!isZero(charges)) {
      // Printed before or after TDS: the dividend rate × the units held shows which.
      const unsure = `Can't tell whether ${shown(printed)} is before or after the ${names}`;
      if (row.dividend_rate === null) return `${unsure}: the dividend rate is missing.`;
      const worth = mul(dec(row.dividend_rate), unitsHeldBefore(entry.scheme.scheme, entry.index));
      const fits = [printed, add(printed, charges)].filter((amount) => cmp(abs(sub(worth, amount)), PAISA) <= 0);
      if (fits.length !== 1) {
        return fits.length
          ? `${unsure}: both fit the dividend rate and the units held.`
          : `${shown(printed)} doesn't match the dividend rate and the units held, with or without the ${names}.`;
      }
      gross = fits[0];
    }
    const final = sub(gross, charges);
    if (final.n < 0n) return "This transaction's charges exceed its proceeds.";
    return {
      activity: { ...base, ...asset, ...tax, activityType: "DIVIDEND", amount: format(final) },
      ...cash(false, final),
    };
  }

  if (row.units === null || dec(row.units).n * sign <= 0n) return "This row has no units, or units with the wrong sign.";
  if (row.nav === null || dec(row.nav).n <= 0n) return "This row has no NAV.";
  // The printed units and NAV are authoritative. Wealthfolio keeps an amount equal to
  // quantity × unit price ± charges, and flags any other for review.
  // shortcut: casparser 1.5.0 marks NAVs derived from amount ÷ units with nav_derived, which the
  // add-on doesn't read yet (#96); they are used as printed NAVs, treating the amount as before
  // charges (#90).
  const quantity = row.units.replace(/^-/, "");
  const units = dec(quantity);
  const nav = dec(row.nav);
  const value = mul(units, nav);
  const charged = kind === "sell" ? sub(value, charges) : add(value, charges);
  const final = kind === "reinvest" ? value : charged;
  if (final.n < 0n) return "This transaction's charges exceed its proceeds.";
  // The statement prints the amount before or after the charges, off by the units' rounding.
  const tolerance = add(mul(mul(nav, HALF), step(units.scale)), PAISA);
  const matches = [value, charged].some((amount) => cmp(abs(sub(printed, amount)), tolerance) <= 0);
  const note = matches
    ? undefined
    : `The statement's ${shown(printed)} differs from ${shownUnits(quantity)} × NAV ${row.nav}${isZero(charges) ? "" : `, with or without the ${names},`} by more than the units' rounding. It's imported at ${shown(final)} using the printed units and NAV.`;
  const trade = { ...base, ...asset, ...tax, quantity, unitPrice: row.nav };
  if (kind === "reinvest") {
    // Wealthfolio splits this into dividend income, which takes the tax, and a purchase of `value`.
    return { activity: { ...trade, activityType: "DIVIDEND", subtype: "DRIP", amount: format(value) }, note };
  }
  return {
    activity: { ...trade, activityType: kind === "buy" ? "BUY" : "SELL", amount: format(final) },
    ...cash(kind === "buy", final),
    note,
  };
}
