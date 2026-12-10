import type { Account, ActivityDetails, ActivityImport } from "@wealthfolio/addon-sdk";
import { isProposed } from "../lib/new-accounts.ts";
import { type AccountPlan, asked, changesNothing, type Choices, replacesSnapshot, snapshotOf, undecided } from "./holdings.ts";
import { couldLink, type PlannedTransaction } from "./plan.ts";

// Last checks of what an import or a holdings save is about to write, against what the review
// approved. Wealthfolio checks each activity row, but not whether a batch contradicts itself or the
// review. A failed check is a bug in the add-on's plan, not something Wealthfolio refused: that
// attempt writes nothing more, and the screen asks the user to report it. Each rule's words go to
// the log, without the statement's details.

/** A contradiction in what the add-on was about to write. Its message names the rule it broke. */
export class PlanBug extends Error {
  constructor(rule: string) {
    super(rule);
    this.name = "PlanBug";
  }
}

/** What the screen says when a check fails. */
export const PLAN_BUG = "The add-on found a bug in the import plan and stopped. Please report this issue.";

function bug(rule: string): never {
  throw new PlanBug(rule);
}

const nonemptyId = (id: unknown): id is string => typeof id === "string" && id.trim() !== "";
/** Whether a value is a real account's ID: a nonempty string that isn't a proposed account's. */
const realId = (id: unknown): id is string => nonemptyId(id) && !isProposed(id);

/**
 * The ID of an account `accounts.create` returned for a proposal, checked before it's recorded or
 * used: a real, nonempty ID that no account the review knows has (`known`), including the accounts
 * it created for other proposals.
 */
export function createdId(account: Pick<Account, "id"> | null | undefined, known: Iterable<string>) {
  const id: unknown = account?.id;
  if (!realId(id)) bug("Wealthfolio returned no real ID for a new account.");
  if (new Set(known).has(id)) bug("Wealthfolio returned a new account with the ID of an account the review already has.");
  return id;
}

/** An activity row's account and the statement row's ID it carries, as `planImport` matches rows by account. */
const recordOf = (row: ActivityImport) => JSON.stringify([row.accountId, row.sourceRecordId]);

/**
 * Rejects a batch with rows that can't be told apart: two with one line number, by which
 * Wealthfolio's answer is read, or two of one account with one statement row ID, by which later
 * imports find them. Rows with equal values and their own IDs are fine. `resolved` rows are those
 * sent to `activities.import`: no row may still name a new account by its proposed ID.
 */
export function checkRows(rows: readonly ActivityImport[], resolved = false) {
  const lines = new Set<number>();
  const records = new Set<string>();
  for (const row of rows) {
    const line = row.lineNumber;
    if (typeof line !== "number" || !Number.isInteger(line)) bug("A row has no line number.");
    if (lines.has(line)) bug(`Line ${line} is in the batch twice.`);
    lines.add(line);
    if (!nonemptyId(row.accountId) || !nonemptyId(row.sourceRecordId)) bug(`Line ${line} has no account or no statement row ID.`);
    const record = recordOf(row);
    if (records.has(record)) bug(`Line ${line} has another row's account and statement row ID.`);
    records.add(record);
    if (resolved && isProposed(row.accountId)) bug(`Line ${line} names a new account that wasn't created.`);
  }
}

/** What the review approved for a transaction it imports. */
export interface Approved {
  /** It's a possible duplicate the user chose to import anyway. */
  importAnyway: boolean;
  /** The ID of the bank entry chosen for its cash: only its trade is imported, then linked to that entry. */
  entryId?: string;
}

/** A transaction about to be imported: its rows, and the bank entry chosen for its cash. */
interface SentPart {
  t: PlannedTransaction;
  rows: readonly ActivityImport[];
  entry?: { row: Pick<ActivityDetails, "id"> };
}

/** An object with its keys in order and without undefined values, so that two compare by their JSON. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]));
}
const sameRow = (a: ActivityImport, b: ActivityImport) =>
  a === b || JSON.stringify(sorted({ ...a, forceImport: undefined })) === JSON.stringify(sorted({ ...b, forceImport: undefined }));

/**
 * Checks the transactions about to be imported, before any account is created for them: exactly the
 * `expected` ones, none `excluded` (saved already, or found in Wealthfolio), each new or a possible
 * duplicate the user chose to import anyway, which alone is forced in. Each sends the rows the review
 * planned for it: only its trade when its cash goes to a chosen bank entry, sent with that entry. No
 * transfer of units goes with one of another transaction that Wealthfolio's import could link it with.
 */
