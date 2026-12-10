import type { ActivityDetails, ActivityImport, ActivityType, AddonContext } from "@wealthfolio/addon-sdk";
import { Explained } from "../lib/explained.ts";
import { errorSentence, isDuplicateActivity } from "../lib/host-errors.ts";
import { grouped, quantity } from "../lib/review-format.ts";
import { abs, add, cmp, dec, type Dec, div, format, inRustDecimal, isZero, mul, neg } from "./decimal.ts";
import type { FundAsset, MappedTransaction, Mapping } from "./mapping.ts";
import type { CasData, CasFolio, CasScheme } from "./types.ts";

// Which mapped transactions the import sends. Each row carries its statement row's ID (#5) and
// matches the activity the add-on imported with that ID into its account, whatever its values, as
// Wealthfolio 3.13.0's import does. Otherwise it's compared with the account's activities that have
// no ID from the add-on, on the import key's fields: imports from before the IDs, and activities
// entered by hand. Each activity matches one row at most. Wealthfolio's checkImport can't count
// copies among those: a duplicate row imported with "Import anyway" is stored without a duplicate
// key and isn't found by later checks. Rows of one import aren't compared with each other: each has
// its own ID, which Wealthfolio 3.13.0, the oldest version the add-on installs on, keeps, and a row
// Wealthfolio's check reports as equal to another line is flagged. Before Wealthfolio 3.12.0,
// checkImport also missed a trade that an earlier import saved when that import created the
// fund: the import keyed the trade by symbol and exchange, and checkImport keyed it by the
// asset's ID. A merger's conversion rows also go by their direction and group, as Wealthfolio
// 3.12.0's import key does. Transactions held back by a fund whose rows don't add up aren't checked,
// and match only the activities the other transactions leave.

export type Status =
  /** Every row is new. */
  | "new"
  /** Wealthfolio has every row. */
  | "existing"
  /** Some row equals an activity Wealthfolio has, or Wealthfolio's check reports it as a duplicate. */
  | "duplicate"
  /** checkImport rejected a row. */
  | "invalid"
  /** Held back by a fund whose rows don't add up (`MappedTransaction.held`), and Wealthfolio doesn't have it all. */
  | "held";

export interface PlannedRow {
  activity: ActivityImport;
  /** checkImport's messages, duplicates aside. */
  errors: string[];
  warnings: string[];
  /** The Wealthfolio activity this row equals. Each one is matched to one row at most. */
  existingId?: string;
  /** The type of that activity, when it's the transaction's cash under the other type: a deposit for a transfer in, say. */
  existingType?: ActivityType;
  /** checkImport found a duplicate. */
  flagged: boolean;
  /** The Wealthfolio activity checkImport says it duplicates, when it names one. */
  duplicateOfId?: string;
  /** The import line checkImport says it duplicates, when it names one. */
  duplicateOfLineNumber?: number;
}

export interface PlannedTransaction {
  transaction: MappedTransaction;
  /** The activity, then its cash and the bank's side of it, or a merger's two conversion rows. */
  rows: PlannedRow[];
  status: Status;
  /** Earlier merger rows found in Wealthfolio, including uncertain matches when price or amount is missing. */
  earlier?: PlannedRow[];
  /** Why the transaction can't be imported, besides its rows' errors. */
  problem?: string;
  /** What `problem` names, when it's that Wealthfolio may have the transaction entered by hand. */
  handEntry?: HandEntry;
}

/** Wealthfolio activities that may be a gift, a transmission, a segregated portfolio's credit or a bonus allotment entered by hand. */
export interface HandEntry {
  kind: "credit" | "gift" | "bonus" | "transmission";
  /** The activities' IDs, in the order `names` names them. */
  ids: string[];
  /** The activities, as the note names them: "a purchase of 3,067.468 units of this fund". */
  names: string;
}

const rowsOfTransaction = (t: MappedTransaction) =>
  [t.activity, t.cash, t.bank, t.arriving?.activity, t.receiving?.activity].filter((row) => row !== undefined);

/**
 * The rows for checkImport and the import, in the order `planImport` reads its results: those of
 * every transaction that isn't held. Each transaction's transfers stay together, so Wealthfolio's
 * import links each pair, not two transactions' legs with the same day and amount.
 */
export const rowsOf = (mapping: Mapping) => mapping.transactions.flatMap((t) => (t.held ? [] : rowsOfTransaction(t)));

/** An activity's date as Wealthfolio's key reads it: the UTC day. */
export function day(date: Date | string | undefined) {
  if (date === undefined) return "";
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  return new Date(date).toISOString().slice(0, 10);
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();
function dayFormat(timeZone: string) {
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormats.set(timeZone, format);
  }
  return format;
}

/**
 * Wealthfolio's timezone setting as its portfolio engine reads it: UTC when it's missing or invalid
 * (Wealthfolio 3.11.0). Wealthfolio saves only timezone names it knows.
 */
export async function engineTimeZone(settings: Pick<AddonContext["api"]["settings"], "get">) {
  const { timezone } = await settings.get();
  if (!timezone) return "UTC";
  try {
    dayFormat(timezone);
    return timezone;
  } catch {
    // Not a timezone this browser knows.
    return "UTC";
  }
}

/**
 * An activity's date as Wealthfolio's portfolio engine counts it: its day in `timeZone`, from
 * `engineTimeZone`. Its form saves an activity at the time of day entered, so the UTC day can be
 * another; a bare date is stored on that day in UTC and in the timezone, so it stays as given.
 */
