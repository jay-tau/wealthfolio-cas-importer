import type { ActivityDetails, ActivityImport } from "@wealthfolio/addon-sdk";
import { abs, add, cmp, dec, type Dec, format, neg, sub } from "./decimal.ts";
import type { EntryFacts } from "./bank-entries.ts";
import type { FundAsset, Mapping, MappedTransaction, MappingWarning, RowOutcome } from "./mapping.ts";
import {
  bankAmounts,
  bankCandidates,
  bankDay,
  conversionSide,
  type FundRefs,
  PAISA,
  fundRef,
  type PlannedTransaction,
  statementDay,
  unitsHeld,
} from "./plan.ts";
import type { CasData, CasFolio, CasScheme } from "./types.ts";

// What the detailed Review screen counts, from the same planned transactions the import sends: each
// fund's new transactions and units after importing, the statement's transactions by what happens to
// them, the bank movements, and the bank entries that may be them.

/** A statement row's transaction, as planned. */
export type Planned = ReadonlyMap<MappedTransaction, PlannedTransaction>;

/** Each mapped transaction's plan. */
export const plannedOf = (plan: PlannedTransaction[]): Planned => new Map(plan.map((t) => [t.transaction, t]));

/** Whether the import sends the transaction: new, or a possible duplicate the user chose to import anyway. */
export const sends = (t: PlannedTransaction, importAnyway: (t: PlannedTransaction) => boolean) =>
  !t.transaction.held && (t.status === "new" || ((t.status === "duplicate" || t.status === "existing") && !t.transaction.arriving && importAnyway(t)));

/** The units an imported row adds to its fund, or takes away. A cash row has none. */
export function rowUnits(row: ActivityImport): Dec | undefined {
  if (!row.symbol?.trim() || row.quantity === undefined || row.quantity === null || row.quantity === "") return undefined;
  const q = abs(dec(String(row.quantity)));
  const side = row.activityType === "ADJUSTMENT" ? conversionSide(row.subtype) : undefined;
  switch (row.activityType) {
    case "BUY":
    case "TRANSFER_IN":
      return q;
    case "SELL":
    case "TRANSFER_OUT":
      return neg(q);
    case "DIVIDEND":
      return row.subtype === "DRIP" ? q : undefined;
    case "ADJUSTMENT":
      return side === "CONVERSION_IN" ? q : side === "CONVERSION_OUT" ? neg(q) : undefined;
    default:
      return undefined;
  }
}

/** The fund rows of a transaction: its activity, and a merger's or gift's other side. */
const fundRows = ({ transaction }: PlannedTransaction) =>
  [transaction.activity, transaction.arriving?.activity, transaction.receiving?.activity].filter((row) => row !== undefined);

type Target = (folio: CasFolio, scheme: CasScheme) => { accountId: string; asset: FundAsset } | undefined;

/** Statement rows by what the import does with them. */
interface RowCounts {
  /** Statement rows the import sends. */
  sent: number;
  /** Statement rows Wealthfolio already has. */
  before: number;
  /** Statement rows left out, waiting or not sent. */
  other: number;
}

/** A fund in an account, as the Ready list shows it: one row however many folios and schemes go to it. */
export interface FundGroup extends RowCounts {
  /** `accountId|fundRef`. */
  key: string;
  accountId: string;
  asset: FundAsset;
  /** Each folio's scheme in it, with its own rows counted. */
  schemes: ({ folio: CasFolio; scheme: CasScheme } & RowCounts)[];
  /** The statement's closing units. */
  statement: Dec;
  /**
   * Wealthfolio's units at the statement's end once the import is in: what it has now, and what the
   * import sends. Undefined when its history needs Wealthfolio's portfolio engine.
   */
  after?: Dec;
  /** Possible duplicates the user chose to import anyway, which add to the units. */
  forced: number;
  /** Its rows don't add up to its closing units, and the user chose to import them anyway. */
  unbalanced: boolean;
}

/**
 * Every fund with an account and an asset, grouped by account and asset, with its transactions and
 * units from the planned transactions: the ones the import sends (`sent`) count as new.
 */