export function checkParts(
  parts: readonly SentPart[],
  approved: ReadonlyMap<PlannedTransaction, Approved>,
  expected: readonly PlannedTransaction[],
  excluded: ReadonlySet<PlannedTransaction> = new Set(),
) {
  const wanted = new Set(expected);
  const sent = new Set<PlannedTransaction>();
  for (const { t, rows, entry } of parts) {
    const where = `The transaction at line ${t.transaction.activity.lineNumber}`;
    if (sent.has(t)) bug(`${where} is in the batch twice.`);
    sent.add(t);
    if (excluded.has(t)) bug(`${where} was saved already, or found in Wealthfolio.`);
    const approval = approved.get(t);
    if (!approval || !wanted.has(t)) bug(`${where} isn't one this import approved.`);
    if (t.transaction.held) bug(`${where} is held back.`);
    if (approval.importAnyway ? t.status !== "duplicate" || !!t.transaction.arriving : t.status !== "new") {
      bug(`${where} is neither new nor a possible duplicate approved for importing.`);
    }
    const planned = (approval.entryId ? t.rows.filter((r) => r.activity === t.transaction.activity) : t.rows).map((r) => r.activity);
    if (rows.length !== planned.length || rows.some((row, i) => !sameRow(row, planned[i]))) bug(`${where} doesn't send the rows reviewed.`);
    if (rows.some((row) => !!row.forceImport !== approval.importAnyway)) bug(`${where} is forced in without approval, or not forced in with it.`);
    if (entry?.row.id !== approval.entryId) bug(`${where} doesn't go with the bank entry chosen for it.`);
  }
  const missing = expected.find((t) => !sent.has(t));
  if (missing) bug(`The transaction at line ${missing.transaction.activity.lineNumber} is missing from the batch.`);
  checkRows(parts.flatMap((p) => p.rows));
  // #435: a gift's or transmission's transfer, which Wealthfolio would link with the wrong one.
  const moves = parts.flatMap(({ t, rows }) => rows.filter((row) => !!row.symbol?.trim()).map((row) => ({ t, row })));
  for (const a of moves) {
    const other = moves.find((b) => b.t !== a.t && couldLink(a.row, b.row));
    if (other) bug(`Line ${a.row.lineNumber} is a transfer Wealthfolio's import could link with line ${other.row.lineNumber}, another transaction's.`);
  }
}

/** A bank entry chosen for a transaction's cash, with the ID approved for it. */
interface ChosenEntry<T> {
  t: PlannedTransaction;
  entry: T | undefined;
  entryId: string | undefined;
}

/**
 * Checks the bank entries chosen for transactions' cash: each transaction's cash is a transfer in or
 * out of its trade's account, and its bank side the opposite transfer in another account. The entry
 * is in that other account and is the one approved, and no entry is chosen for two transactions.
 */
export function checkBankEntries<T extends Pick<ActivityDetails, "id" | "accountId">>(
  chosen: readonly ChosenEntry<T>[], resolved = false,
): [PlannedTransaction, T][] {
  const used = new Set<string>();
  return chosen.map(({ t, entry, entryId }) => {
    const { activity, cash, bank } = t.transaction;
    const where = `The transaction at line ${activity.lineNumber}`;
    if (!cash || !bank || [cash.activityType, bank.activityType].sort().join() !== "TRANSFER_IN,TRANSFER_OUT") {
      bug(`${where} has no transfer in and out for its cash.`);
    }
    if (!realId(bank.accountId) || !nonemptyId(cash.accountId) || (resolved && !realId(cash.accountId))) {
      bug(`${where} has a transfer without a real destination account.`);
    }
    if (cash.accountId !== activity.accountId || bank.accountId === cash.accountId) bug(`${where}'s transfers aren't between its trade's account and another.`);
    if (!nonemptyId(entryId) || entry?.id !== entryId) bug(`${where} doesn't go with the bank entry approved for it.`);
    if (entry.accountId !== bank.accountId) bug(`${where}'s bank entry isn't in its bank account.`);
    if (used.has(entry.id)) bug(`${where}'s bank entry is chosen for another transaction too.`);
    used.add(entry.id);
    return [t, entry];
  });
}