export function localDay(date: Date | string | undefined, timeZone: string) {
  if (date === undefined) return "";
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  const parts = Object.fromEntries(dayFormat(timeZone).formatToParts(new Date(date)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * The days an activity may be on. An untouched import keeps its UTC day, the day its row gave, even
 * if the timezone setting changed since. An entry from Wealthfolio's form is on its `localDay` in
 * `timeZone`, as the form saves the time of day too. An import edited in the form may be on either,
 * as the edit needn't have changed its date. Exact import keys stay UTC.
 */
export function entryDays(a: Pick<ActivityDetails, "date" | "sourceSystem" | "isUserModified">, timeZone: string) {
  const utc = day(a.date);
  if (a.sourceSystem === "CSV" && !a.isUserModified) return [utc];
  const local = localDay(a.date, timeZone);
  return a.sourceSystem === "CSV" && local !== utc ? [local, utc] : [local];
}

/** Wealthfolio leaves a zero fee out of the key; a zero quantity or price is treated the same. */
function amount(value: string | number | null | undefined, zeroIsNone = false) {
  if (value === null || value === undefined || value === "") return "";
  const d = abs(dec(String(value)));
  return zeroIsNone && isZero(d) ? "" : format(d);
}

export const fundRef = (symbol: string, exchangeMic?: string | null) =>
  `${symbol.trim().toUpperCase()}@${exchangeMic ?? ""}`;

/** A fund conversion's side, from a subtype in any spelling Wealthfolio accepts. */
export function conversionSide(subtype: string | null | undefined) {
  const canonical = subtype?.trim().replace(/[ -]/g, "_").toUpperCase();
  return canonical === "CONVERSION_OUT" || canonical === "CONVERSION_IN" ? canonical : undefined;
}

/** The type Wealthfolio's import key hashes: a conversion row's with its side and group, as two can otherwise be equal. */
function keyType(type: string, subtype: string | null | undefined, group: string | null | undefined) {
  const side = conversionSide(subtype);
  return side ? `${type}/${side}/${group?.trim() ?? ""}` : type;
}

function identity(
  accountId: string,
  type: string,
  date: Date | string | undefined,
  fund: string,
  row: Pick<ActivityImport, "quantity" | "unitPrice" | "amount" | "fee" | "currency" | "comment">,
) {
  return [
    accountId,
    type,
    day(date),
    fund,
    amount(row.quantity, true),
    amount(row.unitPrice, true),
    amount(row.amount),
    amount(row.fee, true),
    row.currency ?? "",
    (row.comment ?? "").split(/\s+/).filter(Boolean).join(" "),
  ].join("|");
}

const rowIdentity = (row: ActivityImport) =>
  identity(
    row.accountId,
    keyType(row.activityType, row.subtype, row.sourceGroupId),
    row.date,
    row.symbol?.trim() ? fundRef(row.symbol, row.exchangeMic) : "",
    row,
  );

/** A fund account's cash row as the other kind of import has it: a deposit for a transfer in, say. */
const OTHER_CASH: Partial<Record<ActivityType, ActivityType>> = {
  DEPOSIT: "TRANSFER_IN",
  TRANSFER_IN: "DEPOSIT",
  WITHDRAWAL: "TRANSFER_OUT",
  TRANSFER_OUT: "WITHDRAWAL",
};

/** The row's identity, then a cash row's identity under the other type. */
function cashIdentities(row: ActivityImport) {
  const other = row.symbol?.trim() ? undefined : OTHER_CASH[row.activityType];
  return [
    { key: rowIdentity(row), type: undefined },
    ...(other ? [{ key: rowIdentity({ ...row, activityType: other }), type: other }] : []),
  ];
}

/**
 * Asset ID → `fundRef` of the confirmed fund the asset is. Activities show an asset's display code,
 * which the user can change, so a fund chosen with an asset ID goes by that ID, and one without by
 * the symbol and exchange on each asset's profile, as `checkUnits` does.
 */
export type FundRefs = ReadonlyMap<string, string>;

/**
 * `FundRefs` for the confirmed funds. `profiles` has `fundRef` of the symbol and exchange on each
 * profile of the activities' assets. Throws when one import key resolves to several assets.
 */
export function fundRefs(funds: (FundAsset & { assetId?: string; name?: string })[], profiles: ReadonlyMap<string, string>) {
  const refs = new Map<string, string>();
  const found = new Map<string, string>();
  const add = (id: string, ref: string, fund: (typeof funds)[number]) => {
    if (found.has(ref) && found.get(ref) !== id) {
      const symbol = [fund.symbol, fund.exchangeMic].filter(Boolean).join(" on ");
      throw new Explained(
        `Several Wealthfolio assets have the symbol and exchange of ${fund.name ?? symbol} (${symbol}). Choose Change beside the fund, search for ${fund.symbol} and pick the asset to import into.`,
      );
    }
    found.set(ref, id);
    refs.set(id, ref);
  };
  for (const f of funds) if (f.assetId) add(f.assetId, fundRef(f.symbol, f.exchangeMic), f);
  const byProfile = new Map(funds.filter((f) => !f.assetId).map((f) => [fundRef(f.symbol, f.exchangeMic), f]));
  for (const [id, ref] of profiles) {
    const fund = byProfile.get(ref);
    if (fund) add(id, ref, fund);
  }
  return refs;
}

/** Wealthfolio 3.12.0 returns an activity's group, though the SDK's ActivityDetails doesn't declare it. */
const groupOf = (a: ActivityDetails) => (a as ActivityDetails & { sourceGroupId?: string | null }).sourceGroupId?.trim() || undefined;

/** Undefined for an activity of an asset that isn't a confirmed fund. */
function activityIdentity(a: ActivityDetails, funds: FundRefs) {
  const fund = a.assetId ? funds.get(a.assetId) : "";
  return fund === undefined ? undefined : identity(a.accountId, keyType(a.activityType, a.subtype, groupOf(a)), a.date, fund, a);
}

/** Wealthfolio deletes both sides of a linked transfer, and the bank's side may be the user's own row. */
export const REVERSAL_CASH_NOTE =
  "If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.";

/** Wealthfolio stores an add-on's row IDs behind `addon:<the manifest's id>:`. */
export const RECORD_PREFIX = "addon:cas-importer:";

/** The row ID the add-on imported an activity with, if any. */
const recordOf = (a: ActivityDetails) =>
  a.sourceRecordId?.startsWith(RECORD_PREFIX) ? a.sourceRecordId.slice(RECORD_PREFIX.length) : undefined;

const recordKey = (accountId: string, id: string) => `${accountId}|${id}`;

/**
 * Wealthfolio's activities: those the add-on imported with row IDs by account and ID in `records`,
 * and the others by identity in `index`. A row with an ID matches the first only by its ID.
 */
export function indexActivities(existing: ActivityDetails[], funds: FundRefs) {
  const index = new Map<string, string[]>();
  const records = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, id: string) => map.set(key, [...(map.get(key) ?? []), id]);
  const byActivity = new Map(existing.map((a) => [a.id, a]));
  for (const activity of existing) {
    const record = recordOf(activity);
    if (record) {
      add(records, recordKey(activity.accountId, record), activity.id);
      continue;
    }
    const key = activityIdentity(activity, funds);
    if (key !== undefined) add(index, key, activity.id);
  }
  return {
    /** Whether Wealthfolio has this row, by its ID or as an activity equal to it; for a cash row, under either type. */
    has: (row: ActivityImport) =>
      (!!row.sourceRecordId && records.has(recordKey(row.accountId, row.sourceRecordId))) ||
      cashIdentities(row).some(({ key }) => index.has(key)),
    /**
     * Whether the add-on recorded this ID in the account, on an activity of `fund` when it's given.
     * An activity of no asset, such as a cash row, counts for any; one of an asset that isn't `fund`,
     * confirmed for this statement or not, doesn't.
     */
    hasRecord: (accountId: string, id: string, fund?: string) =>
      (records.get(recordKey(accountId, id)) ?? []).some((saved) => {
        if (fund === undefined) return true;
        const { assetId } = byActivity.get(saved)!;
        return !assetId || funds.get(assetId) === fund;
      }),
    index,
    records,
  };
}

const messages = (record: Record<string, string[]> | undefined, skip?: string) =>
  Object.entries(record ?? {}).flatMap(([field, list]) => (field === skip ? [] : list));

/**
 * `checked` is checkImport's answer for `rowsOf(mapping)`. Transactions that aren't held are planned
 * first, so each keeps the activities it matches with the held ones left out; the held ones then
 * match what's left, the same way. Hand entries and statuses come after both.
 */
export function planImport(
  mapping: Mapping,
  existing: ActivityDetails[],
  checked: ActivityImport[],
  funds: FundRefs,
  /** Wealthfolio's timezone setting, from `engineTimeZone`: the day it counts a hand-entered activity on. */
  timeZone = "UTC",
): PlannedTransaction[] {
  const { index: available, records } = indexActivities(existing, funds);
  const matching: Matching = {
    existing, checked, funds, timeZone, available, records,
    byId: new Map(existing.map((a) => [a.id, a])),
    // Stored group rows can make a new conversion fail the whole import.
    groups: new Set(existing.flatMap((a) => groupOf(a) ?? [])),
    likely: giftEntries(existing, funds, timeZone),
    pending: new Set(),
  };
  const unheld = planSome(mapping.transactions.filter((t) => !t.held), matching);
  const held = mapping.transactions.filter((t) => t.held);
  // Use the unheld pass's availability for hand entries with the same UTC day.
  const availableBeforeHeld = unheld.length && held.length
    ? new Map([...available].map(([key, ids]) => [key, [...ids]]))
    : available;
  const planned = unheld.concat(planSome(held, matching));
  settle(planned, matching, availableBeforeHeld);
  const plans = new Map(planned.map((t) => [t.transaction, t]));
  return mapping.transactions.map((t) => plans.get(t)!);
}

/** A merger whose rows from an earlier SELL + BUY import Wealthfolio has, all with prices. */
const completeEarlier = (t: PlannedTransaction) => t.earlier?.every(
  (r) => r.existingId && (!r.activity.symbol?.trim() || r.activity.unitPrice !== undefined),
);

/**
 * The transactions' hand entries and statuses, after both of `planImport`'s passes have matched
 * theirs, so a day's bonus allotments in held funds count towards one entered for them all.
 */
function settle(planned: PlannedTransaction[], { existing, funds, timeZone, available, likely, pending }: Matching, availableBeforeHeld: Matching["available"]) {
  // Over any problem its pair's sides gave it: importing it again or deleting one side won't do.
  for (const t of pending) t.problem = FOREIGN_TRANSMISSION;
  // Activities rows of this import are matched with, and the row of each.
  const claims = new Map(planned.flatMap((t) => [...t.rows, ...(t.earlier ?? [])].flatMap((r) => (r.existingId ? [[r.existingId, t] as const] : []))));
  for (const t of planned) {
    if (transferOf(t.transaction) !== "transmission") continue;
    // Each side's, also when one side of a pair is in Wealthfolio already, so all are named at once.
    const trades = t.rows.flatMap((r) => (r.existingId ? [] : (earlierTrade(r.activity, existing, funds, timeZone) ?? [])));
    if (trades.length) t.problem = [t.problem, ...trades.map((trade) => savedAsTrade(trade, !!claims.get(trade.id)))].filter(Boolean).join(" ");
  }
  // #426: count a fund's pending bonus units by account and day, keeping the two passes' subtotals.
  const unheldAllotments = new Map<string, Dec>();
  const heldAllotments = new Map<string, Dec>();
  const allotment = (row: ActivityImport) => JSON.stringify([row.accountId, fundRef(row.symbol!, row.exchangeMic), day(row.date)]);
  for (const t of planned) {
    const [{ activity, existingId }] = t.rows;
    if (creditOf(t.transaction) !== "bonus" || existingId) continue;
    const allotted = t.transaction.held ? heldAllotments : unheldAllotments;
    const key = allotment(activity);
    allotted.set(key, add(allotted.get(key) ?? dec("0"), dec(String(activity.quantity))));
  }
  for (const t of planned) {
    // A gift or transmission entered by hand has the same units on the same day, as a transfer or a
    // trade. A segregated portfolio's credits of a day may have been entered as one, so any units
    // count. A bonus can be entered at no cost, by itself, or as a day's total across one or both passes.
    const credit = creditOf(t.transaction);
    const candidates = t.transaction.held ? available : availableBeforeHeld;
    const allotted = t.transaction.held ? heldAllotments : unheldAllotments;
    const otherAllotments = t.transaction.held ? unheldAllotments : heldAllotments;
    for (const r of t.rows) {
      if ((!credit && !r.activity.activityType.startsWith("TRANSFER_")) || !r.activity.symbol?.trim()) continue;
      if (credit && r.existingId) continue;
      const bonusQuantities: string[] = [];
      if (credit === "bonus") {
        const key = allotment(r.activity);
        const subtotal = allotted.get(key)!;
        const other = otherAllotments.get(key);
        bonusQuantities.push(amount(r.activity.quantity), format(subtotal));
        if (other) bonusQuantities.push(format(add(subtotal, other)));
      }
      const bonusLike = (a: ActivityDetails) => credit !== "bonus" ||
        bonusQuantities.includes(amount(a.quantity)) ||
        [a.unitPrice, a.amount, a.fee, a.tax].every((value) => !amount(value, true));
      // A UTC match reserved on another day must not hide this day's hand-entered row. An activity
      // with an ID from the add-on is an import of a statement row, not an entry by hand.
      const found = likely(r.activity, !!credit).filter((a) => !recordOf(a) && bonusLike(a) &&
        (candidates.get(activityIdentity(a, funds)!)?.includes(a.id) || day(a.date) !== day(r.activity.date)));
      if (found.length && !t.problem) {
        t.handEntry = handEntry(found, credit ?? transferOf(t.transaction));
        t.problem = handEnteredReason(t.handEntry);
      }
    }
  }
  // #1, #426, #435: Wealthfolio's import links the transfers it saves together, never one with a saved
  // transfer, so a gift or transmission is left out only when the import may send one it could link
  // with one of its transfers: a new transaction, or a possible duplicate the user may import anyway.
  // Both are left out, as either may not be the other's side. One Wealthfolio has, or one left out
  // here, as a possible hand entry say, keeps no other out.
  const open = planned.filter((t) => mayBeSent(t) && movesOf(t.transaction).length);
  const rivalled = open.flatMap((t) => {
    const rivals = open.filter((other) => other !== t && movesOf(t.transaction).some((a) => movesOf(other.transaction).some((b) => couldLink(a, b))));
    return rivals.length ? [[t, rivals] as const] : [];
  });
  for (const [t, rivals] of rivalled) t.problem = rivalReason(t.transaction, rivals.map((r) => r.transaction));
  for (const t of planned) t.status = statusOf(t);
}

/** A transaction's status, from its problem, its rows and what Wealthfolio has of them. */
function statusOf(t: PlannedTransaction): Status {
  const settled = t.rows.filter((r) => r.activity !== t.transaction.bank).every((r) => r.existingId);
  return t.problem || t.rows.some((r) => r.errors.length)
    ? "invalid"
    : settled || completeEarlier(t)
      ? "existing"
      : t.transaction.held
        ? "held"
        : t.rows.some((r) => r.existingId || r.flagged)
          ? "duplicate"
          : "new";
}

/**
 * Whether the import may send a transaction, before rival transfers are left out: a new one, or a
 * possible duplicate the user may import anyway, which a merger never is.
 */
function mayBeSent(t: PlannedTransaction) {
  const status = statusOf(t);
  return status === "new" || (status === "duplicate" && !t.transaction.arriving);
}

/** A transaction's transfers of units: a gift's or a transmission's, or both sides of one. Cash has no symbol. */
const movesOf = (t: MappedTransaction) =>
  rowsOfTransaction(t).filter((row) => (row.activityType === "TRANSFER_IN" || row.activityType === "TRANSFER_OUT") && !!row.symbol?.trim());

/**
 * Whether Wealthfolio's import could link two transfers of units if it saved both, as Wealthfolio
 * 3.13.1's `link_imported_transfer_pairs` does: a transfer in and a transfer out of two accounts, on
 * one day, in one currency, with one symbol, whatever the exchange, and one value. Symbols compare
 * trimmed and in any case, a blank currency becomes the account's, and a value rust_decimal can't
 * hold exactly may round to any other, so no link Wealthfolio could make is missed.
 */
export function couldLink(a: ActivityImport, b: ActivityImport) {
  const same = (x: string | undefined, y: string | undefined) => (x ?? "").trim().toUpperCase() === (y ?? "").trim().toUpperCase();
  if ([a.activityType, b.activityType].sort().join() !== "TRANSFER_IN,TRANSFER_OUT" || a.accountId === b.accountId) return false;
  if (linkDay(a.date) !== linkDay(b.date) || !a.symbol?.trim() || !same(a.symbol, b.symbol)) return false;
  if (a.currency?.trim() && b.currency?.trim() && !same(a.currency, b.currency)) return false;
  const [x, y] = [linkValue(a), linkValue(b)];
  if (!x || !y) return false;
  return x === "inexact" || y === "inexact" || cmp(x, y) === 0;
}

/** The day Wealthfolio's import links a transfer on: a date as written, at any time and offset; a `Date` by its UTC day, as it's sent. */
const linkDay = (date: ActivityImport["date"]) => (typeof date === "string" && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : day(date));

/**
 * The value Wealthfolio's import links a transfer by: its amount, or else units × price. Undefined
 * without one, or when it's zero, as such a transfer isn't linked; "inexact" when rust_decimal can't
 * hold it or its figures exactly.
 */
function linkValue(row: ActivityImport): Dec | "inexact" | undefined {
  const figure = (value: ActivityImport["amount"]) => (value === null || value === undefined || value === "" ? undefined : dec(String(value)));
  const total = figure(row.amount);
  const figures = total ? [total] : [figure(row.quantity), figure(row.unitPrice)];
  if (figures.some((f) => f === undefined)) return undefined;
  const value = total ?? mul(figures[0]!, figures[1]!);
  if (![...figures, value].every((f) => inRustDecimal(f!))) return "inexact";
  return isZero(value) ? undefined : value;
}

/**
 * #1, #426, #435: why a gift or transmission is left out when Wealthfolio's import could link one of
 * its transfers with one of `rivals`' the other way, which the import may send with it.
 */
function rivalReason(transaction: MappedTransaction, rivals: MappedTransaction[]) {
  const kind = transferOf(transaction);
  const kinds = new Set(rivals.map(transferOf));
  const alike = kinds.size === 1 && kinds.has(kind);
  const other = alike ? `another ${kind}` : kinds.size === 1 ? `a ${[...kinds][0]}` : "another transfer";
  const link = transaction.receiving
    ? `Wealthfolio's import could link a side of this ${kind} with ${other} the other way on this day, with the same symbol and value, that isn't its other side, so neither side is imported.`
    : `Wealthfolio's import could link this ${kind} with ${other} the other way on this day, with the same symbol and value, that may not be its other side, so it isn't imported.`;
  return `${link} Check ${alike ? `these ${kind}s` : "these transfers"} against the PDF, and enter by hand any that Wealthfolio doesn't have.`;
}

/** What `planSome` matches transactions with, shared by each call: what one matches, the next doesn't. */
interface Matching {
  existing: ActivityDetails[];
  checked: ActivityImport[];
  funds: FundRefs;
  timeZone: string;
  available: Map<string, string[]>;
  records: Map<string, string[]>;
  byId: ReadonlyMap<string, ActivityDetails>;
  groups: ReadonlySet<string>;
  likely: ReturnType<typeof giftEntries>;
  /** #426: transmissions whose row ID Wealthfolio has on a transfer of another fund. */
  pending: Set<PlannedTransaction>;
}

/** `planImport` for some of the mapping's transactions. */
function planSome(transactions: MappedTransaction[], { existing, checked, funds, timeZone, available, records, byId, groups, pending }: Matching) {
  let position = 0;
  const planned: PlannedTransaction[] = transactions.map((transaction) => {
    let tradeFound = false;
    // #426: a transmission's ID found on a transfer of another fund.
    let foreign = false;
    const moved = transferOf(transaction) === "transmission";
    // #426: a transmission with another fund's transfer under either side's ID, or a trade an earlier
    // version saved for either side, takes no activity by its values on either side, as another row of
    // the statement may be that activity's.
    const held = moved && [transaction.activity, transaction.receiving?.activity].some((leg) => {
      if (!leg?.symbol?.trim() || !leg.sourceRecordId) return false;
      const first = records.get(recordKey(leg.accountId, leg.sourceRecordId))?.[0];
      if (first) {
        const { assetId } = byId.get(first)!;
        return !assetId || funds.get(assetId) !== fundRef(leg.symbol, leg.exchangeMic);
      }
      return !!earlierTrade(leg, existing, funds, timeZone);
    });
    const plan = (activity: ActivityImport, settled = false): PlannedRow => {
      // A held transaction's rows aren't checked: it isn't imported as it is.
      const result = transaction.held ? undefined : checked[position++];
      // A fund account's cash may have come in under the other type, from a v1 import or before a
      // bank account was chosen; the bank's side never does: its deposits and withdrawals are the
      // bank's own rows.
      const keys = activity === transaction.cash ? cashIdentities(activity) : [{ key: rowIdentity(activity), type: undefined }];
      const found = settled || !activity.sourceRecordId ? undefined : records.get(recordKey(activity.accountId, activity.sourceRecordId))?.shift();
      // #426: a transmission's ID on a transfer of another fund isn't this transmission.
      const saved = found && byId.get(found)!;
      const elsewhere = moved && !!saved && !!activity.symbol?.trim() &&
        (!saved.assetId || funds.get(saved.assetId) !== fundRef(activity.symbol, activity.exchangeMic));
      if (elsewhere) foreign = true;
      const recorded = elsewhere ? undefined : found;
      const recordedType = recorded && byId.get(recorded)!.activityType;
      const deferCash = activity === transaction.cash && !tradeFound;
      const match = recorded || settled || deferCash || held ? undefined : keys.find(({ key }) => available.get(key)?.length);
      // Keep untouched imported dates; gifts, transmissions, segregated credits and bonus allotments entered or edited in the form must match their engine day.
      const ids = match && available.get(match.key)!;
      const at = ids?.findIndex((id) => !activity.symbol?.trim() ||
        (!activity.activityType.startsWith("TRANSFER_") && !creditOf(transaction)) ||
        giftDay(byId.get(id)!, timeZone) === day(activity.date)) ?? -1;
      const row: PlannedRow = {
        activity,
        errors: messages(result?.errors),
        warnings: messages(result?.warnings, "_duplicate"),
        existingId: recorded ?? (at < 0 ? undefined : ids!.splice(at, 1)[0]),
        existingType: recordedType ? (recordedType === activity.activityType ? undefined : recordedType) : match?.type,
        flagged: !!(result?.duplicateOfId || result?.duplicateOfLineNumber),
        ...(result?.duplicateOfId && { duplicateOfId: result.duplicateOfId }),
        ...(result?.duplicateOfLineNumber !== undefined && { duplicateOfLineNumber: result.duplicateOfLineNumber }),
      };
      if (!result) {
        if (!transaction.held) row.errors.push("Wealthfolio didn't check this row.");
      } else if (!result.isValid && row.errors.length === 0) row.errors.push("Wealthfolio can't import this row.");
      return row;
    };
    const rows = [plan(transaction.activity)];
    tradeFound = !!rows[0].existingId;
    if (transaction.cash) rows.push(plan(transaction.cash));
    if (transaction.arriving) rows.push(plan(transaction.arriving.activity));
    if (transaction.receiving) rows.push(plan(transaction.receiving.activity));
    // Wealthfolio has the transaction when it has the trade and the fund account's cash, whatever
    // the bank account shows, or both rows of a conversion or of a gift between two folios.
    const settled = rows.every((r) => r.existingId);
    if (transaction.bank) rows.push(plan(transaction.bank, settled));
    const t: PlannedTransaction = { transaction, rows, status: "new" };
    if (foreign) pending.add(t);
    return t;
  });

  // Reserve current trades and their cash before looking for earlier SELL + BUY imports.
  const mergers = planned.filter((t) => t.transaction.arriving && !t.rows.every((r) => r.existingId));
  for (const t of mergers) {
    if (t.rows.some((r) => r.existingId) || groups.has(t.transaction.activity.sourceGroupId!)) {
      t.problem = CHANGED_CONVERSION;
    } else if (t.transaction.earlier) {
      t.earlier = t.transaction.earlier.map((activity) => ({ activity, errors: [], warnings: [], flagged: false }));
    }
  }
  const takeAvailable = (row: PlannedRow) => {
    // A row found by its ID keeps that activity.
    if (row.existingId) return;
    const keys = cashIdentities(row.activity);
    const match = keys.find(({ key }) => available.get(key)?.length);
    row.existingId = match && available.get(match.key)!.shift();
    row.existingType = match?.type;
  };
  // Match every merger's trades before cash: an unrelated merger can have equal cash rows.
  for (const t of mergers) {
    for (const r of t.earlier ?? []) if (r.activity.symbol?.trim() && r.activity.unitPrice !== undefined) takeAvailable(r);
  }
  for (const t of mergers) {
    for (const r of t.earlier ?? []) {
      if (!r.activity.symbol?.trim() || r.activity.unitPrice !== undefined) continue;
      // Without a printed amount or NAV, a matching earlier trade is enough to block a second import.
      const match = existing.find((a) => {
        const key = activityIdentity(a, funds);
        return key !== undefined && available.get(key)?.includes(a.id) &&
          activityIdentity({ ...a, unitPrice: null, amount: null }, funds) === rowIdentity(r.activity);
      });
      if (match) {
        r.existingId = match.id;
        const ids = available.get(activityIdentity(match, funds)!)!;
        ids.splice(ids.indexOf(match.id), 1);
      }
    }
  }
  // Trades already found get their cash first, ahead of any cash-only matches.
  const withTrades = new Set(mergers.filter((t) => t.earlier?.some((r) => r.existingId)));
  for (const t of withTrades) {
    for (const r of t.earlier!) if (!r.activity.symbol?.trim()) takeAvailable(r);
  }
  // Cash without a matched trade can belong to several mergers; block them without reserving it.
  for (const t of mergers) {
    for (const r of t.earlier ?? []) {
      if (r.activity.symbol?.trim() || r.existingId) continue;
      // Without the old amount, any remaining cash on this day may belong to the earlier import.
      const match = existing.find((a) => {
        const key = activityIdentity(a, funds);
        return key !== undefined && available.get(key)?.includes(a.id) && a.amount && dec(a.amount).n > 0n &&
          cashIdentities({ ...r.activity, amount: r.activity.amount ?? a.amount }).some((candidate) => candidate.key === key);
      });
      if (match) t.problem = t.earlier!.some((r) => r.activity.symbol?.trim() && r.activity.unitPrice === undefined)
        ? UNCERTAIN_EARLIER : PART_OF_EARLIER;
    }
  }
  for (const t of planned) {
    if (t.transaction.cash && !t.rows[0].existingId) takeAvailable(t.rows[1]);
    // Sent alone, one side of a gift or transmission between two folios would be a transfer with no other side.
    if (t.transaction.receiving && t.rows.some((r) => r.existingId) && !t.rows.every((r) => r.existingId)) {
      // A side linked with a transfer elsewhere takes that transfer with it when deleted. Its other
      // side may be in an archived account, which Wealthfolio hides from add-ons, or deleted, so
      // the warning is conditional.
      const linked = t.rows.some((r) => r.existingId && groupOf(byId.get(r.existingId)!));
      t.problem = linked ? `${partOfGift(transferOf(t.transaction))} ${LINKED_SIDE}` : partOfGift(transferOf(t.transaction));
    }
  }
  for (const t of planned) {
    const { receiving } = t.transaction;
    // Both sides of a gift or transmission between two folios count as imported once Wealthfolio has linked them.
    if (receiving && t.rows.every((r) => r.existingId)) {
      const [out, into] = t.rows.map((r) => byId.get(r.existingId!)!);
      if (!groupOf(out) || groupOf(out) !== groupOf(into)) t.problem = unlinkedGift(transferOf(t.transaction));
    }
  }
  for (const t of mergers) {
    const earlier = t.earlier;
    if (!earlier) continue;
    if (!withTrades.has(t)) {
      for (const r of earlier) if (!r.activity.symbol?.trim()) takeAvailable(r);
    }
    if (earlier.some((r) => r.existingId) && !completeEarlier(t)) {
      const uncertain = earlier.some((r) => r.activity.symbol?.trim() && r.activity.unitPrice === undefined);
      t.problem = uncertain ? UNCERTAIN_EARLIER : PART_OF_EARLIER;
      // An incomplete legacy merger must not hide a possible earlier gift entry.
      for (const r of earlier) {
        if (!r.existingId || !r.activity.symbol?.trim()) continue;
        const a = byId.get(r.existingId)!;
        available.get(activityIdentity(a, funds)!)!.push(a.id);
      }
    }
  }
  return planned;
}

/**
 * #426: a transmission's ID names it by its folio, day, units and NAV, and its place among equal ones,
 * so a transfer of another fund with it can be this one imported before its fund was confirmed as
 * another, or an equal transmission of another fund that this statement doesn't list.
 */
const FOREIGN_TRANSMISSION =
  "Wealthfolio has a transfer of another fund saved with this transmission's row ID, perhaps this one imported before you confirmed another fund for it, or an equal transmission of another fund on this day, so it isn't imported. Check this day's transfers in Wealthfolio against the PDF and correct them by hand.";
const CHANGED_CONVERSION =
  "Wealthfolio has this conversion from an earlier import, changed since, so it isn't imported again. To import it as the statement has it, delete the conversion in Wealthfolio (deleting either row deletes both) and read the statement again.";
const PART_OF_EARLIER =
  "Wealthfolio has part of this merger from an earlier import, which recorded it as a sale and a purchase with a withdrawal and a deposit, so it isn't imported as a conversion. Correct that import, then read the statement again: delete what's left of it to import the merger as a conversion, or add the missing rows to keep it as a sale and a purchase.";

const UNCERTAIN_EARLIER =
  "Wealthfolio has rows that may belong to an earlier import of this merger, but this statement lacks the amount or NAV needed to check the earlier import, so the merger isn't imported again. Check the sale, purchase and their cash in Wealthfolio. To replace them with a conversion, delete those rows and read the statement again.";
/** Wealthfolio deletes both sides of a linked transfer. */
const LINKED_SIDE =
  "That side has a transfer link: if it's still linked with a transfer in another account, archived ones included, Wealthfolio deletes both sides, so check that one first, and unlink the two if it must be kept.";
const partOfGift = (kind: "gift" | "transmission") =>
  `Wealthfolio has one side of this ${kind} from an earlier import but not the other, so neither is imported: Wealthfolio links the two only when they're imported together. To import the ${kind}, delete that side in Wealthfolio and read the statement again.`;
const unlinkedGift = (kind: "gift" | "transmission") =>
  `Wealthfolio has both sides of this ${kind}, but they aren't linked to each other, so the receiving account doesn't have the ${kind === "gift" ? "giver's" : "previous holder's"} costs and purchase dates. Link the two transfers in Wealthfolio, or delete both and read the statement again.`;
/** #426: a transfer of units the add-on imports, as its messages name it: a transmission, or else a gift. */
const transferOf = ({ rows: [row] }: MappedTransaction) =>
  row?.type === "TRANSMISSION_IN" || row?.type === "TRANSMISSION_OUT" ? "transmission" as const : "gift" as const;
/**
 * Units credited without a payment, imported as a purchase at ₹0: a segregated portfolio's credit
 * or a bonus allotment. Earlier versions left both out, so they may have been entered by hand.
 */
const creditOf = ({ rows: [row] }: MappedTransaction): "credit" | "bonus" | undefined =>
  row?.type === "SEGREGATION" ? "credit" : row?.type === "BONUS" ? "bonus" : undefined;

const handEntry = (found: ActivityDetails[], kind: HandEntry["kind"]): HandEntry => ({
  kind,
  ids: found.map((a) => a.id),
  names: found.map((a) => {
    const type = { BUY: "purchase", SELL: "sale", TRANSFER_IN: "transfer in", TRANSFER_OUT: "transfer out" }[a.activityType as string];
    const what = kind !== "gift" && kind !== "transmission" ? `${a.quantity ? `${quantity("unit", amount(a.quantity))} of ` : ""}this fund` : "these units";
    // A price per unit, with all its decimals, as the statement's NAVs are written.
    const price = a.unitPrice ? ` at ₹${grouped(amount(a.unitPrice))} a unit` : "";
    return `a ${type} of ${what}${price}${a.comment?.trim() ? ` ("${a.comment.trim()}")` : ""}`;
  }).join(" and "),
});

/** Why `count` statement transactions are left out for the same activities, perhaps entered by hand. */
export function handEnteredReason({ kind, ids, names }: HandEntry, count = 1) {
  const noun = kind === "bonus" ? "allotment" : kind;
  const subject = count > 1 ? `these ${noun}s` : `this ${noun}`;
  const [one, many] = {
    credit: ["credit of segregated units", "credits of segregated units"],
    gift: ["gift", "gifts"],
    bonus: ["bonus allotment", "bonus allotments"],
    transmission: ["transmission", "transmissions"],
  }[kind];
  const outcome = count > 1 ? `these ${count} ${many} aren't imported` : `this ${one} isn't imported`;
  const action = ids.length > 1
    ? "keep the activities, or delete them and any cash that came with them and read the statement again"
    : "keep the activity, or delete it and any cash that came with it and read the statement again";
  return `Wealthfolio has ${names} on this day, perhaps entered by hand, so ${outcome}. If that's how ${subject} ${count > 1 ? "were" : "was"} entered, ${action} to import ${subject} from the statement.`;
}

/** What the add-on saved with an activity it imported, from version 3.0.0 on. */
function addonMetadata(a: ActivityDetails) {
  const addons = (a.metadata as { addons?: Record<string, unknown> } | undefined)?.addons;
  return addons?.["cas-importer"] as { folio?: unknown; description?: unknown } | undefined;
}

/**
 * #426: the purchase or sale that releases up to 3.4.1 may have imported for a transmission's
 * `activity`, which casparser 1.4.1 read as a trade: one the add-on imported into its account, of its
 * fund, units, day and price (its NAV, when both have one and the user hasn't edited the trade), from
 * a row of its folio whose description names transmission. Its row ID can
 * differ from the one `mapStatement` looks for, as when this statement prints the row's amount and
 * that one didn't.
 */
function earlierTrade(activity: ActivityImport, existing: ActivityDetails[], funds: FundRefs, timeZone: string) {
  const type = activity.activityType === "TRANSFER_IN" ? "BUY" : activity.activityType === "TRANSFER_OUT" ? "SELL" : undefined;
  if (!type || !activity.symbol?.trim()) return undefined;
  const fund = fundRef(activity.symbol, activity.exchangeMic);
  // Statements print a folio's number with or without spaces around its check digits.
  const folioKey = (folio: unknown) => (typeof folio === "string" ? folio.replace(/\s+/g, "") : undefined);
  const folio = folioKey((activity.metadata as { folio?: string } | undefined)?.folio);
  const price = amount(activity.unitPrice, true);
  return existing.find((a) => {
    const saved = addonMetadata(a);
    const paid = amount(a.unitPrice, true);
    return a.accountId === activity.accountId && a.activityType === type && !!a.assetId && funds.get(a.assetId) === fund &&
      entryDays(a, timeZone).includes(day(activity.date)) && amount(a.quantity) === amount(activity.quantity) &&
      // A price the user edited since says nothing about the row.
      (!price || !paid || price === paid || !!a.isUserModified) &&
      !!recordOf(a) && !!folio && folioKey(saved?.folio) === folio && typeof saved?.description === "string" && /transmission/i.test(saved.description);
  });
}

/** `MappingInput.savedTrade`: whether `earlierTrade` finds a trade saved from a transmission's row. */
export const transmissionTrades = (existing: ActivityDetails[], funds: FundRefs, timeZone: string) =>
  (activity: ActivityImport) => !!earlierTrade(activity, existing, funds, timeZone);

/**
 * Why a transmission isn't imported when `earlierTrade` found the trade an earlier import saved for it.
 * When another row of this import is `claimed` by it, by its row ID, the IDs of the folio's day have
 * shifted, as when this statement prints the transmission's amount otherwise. That row's own saved
 * rows then carry another ID, so deleting the trade would import that row again.
 */
function savedAsTrade(trade: ActivityDetails, claimed: boolean) {
  const as = trade.activityType === "BUY" ? "purchase" : "sale";
  const found = `Wealthfolio has ${handEntry([trade], "transmission").names} on this day, which an earlier import saved from this transmission's row, as releases up to 3.4.1 read it as a ${as}, so it isn't imported.`;
  if (claimed) {
    return `${found} Another row of this statement is matched with that ${as} by its row ID, as the row IDs of this folio's day changed, so the add-on can't tell which saved rows belong to which row, and deleting that ${as} would import the other row again. Check the PDF and this day's activities in Wealthfolio, and correct them by hand if they differ.`;
  }
  return `${found} Check the PDF, then delete that ${as} and its cash only after confirming the fund and checking that those rows came from this row, and read the statement again: unless something else keeps it out, Review then offers the transmission for import as a transfer. ${REVERSAL_CASH_NOTE}`;
}

/** Form edits preserve CSV origin but can change its date; untouched imports keep their UTC day. */
const giftDay = (a: ActivityDetails, timeZone: string) =>
  a.sourceSystem === "CSV" && !a.isUserModified ? day(a.date) : localDay(a.date, timeZone);

/**
 * Activities that may be a gift's row entered another way: in its account and fund, on its day,
 * with its units (any units with `anyUnits`, for a segregated portfolio's credits, which may have
 * been entered as one), as a transfer or a trade in the same direction. Each is on its `entryDays`
 * in `timeZone`, from `engineTimeZone`.
 */
export function giftEntries(existing: ActivityDetails[], funds: FundRefs, timeZone: string) {
  return (row: ActivityImport, anyUnits = false) => {
    const types = row.activityType === "TRANSFER_IN" || row.activityType === "BUY" ? ["TRANSFER_IN", "BUY"] : ["TRANSFER_OUT", "SELL"];
    const fund = fundRef(row.symbol!, row.exchangeMic);
    const on = day(row.date);
    return existing.filter((a) =>
      a.accountId === row.accountId && types.includes(a.activityType) && !!a.assetId && funds.get(a.assetId) === fund &&
      entryDays(a, timeZone).includes(on) &&
      (anyUnits || amount(a.quantity) === amount(row.quantity)));
  };
}

/**
 * New transactions, plus the duplicates the user chose to import anyway. All rows of a transaction
 * or none, except that a transaction whose bank row the user chose to reuse sends only its trade:
 * `linkBankRow` adds its cash afterwards. A conversion is never forced: a copy would join the
 * group Wealthfolio has, and Wealthfolio refuses a third row in a group.
 */
export function importRows(
  plan: PlannedTransaction[],
  importAnyway: (t: PlannedTransaction) => boolean,
  reuseBankRow: (t: PlannedTransaction) => boolean = () => false,
) {
  return plan.flatMap((t) => {
    if (t.transaction.held) return [];
    const rows = t.transaction.bank && reuseBankRow(t) ? t.rows.filter((r) => r.activity === t.transaction.activity) : t.rows;
    switch (t.status) {
      case "new":
        return rows.map((r) => r.activity);
      case "invalid":
      case "held":
        return [];
      case "existing":
      case "duplicate":
        if (t.transaction.arriving || !importAnyway(t)) return [];
        return rows.map((r) => ({ ...r.activity, forceImport: true }));
    }
  });
}

/**
 * Whether Wealthfolio's check of `rows`, the rows of `t` an import sent, finds it has all or part of
 * the transaction that it didn't have when `t` was planned: a row it calls a duplicate of an activity
 * it has, or, for a row imported anyway, of another activity than the plan saw, since a copy saved
 * meanwhile can't otherwise be told from the activity the user chose to import it beside.
 */
export function savedSincePlanned(t: PlannedTransaction, rows: ActivityImport[], answers: (ActivityImport | undefined)[]) {
  return rows.some((row, i) => {
    const id = answers[i]?.duplicateOfId;
    if (!id) return false;
    const seen = t.rows.find((r) => r.activity.lineNumber === row.lineNumber);
    return !row.forceImport || (id !== seen?.existingId && id !== seen?.duplicateOfId);
  });
}

/** How many days before or after a transaction the bank's side of it may be. */
export const BANK_DAYS = 7;
const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/**
 * A bank entry's day, for a transaction: of its `entryDays` in `timeZone`, from `engineTimeZone`, the
 * one closer to the transaction's bank row.
 */
export function bankDay(entry: Pick<ActivityDetails, "date" | "sourceSystem" | "isUserModified">, t: PlannedTransaction, timeZone: string) {
  const on = String(t.transaction.bank!.date);
  return entryDays(entry, timeZone).reduce((best, d) => (days(d, on) < days(best, on) ? d : best));
}

/**
 * Whether a bank entry read again is on another day than before: its date was changed, not only
 * what else changed in it, such as being marked as edited when it was changed into a transfer.
 */
export const movedDay = (before: ActivityDetails, after: ActivityDetails, t: PlannedTransaction, timeZone: string) =>
  new Date(after.date).getTime() !== new Date(before.date).getTime() && bankDay(after, t, timeZone) !== bankDay(before, t, timeZone);

/**
 * The amounts, to the paisa, a transaction's bank side can have in the bank's own record: the
 * transfer's, or the statement's printed amount with or without its charges, whichever way the
 * statement prints it.
 */
export function bankAmounts({ transaction: { bank, rows } }: PlannedTransaction) {
  const paid = bank!.activityType === "TRANSFER_OUT";
  const printed = abs(dec(rows[0].amount ?? "0"));
  const charges = rows.slice(1).reduce((total, charge) => add(total, dec(charge.amount ?? "0")), dec("0"));
  return new Set([String(bank!.amount), format(printed), format(paid ? add(printed, charges) : add(printed, neg(charges)))].map(PAISA));
}

/** An amount to the paisa, without its sign. */
export const PAISA = (value: string) => format(div(abs(dec(value)), dec("1"), 2));

/**
 * Rows in the bank account that may be a new transaction's bank side, already in Wealthfolio: cash
 * moving the same way, within `BANK_DAYS`, to the paisa of the transaction's cash, or of its printed
 * amount with or without its charges, whichever way the statement prints it. Each entry is on its
 * `bankDay` in `timeZone`. A bank import usually records them as deposits and withdrawals. Transfers
 * already linked can't be reused; the caller finds which those are.
 */
export function bankCandidates(t: PlannedTransaction, existing: ActivityDetails[], timeZone: string) {
  const { bank } = t.transaction;
  if (!bank || t.status === "existing" || t.status === "invalid" || t.status === "held") return [];
  const paid = bank.activityType === "TRANSFER_OUT";
  const types: string[] = paid ? ["WITHDRAWAL", "TRANSFER_OUT"] : ["DEPOSIT", "TRANSFER_IN"];
  const amounts = bankAmounts(t);
  return existing.filter(
    (a) =>
      a.accountId === bank.accountId &&
      a.status === "POSTED" &&
      types.includes(a.activityType) &&
      !a.assetSymbol?.trim() &&
      a.currency === bank.currency &&
      a.amount !== null &&
      amounts.has(PAISA(a.amount)) &&
      days(bankDay(a, t, timeZone), String(bank.date)) <= BANK_DAYS,
  );
}

/**
 * For each new transaction, the bank row to offer reusing: closest days first, each on its `bankDay`
 * in `timeZone`, and each row offered once.
 */
export function bankMatches(plan: PlannedTransaction[], existing: ActivityDetails[], linked: ReadonlySet<string>, timeZone: string) {
  const options = plan.flatMap((t, index) =>
    bankCandidates(t, existing, timeZone)
      .filter((a) => !linked.has(a.id))
      .map((activity) => {
        const on = bankDay(activity, t, timeZone);
        return { t, index, activity, on, apart: days(on, String(t.transaction.bank!.date)) };
      }),
  );
  options.sort((a, b) => a.apart - b.apart || a.index - b.index || a.on.localeCompare(b.on));
  const matches = new Map<PlannedTransaction, ActivityDetails>();
  const used = new Set<string>();
  for (const { t, activity } of options) {
    if (matches.has(t) || used.has(activity.id)) continue;
    matches.set(t, activity);
    used.add(activity.id);
  }
  return matches;
}

type LinkApi = Pick<AddonContext["api"]["activities"], "create" | "update" | "linkTransfer">;

/**
 * The step of using a bank entry that failed: the trade wasn't imported, the fund account's transfer
 * wasn't added, Wealthfolio refused that transfer as one it already has, the bank's entry wasn't
 * changed into a transfer, or the two weren't linked.
 */
export type LinkStage = "trade" | "transfer" | "exists" | "convert" | "link";

/** What an earlier try at using a bank entry did, for a retry to go on from. */
export interface LinkProgress {
  /** The fund account's transfer it added. */
  fundId?: string;
  /** It changed the bank's entry into a transfer. */
  converted?: boolean;
  /** A fresh read confirmed the two transfers are already linked. */
  linked?: boolean;
}

/**
 * After the import sent a transaction's trade, records its cash against the bank row the user chose
 * to reuse: adds the fund account's transfer, changes a bank deposit or withdrawal into the
 * matching transfer, and links the two. Returns what went wrong, if anything, at which step, and
 * what it did: the transfer added, and whether the bank row was changed into a transfer and linked.
 * `from` is what an earlier try did, so a retry only does what's left. A failure names the row's
 * `bankDay` in `timeZone`.
 */
export async function linkBankRow(
  activities: LinkApi,
  t: PlannedTransaction,
  bankRow: ActivityDetails,
  timeZone: string,
  from: LinkProgress = {},
): Promise<{ error?: string; stage?: LinkStage } & LinkProgress & { converted: boolean; linked: boolean }> {
  if (from.linked) return { fundId: from.fundId, converted: !!from.converted, linked: true };
  const cash = t.transaction.cash!;
  const type = t.transaction.bank!.activityType;
  const when = `on ${bankDay(bankRow, t, timeZone)}`;
  let fundId = from.fundId;
  if (!fundId) {
    try {
      // create bypasses the import bridge, so namespace the fields here. ActivityCreate omits
      // sourceRecordId and idempotencyKey, but Wealthfolio keeps both.
      const sourceRecordId = `${RECORD_PREFIX}${cash.sourceRecordId}`;
      const transfer = {
        accountId: cash.accountId,
        activityType: cash.activityType,
        activityDate: String(cash.date),
        amount: cash.amount,
        currency: cash.currency,
        sourceRecordId,
        metadata: { addons: { "cas-importer": cash.metadata } },
        // Keep retries from duplicating this bank row's cash, including copies made with "Import anyway".
        idempotencyKey: `cas-importer-bank:${bankRow.id}`,
      };
      ({ id: fundId } = await activities.create(transfer));
    } catch (e) {
      // Another transfer has this bank row's key, maybe from a try whose answer was lost. Whether it
      // still matches this cash isn't known, so nothing more is added, changed or linked.
      if (isDuplicateActivity(e)) {
        return {
          error: `Wealthfolio refused the fund account's transfer as a duplicate: ${errorSentence(e)} It may already have one for the bank's row ${when}: check the transfers and link the two in Wealthfolio.`,
          stage: "exists",
          converted: false,
          linked: false,
        };
      }
      return {
        error: `Couldn't add the fund account's transfer: ${errorSentence(e)} The trade is in Wealthfolio without its cash.`,
        stage: "transfer",
        converted: false,
        linked: false,
      };
    }
  }
  // A retry goes on from the step that failed: the bank's row changed by an earlier try stays so.
  const converted = !!from.converted || bankRow.activityType !== type;
  if (converted && !from.converted) {
    try {
      // Fields left out keep their values.
      await activities.update({
        id: bankRow.id,
        accountId: bankRow.accountId,
        activityType: type,
        activityDate: bankRow.date,
        currency: bankRow.currency,
        comment: bankRow.comment ?? null,
      });
    } catch (e) {
      return {
        error: `Added the fund account's transfer, but couldn't change the bank's row ${when} into a transfer: ${errorSentence(e)} Change it and link the two in Wealthfolio.`,
        stage: "convert",
        fundId,
        converted: false,
        linked: false,
      };
    }
  }
  try {
    await activities.linkTransfer(bankRow.id, fundId);
  } catch (e) {
    return {
      error: `Added the fund account's transfer, but couldn't link it with the bank's row ${when}: ${errorSentence(e)} Link the two in Wealthfolio.`,
      stage: "link",
      fundId,
      converted,
      linked: false,
    };
  }
  return { fundId, converted, linked: true };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** casparser's statement dates, `01-Apr-2023` (or `01-04-2023` and `01/04/2023` from NSDL/CDSL), as `2023-04-01`. */
export function statementDay(date: string) {
  const match = /^(\d{2})[-/]([A-Za-z]{3}|\d{2})[-/](\d{4})$/.exec(date);
  const month =
    match &&
    (/^\d+$/.test(match[2])
      ? Number(match[2]) - 1
      : MONTHS.indexOf(match[2][0].toUpperCase() + match[2].slice(1).toLowerCase()));
  if (!match || month === null || month < 0 || month > 11) throw new Error(`Not a statement date: ${date}`);
  return `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1]}`;
}

/**
 * Posted units of activities whose `localDay` in `timeZone` is within `range`, or unknown when the
 * history needs Wealthfolio's portfolio engine.
 */
export function unitsHeld(
  activities: ActivityDetails[],
  accountId: string,
  asset: Pick<FundAsset, "symbol" | "exchangeMic">,
  funds: FundRefs,
  range: (day: string) => boolean,
  timeZone: string,
) {
  return countUnits(activitiesOf(activities, accountId, asset, funds), range, timeZone);
}

/** The activities of one asset in one account. */
function activitiesOf(activities: ActivityDetails[], accountId: string, asset: Pick<FundAsset, "symbol" | "exchangeMic">, funds: FundRefs) {
  const ref = fundRef(asset.symbol, asset.exchangeMic);
  return activities.filter((a) => a.accountId === accountId && a.assetId && funds.get(a.assetId) === ref);
}

/** A split or an option expiry: Wealthfolio's portfolio engine counts units across it, the add-on can't. */
const uncountable = (a: ActivityDetails) => a.activityType === "SPLIT" || (a.activityType === "ADJUSTMENT" && a.subtype === "OPTION_EXPIRY");

/** `unitsHeld` for activities already narrowed to one asset in one account. */
export function countUnits(activities: ActivityDetails[], range: (day: string) => boolean, timeZone: string) {
  let units = dec("0");
  for (const a of activities) {
    if (a.status !== "POSTED" || !range(localDay(a.date, timeZone))) continue;
    if (uncountable(a)) return undefined;
    if (!a.quantity) continue;
    const q = abs(dec(a.quantity));
    const type = a.activityType as string;
    const conversion = type === "ADJUSTMENT" ? conversionSide(a.subtype) : undefined;
    if (
      type === "BUY" || type === "TRANSFER_IN" || conversion === "CONVERSION_IN" ||
      (type === "DIVIDEND" && (a.subtype === "DRIP" || a.subtype === "DIVIDEND_IN_KIND")) ||
      (type === "INTEREST" && a.subtype === "STAKING_REWARD")
    ) units = add(units, q);
    else if (type === "SELL" || type === "TRANSFER_OUT" || conversion === "CONVERSION_OUT") units = add(units, neg(q));
  }
  return units;
}

export interface FundUnits {
  accountId: string;
  asset: FundAsset;
  schemes: CasScheme[];
  /** The statement's units, summed over the folios that hold the fund in this account. */
  statement: Dec;
  /** Wealthfolio's, when the account's activity history is sufficient to count them. */
  held: Dec | undefined;
  /**
   * For opening units that can't be counted: the posted splits and option expiries before the
   * statement that keep them from being counted, by day.
   */
  uncounted?: { day: string; kind: "split" | "option expiry" }[];
}

type Target = (folio: CasFolio, scheme: CasScheme) => { accountId: string; asset: FundAsset } | undefined;

function byFund(data: CasData, target: Target) {
  const funds = new Map<string, { accountId: string; asset: FundAsset; schemes: CasScheme[] }>();
  for (const folio of data.folios) {
    for (const scheme of folio.schemes) {
      const t = target(folio, scheme);
      if (!t) continue;
      const key = `${t.accountId}|${fundRef(t.asset.symbol, t.asset.exchangeMic)}`;
      const fund = funds.get(key) ?? { ...t, schemes: [] };
      fund.schemes.push(scheme);
      funds.set(key, fund);
    }
  }
  return [...funds.values()];
}

const sum = (values: string[]) => values.reduce((total, v) => add(total, dec(v)), dec("0"));

/** Opening units against what Wealthfolio holds before the statement starts. */
export function openingUnits(
  data: CasData,
  target: Target,
  activities: ActivityDetails[],
  funds: FundRefs,
  timeZone: string,
): FundUnits[] {
  const from = statementDay(data.statement_period.from);
  const before = (day: string) => day < from;
  return byFund(data, target).map((f) => {
    const own = activitiesOf(activities, f.accountId, f.asset, funds);
    const held = countUnits(own, before, timeZone);
    const statement = sum(f.schemes.map((s) => s.open));
    if (held !== undefined) return { ...f, statement, held };
    const uncounted = own
      .filter((a) => a.status === "POSTED" && uncountable(a) && before(localDay(a.date, timeZone)))
      .map((a) => ({ day: localDay(a.date, timeZone), kind: a.activityType === "SPLIT" ? ("split" as const) : ("option expiry" as const) }))
      .sort((a, b) => a.day.localeCompare(b.day));
    return { ...f, statement, held, uncounted };
  });
}

/** Closing units against what Wealthfolio holds at the statement's end. */
export function closingUnits(
  data: CasData,
  target: Target,
  activities: ActivityDetails[],
  funds: FundRefs,
  timeZone: string,
): FundUnits[] {
  const to = statementDay(data.statement_period.to);
  return byFund(data, target).map((f) => ({
    ...f,
    statement: sum(f.schemes.map((s) => s.close)),
    held: unitsHeld(activities, f.accountId, f.asset, funds, (d) => d <= to, timeZone),
  }));
}

export const sameUnits = (f: Pick<FundUnits, "statement" | "held">) => f.held !== undefined && cmp(f.statement, f.held) === 0;