export function fundGroups({
  data,
  mapping,
  planned,
  sent,
  target,
  existing,
  funds,
  timeZone,
}: {
  data: CasData;
  mapping: Mapping;
  planned: Planned;
  sent: (t: PlannedTransaction) => boolean;
  target: Target;
  existing: ActivityDetails[];
  funds: FundRefs;
  timeZone: string;
}): FundGroup[] {
  const to = statementDay(data.statement_period.to);
  const groups = new Map<string, FundGroup>();
  const groupOf = new Map<CasScheme, { group: FundGroup; counts: RowCounts }>();
  for (const folio of data.folios) {
    for (const scheme of folio.schemes) {
      const t = target(folio, scheme);
      if (!t) continue;
      const key = `${t.accountId}|${fundRef(t.asset.symbol, t.asset.exchangeMic)}`;
      const group = groups.get(key) ?? {
        key, accountId: t.accountId, asset: t.asset, schemes: [], sent: 0, before: 0, other: 0, statement: dec("0"), forced: 0, unbalanced: false,
      };
      const counts = { folio, scheme, sent: 0, before: 0, other: 0 };
      group.schemes.push(counts);
      group.statement = add(group.statement, dec(scheme.close));
      groups.set(key, group);
      groupOf.set(scheme, { group, counts });
    }
  }
  const unbalanced = new Set(mapping.warnings.filter((w) => w.unbalanced && !w.leftOut).map((w) => w.section));
  for (const group of groups.values()) {
    const held = unitsHeld(existing, group.accountId, group.asset, funds, (d) => d <= to, timeZone);
    group.after = held;
  }
  const counted = new Set<PlannedTransaction>();
  for (const outcome of mapping.outcomes) {
    const entry = groupOf.get(outcome.scheme);
    if (!entry) continue;
    const { group, counts } = entry;
    const t = outcome.transaction && planned.get(outcome.transaction);
    const kind = !t ? "other" : sent(t) ? "sent" : t.status === "existing" ? "before" : "other";
    group[kind]++;
    counts[kind]++;
    if (!t || kind !== "sent") continue;
    group.unbalanced ||= unbalanced.has(outcome.scheme);
    if (t.status !== "new") group.forced++;
    if (counted.has(t)) continue;
    counted.add(t);
    // Each fund row of a sent transaction changes its fund's units in its account, once.
    for (const row of fundRows(t)) {
      const units = rowUnits(row);
      const other = units && groups.get(`${row.accountId}|${fundRef(row.symbol!, row.exchangeMic)}`);
      if (other && other.after !== undefined) other.after = add(other.after, units);
    }
  }
  return [...groups.values()];
}

/** Whether a fund's units after the import differ from the statement's. */
export const unitsDiffer = (group: Pick<FundGroup, "after" | "statement">) => group.after !== undefined && cmp(group.after, group.statement) !== 0;

/** Why a statement row isn't imported, from the Review screen's point of view. */
export type Waiting = "answers" | "skipped" | "notImported";

/** What became of a possible duplicate: asked and waiting, skipped or imported by the answer, or never asked. */
export type DuplicateState = "open" | "skipped" | "imported" | "never";

/** The statement's transactions by what happens to them. Their parts add up to `total`. */
export interface Breakdown {
  total: number;
  /** New transactions to import, without the possible duplicates the user chose to import. */
  toImport: number;
  /** Already in Wealthfolio. */
  before: number;
  /** Possible duplicates waiting for the user's answer. */
  duplicates: number;
  /** Possible duplicates skipped by the user's answer. */
  skippedDuplicates?: number;
  /** Possible duplicates imported by the user's answer. */
  importedDuplicates?: number;
  /** Possible duplicates never asked about, such as a merger's: skipped. */
  otherDuplicates?: number;
  /** In funds or folios still waiting for an answer. */
  answers: number;
  /** In funds that start with units Wealthfolio doesn't have. */
  earlier: number;
  /** In funds skipped by an answer. */
  skipped: number;
  /** In folios set to Don't import. */
  notImported: number;
  /** Held back by funds whose rows don't add up, waiting for the user's answer. */
  unbalanced: number;
  /** Held back by funds whose rows don't add up, skipped by the user's answer. */
  skippedUnbalanced?: number;
  /** Left out for a reason of their own: a reversal, a row the add-on can't import, a transaction Wealthfolio refuses. */
  leftOut: { row: RowOutcome; reason: string; kind: "reversal" | "row" }[];
}