/** An account and a date, as the place a snapshot is saved. */
export const snapshotPlace = (accountId: string, date: string) => JSON.stringify([accountId, date]);

const sameMap = <T>(a: ReadonlyMap<string, T> | undefined, b: ReadonlyMap<string, T> | undefined) =>
  (a?.size ?? 0) === (b?.size ?? 0) && [...(a ?? [])].every(([key, value]) => b?.has(key) && Object.is(b.get(key), value));
const sameChoices = (a: Choices, b: Choices) =>
  a.flipped.size === b.flipped.size && [...a.flipped].every((key) => b.flipped.has(key)) &&
  sameMap(a.costs, b.costs) && sameMap(a.keep, b.keep) && sameMap(a.replace, b.replace);

/** A holdings save, as `checkSave` checks it. */
interface SaveBatch {
  /** The plans it saves, in order. */
  plans: readonly AccountPlan[];
  /** The choices it saves each with, by the plan's account ID in the review. */
  choices: ReadonlyMap<string, Choices>;
  /** The plans approved for this save, and their choices: the review's, or a retry's from the save it goes on with. */
  expected: readonly AccountPlan[];
  approved: ReadonlyMap<string, Choices>;
  /** Whether the user answered Replace for a plan whose date already has holdings saved. */
  replaces: (plan: AccountPlan) => boolean;
  /** The plans this review saved already, by account ID in the review. */
  saved: ReadonlySet<string>;
  /** The account a plan goes to as far as it's known: the created account for a proposal this review created. */
  accountOf: (accountId: string) => string;
}

/**
 * Checks a holdings save before it creates an account or saves a snapshot: exactly the plans
 * approved, none saved already, each with its approved choices, no question left, something to
 * change, and the user's Replace answer for holdings already saved on its date. No two go to one
 * account and date, a proposal going by its proposed ID until its account is created. Returns each
 * plan's snapshot, which the save sends as it is.
 */
export function checkSave({ plans, choices, expected, approved, replaces, saved, accountOf }: SaveBatch) {
  const payloads = new Map<AccountPlan, ReturnType<typeof snapshotOf>>();
  const places = new Set<string>();
  plans.forEach((plan, i) => {
    const which = `Snapshot ${i + 1} of ${plans.length}`;
    if (payloads.has(plan)) bug(`${which} is in the save twice.`);
    if (!expected.includes(plan)) bug(`${which} isn't one this save approved.`);
    if (saved.has(plan.accountId)) bug(`${which} was saved already.`);
    const chosen = choices.get(plan.accountId);
    const meant = approved.get(plan.accountId);
    if (!chosen) bug(`${which} has no choices.`);
    if (!meant || !sameChoices(chosen, meant)) bug(`${which} isn't saved with the choices approved.`);
    if (replacesSnapshot(plan) && !replaces(plan)) bug(`${which} replaces holdings saved on its date without the user's Replace answer.`);
    if (asked(plan, chosen).some((p) => undecided(p, chosen))) bug(`${which} has a question left.`);
    let payload: ReturnType<typeof snapshotOf>;
    let nothing: boolean;
    try {
      payload = snapshotOf(plan, chosen);
      nothing = changesNothing(plan, chosen);
    } catch {
      bug(`${which} couldn't be worked out.`);
    }
    if (nothing) bug(`${which} changes nothing.`);
    const place = snapshotPlace(accountOf(plan.accountId), plan.date);
    if (places.has(place)) bug(`${which} goes to the account and date of another.`);
    places.add(place);
    payloads.set(plan, payload);
  });
  if (expected.some((plan) => !payloads.has(plan))) bug("A snapshot approved for saving is missing from the save.");
  return payloads;
}

/**
 * Checks the account right before a snapshot is saved in it on `date`: a real account, and a place
 * none of `taken` is: another plan's, as far as its account is known, one whose holdings the user
 * chose to keep, or one this review saved already.
 */
export function checkSnapshotPlace(accountId: string, date: string, taken: Iterable<string>) {
  if (!realId(accountId)) bug("A snapshot was about to be saved without a real account.");
  if (new Set(taken).has(snapshotPlace(accountId, date))) bug("A snapshot was about to be saved where another goes, or was kept or saved already.");
}