export function breakdown({
  mapping,
  planned,
  sent,
  why,
  duplicate,
  skipsHeld,
}: {
  mapping: Mapping;
  planned: Planned;
  sent: (t: PlannedTransaction) => boolean;
  /** Why a scheme with no account or fund isn't imported. */
  why: (folio: CasFolio, scheme: CasScheme) => Waiting;
  /** What became of a possible duplicate; undefined for any other transaction. Without it, each one waits. */
  duplicate?: (t: PlannedTransaction) => DuplicateState | undefined;
  /** Whether the user skipped any fund holding back the transaction. */
  skipsHeld?: (t: PlannedTransaction) => boolean;
}): Breakdown {
  const b: Breakdown = {
    total: 0, toImport: 0, before: 0, duplicates: 0, skippedDuplicates: 0, importedDuplicates: 0, otherDuplicates: 0,
    answers: 0, earlier: 0, skipped: 0, notImported: 0, unbalanced: 0, skippedUnbalanced: 0, leftOut: [],
  };
  for (const outcome of mapping.outcomes) {
    b.total++;
    const { leftOut } = outcome;
    if (leftOut) {
      if (leftOut.kind === "unchosen") b[why(outcome.folio, outcome.scheme)]++;
      else if (leftOut.kind === "opening") b.earlier++;
      else b.leftOut.push({ row: outcome, reason: leftOut.reason, kind: leftOut.kind === "reversal" ? "reversal" : "row" });
      continue;
    }
    const t = planned.get(outcome.transaction!);
    const asked = !t ? undefined : duplicate ? duplicate(t) : t.status === "duplicate" ? "open" : undefined;
    if (!t) b.leftOut.push({ row: outcome, reason: "This row isn't imported.", kind: "row" });
    else if (t.status === "held") {
      // Skipping either side of a merger or gift whose rows don't add up skips the transaction.
      if (skipsHeld?.(t)) b.skippedUnbalanced!++;
      else b.unbalanced++;
    } else if (asked === "imported") b.importedDuplicates!++;
    else if (sent(t)) b.toImport++;
    else if (asked === "open") b.duplicates++;
    else if (asked === "skipped") b.skippedDuplicates!++;
    else if (t.status === "existing") b.before++;
    else if (t.status === "duplicate") b.otherDuplicates!++;
    else b.leftOut.push({ row: outcome, reason: invalidReason(t), kind: "row" });
  }
  return b;
}

/** Row warnings that need to be shown separately because a scheme-wide problem supplies the outcome reason. */
export function blockedRowWarnings(warnings: readonly MappingWarning[]) {
  const blocked = new Set(warnings.flatMap((w) => w.leftOut && !w.unbalanced && !w.rows.length ? [w.section] : []));
  return warnings.filter((w) => w.rows.length && blocked.has(w.section));
}

/** Add the fund house for equal notes, then the printed scheme if the house is also the same. */
export function distinctNotes<T>(items: readonly T[], note: (item: T, detail?: "house" | "scheme") => string) {
  const distinguish = (notes: string[], detail: "house" | "scheme") => notes.map((text, i) =>
    notes.indexOf(text) === notes.lastIndexOf(text) ? text : note(items[i], detail));
  const withHouses = distinguish(items.map((item) => note(item)), "house");
  return distinguish(withHouses, "scheme");
}

/**
 * The parts of the statement whose rows don't add up, but have at least one transaction and
 * Wealthfolio has them all. A merger's or gift's transaction counts for both its funds.
 */
export function settledUnbalanced(mapping: Mapping, planned: Planned) {
  return new Set(mapping.warnings.flatMap(({ unbalanced, section }) => {
    if (!unbalanced) return [];
    const own = mapping.outcomes.flatMap((o) => o.scheme === section && o.transaction ? [o.transaction] : []);
    return own.length > 0 && own.every((t) => planned.get(t)?.status === "existing") ? [section] : [];
  }));
}

/** Why Wealthfolio can't import a planned transaction. */
export const invalidReason = (t: PlannedTransaction) =>
  t.problem ?? ([...new Set(t.rows.flatMap((r) => r.errors))].join(" ") || "Wealthfolio can't import this transaction.");

/** A transaction's bank movement, as the Review screen words it. */
export const MOVEMENT: Record<string, string> = {
  PURCHASE: "Purchase",
  PURCHASE_SIP: "SIP purchase",
  REDEMPTION: "Sale",
  DIVIDEND_PAYOUT: "Cash dividend",
};

/** The bank movements of the sent transactions: those that use an entry already there, and those that get a new transfer. */
export function bankMovements(transactions: PlannedTransaction[], reused: (t: PlannedTransaction) => boolean) {
  const withBank = transactions.filter((t) => t.transaction.bank);
  const linked = withBank.filter(reused).length;
  return { linked, created: withBank.length - linked };
}

// Bank entries that may be a transaction's bank side.

const daysApart = (a: string, b: string) => Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000);

/** Words of a fund house's name that don't tell it apart from others. */
const GENERIC = new Set([
  "MUTUAL", "FUND", "FUNDS", "MF", "BANK", "ASSET", "ASSETS", "MANAGEMENT", "MANAGERS", "MANAGER", "INVESTMENT", "INVESTMENTS", "AMC",
  "COMPANY", "CO", "LTD", "LIMITED", "PRIVATE", "PVT", "INDIA", "TRUSTEE", "TRUST", "THE", "AND", "OF",
]);

/** The words that name a fund house: "PPFAS Mutual Fund" → PPFAS. */
export const houseWords = (amc: string) =>
  amc.toUpperCase().split(/[^A-Z0-9]+/).filter((word) => word.length >= 3 && !GENERIC.has(word));

/** What can follow a fund house's word in one run of letters and still name it: "ICICIPRU", "HDFCMF", "SBIMFSIP". */
const HOUSE_SUFFIX = /^(PRU(DENTIAL)?)?(MF|MUTUAL(FUNDS?)?|AMC|AM|FUNDS?)?(SIP)?$/;
/**
 * Words many companies' names share. In a fund house's name, one names the house only beside the word
 * before or after it there: "WHITEOAK CAPITAL", "JM FINANCIAL", "SUN LIFE", not "TATA CAPITAL" or "HDFC LIFE".
 */
const SHARED = new Set(["CAPITAL", "FINANCIAL", "FINSERV", "SUN", "LIFE", "ONE"]);
/**
 * Other-company words, unless the fund house's own name has them, as Sun Life's does: insurers, cards,
 * brokers, lenders and their loans, a TV service and its recharge.
 */
const OTHER_COMPANY = new Set([
  "INSURANCE", "INSURANCES", "PREMIUM", "POLICY", "LIFE", "ERGO", "LOMBARD", "GENERAL", "GIC", "ASSURANCE",
  "CARD", "CARDS", "SEC", "SECURITIES", "AIA", "ALLIANZ",
  "FINANCE", "FINSERV", "LOAN", "LOANS", "EMI", "PLAY", "RECHARGE",
]);
/**
 * Other companies named with words that funds' names have too, so only as these names: ICICI DIRECT
 * (DIRECT is a plan), TATA CAPITAL (not Tata Capital Protection Oriented Fund), ADITYA BIRLA CAPITAL
 * (HDFC Capital Builder Value Fund), JM FINANCIAL SERVICES (Banking and Financial Services funds).
 */
const OTHER_NAME = /\b(?:ICICI DIRECT|TATA CAPITAL(?! PROTECTION\b)|ADITYA BIRLA CAPITAL|JM ?FINANCIAL SERVICES)\b/;
/** Places whose name starts with a fund house's word. */
const PLACES = new Set(["NAVI MUMBAI"]);

/**
 * What a bank entry's description says about whom it paid or was paid by: the fund house, by a word
 * of its name, alone or run together with a fund suffix as in "ICICIPRU" (not "HDFCLIFE" or
 * "HDFCBANK"), a shared word such as CAPITAL only beside its neighbour in the name ("WHITEOAK
 * CAPITAL"), not when its words name a bank ("HDFC BANK", "KOTAK MAHINDRA BANK", "BANK OF BARODA") or
 * a place ("NAVI MUMBAI") and not in another company's description, such as an insurance premium's or
 * a loan's ("BAJAJ FINANCE LTD EMI"); or mutual funds in general ("MF", "mutual fund").
 */
export function describes(description: string | null | undefined, amc: string): "house" | "funds" | undefined {
  const tokens = (description ?? "").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  const words = houseWords(amc);
  // The name's words in order, short ones too: JM FINANCIAL.
  const all = amc.toUpperCase().split(/[^A-Z0-9]+/).filter((word) => word && !GENERIC.has(word));
  // Keep the short words, India and Asset only in this house's joined name: JMFINANCIAL, NIPPONINDIAMF, MIRAEASSET.
  const joined = amc.toUpperCase().split(/[^A-Z0-9]+/).filter((word) => all.includes(word) || word === "INDIA" || word === "ASSET").join("");
  const names = words.length ? [...words, joined] : words;
  const isWord = (token: string) => words.includes(token);
  // The run of the house's words around a token, then what's before or after it: a bank of the same
  // name, after it as in "HDFC BANK" or "KOTAK MAHINDRABANK", or before it as in "BANK OF BARODA".
  const bank = (i: number) => {
    let start = i;
    while (start > 0 && isWord(tokens[start - 1])) start--;
    let end = i + 1;
    while (end < tokens.length && isWord(tokens[end])) end++;
    const after = tokens[end];
    return after?.startsWith("BANK") || words.some((word) => after?.startsWith(`${word}BANK`)) ||
      (tokens[start - 2] === "BANK" && tokens[start - 1] === "OF");
  };
  // A shared word beside the word before or after it in the house's name.
  const beside = (i: number, word: string) => {
    const k = all.indexOf(word);
    return k >= 0 && ((k > 0 && tokens[i - 1] === all[k - 1]) || (k + 1 < all.length && tokens[i + 1] === all[k + 1]));
  };
  const named = tokens.some((token, i) => !bank(i) && !PLACES.has(`${token} ${tokens[i + 1]}`) && names.some((word) =>
    token.startsWith(word) && HOUSE_SUFFIX.test(token.slice(word.length)) && (!SHARED.has(word) || beside(i, word))));
  const otherCompany = tokens.some((token) => OTHER_COMPANY.has(token) && !isWord(token)) || OTHER_NAME.test(tokens.join(" "));
  if (named && !otherCompany) return "house";
  if (tokens.includes("MF") || /MUTUAL\s*FUNDS?\b/i.test(description ?? "")) return "funds";
  return undefined;
}

/** A transaction and the bank entry offered for it. */
export interface BankPair {
  /** `sourceRecordId of the transaction's bank row|entry ID`. */
  key: string;
  t: PlannedTransaction;
  entry: ActivityDetails;
  /** The entry's `bankDay`, as the pair shows it. */
  day: string;
  /** Days between the entry and the transaction's bank row. */
  days: number;
  /** The entry's amount is the transaction's bank row's, to the paisa. */
  exact: boolean;
  /** Other unlinked entries that match the transaction. */
  otherEntries: number;
  /** Other transactions to import that match the entry. */
  otherTransactions: number;
  said?: "house" | "funds";
  /** Linking changes it into a transfer, and it has spending splits or they couldn't be checked. */
  splits: boolean;
  /** Every piece of evidence is strong, so it starts ticked. */
  strong: boolean;
  reason: string;
}

/** "Same day", "1 day apart", "6 days apart". */
const apart = (days: number) => (days === 0 ? "Same day" : days === 1 ? "1 day apart" : `${days} days apart`);

/**
 * The bank entries for `transactions`, which the import sends, as the bank matches offer them: each
 * transaction's closest entry, each entry once (`matches`, from `bankMatches`), with the evidence
 * for each pair, each entry on its `bankDay` in `timeZone`. A pair starts ticked only when the
 * evidence is strong: the only candidate for the transaction and the entry, the exact amount, at
 * most a day apart, and a description that names the fund house or mutual funds. An entry linking
 * would change into a transfer is never ticked when it has spending splits or they couldn't be
 * checked.
 */
export function bankPairs({
  transactions,
  matches,
  existing,
  linked,
  facts,
  amcOf,
  timeZone,
}: {
  transactions: PlannedTransaction[];
  matches: ReadonlyMap<PlannedTransaction, ActivityDetails>;
  existing: ActivityDetails[];
  linked: ReadonlySet<string>;
  facts: ReadonlyMap<string, EntryFacts>;
  amcOf: (t: PlannedTransaction) => string;
  /** Wealthfolio's timezone setting, from `engineTimeZone`. */
  timeZone: string;
}): BankPair[] {
  const candidates = new Map(transactions.map((t) => [t, bankCandidates(t, existing, timeZone).filter((a) => !linked.has(a.id))]));
  const fits = new Map<string, number>();
  for (const list of candidates.values()) for (const a of list) fits.set(a.id, (fits.get(a.id) ?? 0) + 1);
  return transactions.flatMap((t) => {
    const entry = matches.get(t);
    if (!entry) return [];
    const bank = t.transaction.bank!;
    const on = bankDay(entry, t, timeZone);
    const days = daysApart(on, String(bank.date));
    // Candidates match to the paisa, the transfer's amount or the printed one with or without charges.
    const amounts = bankAmounts(t);
    const exact = entry.amount !== null && amounts.has(PAISA(entry.amount));
    const otherEntries = candidates.get(t)!.length - 1;
    const otherTransactions = (fits.get(entry.id) ?? 1) - 1;
    const said = describes(entry.comment, amcOf(t));
    const f = facts.get(entry.id);
    const knownSplit = !!f?.converts && !!f.spending?.splitCategories;
    const splits = knownSplit || (!!f?.converts && f.inSpending !== false && !f.spending);
    const strong = !otherEntries && !otherTransactions && exact && days <= 1 && !!said;
    return [{
      key: `${bank.sourceRecordId ?? t.transaction.activity.lineNumber}|${entry.id}`,
      t, entry, day: on, days, exact, otherEntries, otherTransactions, said, splits, strong: strong && !splits,
      reason: pairReason({ days, exact, otherEntries, otherTransactions, said, splits: splits ? (knownSplit ? "known" : "unknown") : undefined, strong, entry, amounts, paid: bank.activityType === "TRANSFER_OUT" }),
    }];
  });
}

function pairReason({ days, exact, otherEntries, otherTransactions, said, splits, strong, entry, amounts, paid }: {
  days: number; exact: boolean; otherEntries: number; otherTransactions: number; said?: "house" | "funds"; splits?: "known" | "unknown"; strong: boolean;
  entry: ActivityDetails; amounts: Set<string>; paid: boolean;
}) {
  const evidence = `${apart(days)} · ${said === "house" ? "names the fund house" : "mentions mutual funds"}`;
  if (strong && splits) {
    return `${evidence}, but ${splits === "known" ? "linking deletes its split across spending categories" : "its spending split couldn't be checked"}: check it`;
  }
  if (strong) return evidence;
  if (otherEntries) return `${otherEntries + 1} entries match: check it`;
  if (otherTransactions) return `${otherTransactions + 1} ${paid ? "payments" : "payouts"} match this entry: check it`;
  const nearest = [...amounts].map((a) => abs(sub(dec(PAISA(entry.amount ?? "0")), dec(a)))).sort(cmp)[0];
  const gap = exact ? undefined : `its amount differs by ₹${format(nearest)}`;
  const house = said ? undefined : "it doesn't name a fund house";
  const problems = [days > 1 ? undefined : gap, house].filter(Boolean).join(" and ");
  if (days <= 1) return `${apart(days)}, but ${problems}: check it`;
  const more = [gap, house].filter(Boolean).join(" and ");
  return more ? `${apart(days)}, and ${more}: check it` : `${apart(days)}: check it`;
}
