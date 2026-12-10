import type { Account, ActivityDetails, ActivityImport, AddonContext, ImportActivitiesResult } from "@wealthfolio/addon-sdk";
import { QueryKeys } from "@wealthfolio/addon-sdk";
import { Alert, AlertDescription, AlertTitle, Badge, Button, Spinner } from "@wealthfolio/ui";
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type EntryFacts, readEntryFacts, recheckEntries, recheckLink, reuseBankEntry, type StaleEntry } from "../cas/bank-entries";
import { abs, add, cmp, dec, type Dec, format, isZero, mul, neg, sub } from "../cas/decimal";
import { isBouncedPurchase, type Mapping, mapStatement, type RowOutcome } from "../cas/mapping";
import { type Approved, checkBankEntries, checkParts, checkRows, createdId, PLAN_BUG, PlanBug } from "../cas/plan-checks";
import {
  bankCandidates,
  bankDay,
  bankMatches,
  closingUnits,
  engineTimeZone,
  fundRef,
  fundRefs,
  type FundRefs,
  type FundUnits,
  giftEntries,
  handEnteredReason,
  type HandEntry,
  importRows,
  indexActivities,
  localDay,
  openingUnits,
  planImport,
  type PlannedTransaction,
  RECORD_PREFIX,
  rowsOf,
  sameUnits,
  savedSincePlanned,
  statementDay,
  transmissionTrades,
} from "../cas/plan";
import {
  bankMovements,
  bankPairs,
  blockedRowWarnings,
  breakdown,
  distinctNotes,
  type DuplicateState,
  fundGroups,
  MOVEMENT,
  plannedOf,
  rowUnits,
  sends,
  settledUnbalanced,
  unitsDiffer,
  type Waiting,
} from "../cas/review";
import type { CasData, CasFolio, CasScheme, CasTransaction } from "../cas/types";
import { type Ignored, NewAccountLine, type Proposed, type Renaming } from "../components/account-choices";
import type { AmfiCheck } from "../components/amfi-banner";
import { type FundChoice, type FundItem, fundItems } from "../components/fund-choices";
import { type NotCreated, NotCreatedAlert } from "../components/holdings-preview";
import {
  ActivityTable,
  type BankLink,
  canRetryLink,
  type ClosingCheck,
  importIds,
  type ImportOutcome,
  ImportResult,
  linkLine,
  linkWords,
  outcomeWords,
  staleText,
  unitsDifferWords,
} from "../components/preview";
import { BankCheck, type BankCheckModel, checkReceipt, paid } from "../components/review/bank-check";
import { AskAnswered, AskCard } from "../components/review/asks";
import { type EarlierFund, type EarlierHeld, type LeftOutFund, NotIncludedDetailed, nothingWords, TransactionsSummary } from "../components/review/detailed-parts";
import { useReviewFocus } from "../components/review/focus";
import { Footer, type Narrow } from "../components/review/footer";
import { type FundRow, type FundRowHandlers, FundsReadyTable } from "../components/review/funds-ready";
import { ReviewHeader } from "../components/review/header";
import { StatementWarnings } from "../components/review/statement-warnings";
import { SearchDown } from "../components/review/trouble";
import { Disclosure, labelAssetId, LinkButton, shownName, useWide, WrapButton } from "../components/review/parts";
import { AnsweredLine, answerWords, nothingFound, Picker, pickerIds, QuestionCard } from "../components/review/question";
import { folioChoices, folioName, foliosName, type FundsBox, NOT_FOR_FUNDS, SaveToDetailed } from "../components/review/save-to-detailed";
import { useHoldingSearches } from "../components/review/search";
import { bankKey, type ChosenFund, folioKey, fundForPlan, fundKey, LEFT_OUT, NO_BANK, panKey } from "../lib/choices";
import { fundName, readableName } from "../lib/fund-name";
import { YAHOO } from "../lib/fund-label";
import { explanation, Explained } from "../lib/explained";
import { isDuplicateActivity } from "../lib/host-errors";
import { nextOpen, type QuestionStop } from "../lib/focus";
import { instrumentType } from "../lib/instrument-type";
import { accountLabels } from "../lib/account-labels";
import { nameNumber } from "../lib/name-number";
import { isProposed, nameProblem, newAccount, proposalKey, proposedId, proposedNames } from "../lib/new-accounts";
import { warningLines } from "../lib/parse-warnings";
import { bothOrAll, plural } from "../lib/plural";
import { longDate, rupees, STATEMENT_WORDS, units } from "../lib/review-format";
import { answerNames, type AskWords, bothRealWords, type LineFacts, placeWords } from "../lib/asks";
import { type OpenQuestions, questionParts, questionsHeading, questionTotal } from "../lib/questions-left";
import { sha256 } from "../lib/sha256";
import { invalidateQueries, start } from "../lib/start";

type Busy = "" | "preview" | "import" | "check";

/** What the import did, shown in place of the review until Phase 3's Done screen. */
interface Imported {
  /** Every row Wealthfolio answered for, over the import and each retry. */
  result: ImportActivitiesResult;
  sent: ActivityImport[];
  /** The transactions the review approved. */
  parts: Part[];
  /** Those that went in. */
  done: ReadonlySet<Part>;
  /** Those that wait: for an account Wealthfolio didn't create, or because it didn't import them. */
  held: Part[];
  /**
   * Those Wealthfolio has all or part of now, saved by another import while one of this review's ran,
   * which Wealthfolio then refused: they aren't sent again.
   */
  found: Part[];
  /** Those of an import Wealthfolio refused that way, not checked again yet: the next try checks them first. */
  recheck: ReadonlySet<Part>;
  closing: ClosingCheck;
  links: BankLink[];
  /** The review's timezone, from `engineTimeZone`: each bank entry is on its `bankDay` there. */
  timeZone: string;
  /** What the review approved for each transaction it imports, which each Try again checks against. */
  approved: ReadonlyMap<PlannedTransaction, Approved>;
}

const EMPTY: ImportActivitiesResult = {
  activities: [],
  importRunId: "",
  summary: { total: 0, imported: 0, skipped: 0, duplicates: 0, assetsCreated: 0, success: true },
};
const RECHECK_FAILED = "We couldn't check the bank entries you chose again, so nothing was imported.";
const IMPORT_FAILED = "Nothing was imported: Wealthfolio couldn't import the transactions.";

/** Two imports' results as one: the counts added up, every row listed. */
function mergeResults(a: ImportActivitiesResult, b: ImportActivitiesResult): ImportActivitiesResult {
  const sum = (field: "total" | "imported" | "skipped" | "duplicates" | "assetsCreated") => (a.summary[field] ?? 0) + (b.summary[field] ?? 0);
  const failed = [a, b].find((r) => !r.summary.success);
  return {
    ...b,
    activities: [...a.activities, ...b.activities],
    summary: {
      ...b.summary,
      total: sum("total"),
      imported: sum("imported"),
      skipped: sum("skipped"),
      duplicates: sum("duplicates"),
      assetsCreated: sum("assetsCreated"),
      // Each part's rows say what went wrong; the summary says whether any of it went in.
      success: a.summary.success || b.summary.success,
      ...(failed && !(a.summary.success || b.summary.success) ? { errorMessage: (failed.summary as { errorMessage?: string }).errorMessage } : {}),
    },
  };
}

/**
 * What an import must send, checked before it creates an account: `expected` transactions, as
 * `approved`, and none `excluded`, saved already or found in Wealthfolio.
 */
interface Approval {
  approved: ReadonlyMap<PlannedTransaction, Approved>;
  expected: readonly PlannedTransaction[];
  excluded?: ReadonlySet<PlannedTransaction>;
}

/** A transaction the import sends, with the rows it sends: all of it, or none. */
interface Part {
  t: PlannedTransaction;
  rows: ActivityImport[];
  /** The bank entry its cash links to instead of a new transfer, as the review showed it. */
  entry?: { row: ActivityDetails; facts: EntryFacts };
}

/** What the automatic plan found from Wealthfolio's activities and the review's choices. */
interface Prepared {
  /** The choices it was worked out from. */
  signature: string;
  /** The destinations, funds and host reads its question evidence belongs to. */
  questionSignature: string;
  existing: ActivityDetails[];
  funds: FundRefs;
  timeZone: string;
  mapping: Mapping;
  plan: PlannedTransaction[];
  /** Bank transfers already linked with another, which can't be used. */
  linked: Set<string>;
  /** What linking each bank entry changes, by its ID. */
  facts: Map<string, EntryFacts>;
  /** Each fund's opening units against what Wealthfolio holds before the statement. */
  opening: FundUnits[];
}

/** The bank entries and consequences seen when the check was answered, before later refreshes. */
interface BankAnswer {
  linked: boolean;
  signature: string;
  shown: ReadonlyMap<string, { entry: ActivityDetails; facts: EntryFacts }>;
}

/** A fund's Change, open in place. */
interface Editor {
  rowId: string;
  itemKey: string;
  name: string;
}

export interface DetailedRemembered {
  accounts: [string, string][];
  funds: [string, FundChoice][];
}

const REGISTRARS: Record<string, string> = { CAMS: "CAMS", KFINTECH: "KFintech" };
const CANT_PLAN = "We couldn't work out what will be saved. Nothing was saved.";
const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2019-04-01" → "Apr 2019". */
const month = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
/** The planned transaction's own key, which stays the same as the plan is worked out again. */
const transactionKey = (t: PlannedTransaction) => t.transaction.activity.sourceRecordId ?? `line:${t.transaction.activity.lineNumber}`;
const canImportAnyway = (t: PlannedTransaction) => !t.transaction.arriving && t.status === "duplicate";
/** A duplicate answer belongs to its matched rows, including what Wealthfolio says about them. */
function duplicateEvidence({ plan, existing, timeZone }: Prepared) {
  const byId = new Map(existing.map((a) => [a.id, a]));
  const byLine = new Map(plan.flatMap((t) => t.rows.map(({ activity }) => [activity.lineNumber, activity.sourceRecordId] as const)));
  const repeated = (line: number | undefined) => line === undefined ? undefined : byLine.get(line) ?? line;
  return new Map(plan.filter(canImportAnyway).map((t) => [transactionKey(t), JSON.stringify([
    timeZone,
    t.rows.map(({ activity, duplicateOfLineNumber, ...row }) => {
      // Answering an unrelated units question can renumber the same statement rows.
      const { lineNumber: _, ...values } = activity;
      return [values, row, repeated(duplicateOfLineNumber), byId.get(row.existingId ?? row.duplicateOfId ?? "")];
    }),
  ])]));
}
/** A transaction's movement in words: "purchase", "sale". */
const noun = (t: PlannedTransaction, accountId = t.transaction.activity.accountId) => {
  const received = t.transaction.receiving?.activity;
  const activity = received?.accountId === accountId ? received : t.transaction.activity;
  return (MOVEMENT[t.transaction.rows[0].type] ?? activityLabel(activity)).toLowerCase();
};
const LABELS: Record<string, string> = {
  BUY: "Purchase", SELL: "Sale", DIVIDEND: "Dividend", TRANSFER_IN: "Gift received", TRANSFER_OUT: "Gift given", ADJUSTMENT: "Merger",
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const activityLabel = (row: ActivityImport) => (row.activityType === "DIVIDEND" && row.subtype === "DRIP" ? "Reinvested dividend" : LABELS[row.activityType] ?? row.activityType);
/**
 * A transaction's movement as the statement words it, else as the Review screen does. A gift's or
 * transmission's two sides are worded by the side in `accountId`.
 */
const statementWord = (t: PlannedTransaction, accountId?: string) => {
  const received = t.transaction.receiving;
  const [row] = received && received.activity.accountId === accountId ? received.rows : t.transaction.rows;
  return STATEMENT_WORDS[row.type] ?? noun(t, accountId);
};
/** Wealthfolio's names for an activity's type, as its activity list shows them. */
const WEALTHFOLIO_TYPES: Record<string, string> = {
  BUY: "Buy", SELL: "Sell", DIVIDEND: "Dividend", INTEREST: "Interest", DEPOSIT: "Deposit", WITHDRAWAL: "Withdrawal",
  TRANSFER_IN: "Transfer in", TRANSFER_OUT: "Transfer out", ADJUSTMENT: "Adjustment", FEE: "Fee", TAX: "Tax", SPLIT: "Split",
};

/** A question only some detailed imports ask: a possible duplicate, or a fund whose rows don't add up. */
interface Ask {
  id: string;
  words: AskWords;
  /** Its evidence, in place of `words.line` where that's more than a line. */
  evidence?: ReactNode;
  /** After the visible label, what its buttons act on. */
  target: string;
  /** True for the main (safe) answer, false for the other; undefined until answered. */
  answer: boolean | undefined;
  /** The other answer is one to check, as importing rows that don't add up is. */
  warn?: boolean;
  /** The fund it's about, for a fund whose rows don't add up. */
  fundKey?: string;
  /** Its folio, when another imported folio lists a fund the screen names the same. */
  folio?: string;
  set: (answer: boolean | undefined) => void;
}

/**
 * A detailed CAMS or KFintech statement on one Review screen: where its transactions go, what needs
 * an answer, what will be imported and what won't, and one button. The plan is worked out again as the
 * answers settle. Nothing is remembered until the import or Finish, so Use another file discards it all.
 */
export function DetailedImport({
  ctx,
  statement,
  data,
  fileName,
  accounts,
  allAccounts,
  accountChoices,
  unavailable,
  formerNames = {},
  fundChoices,
  amfi,
  visit,
  busy,
  setBusy,
  onRemember,
  onPriceAssets,
  onCreated,
  onAnother,
}: {
  ctx: AddonContext;
  /** The statement as read, for its summary. */
  statement: CasData;
  /** Without closed schemes, with readable names. */
  data: CasData;
  fileName: string;
  /** Active, unarchived accounts. */
  accounts: Account[];
  allAccounts: Account[];
  /** Remembered choices of active, unarchived accounts, or `LEFT_OUT` or `NO_BANK`. */
  accountChoices: Record<string, string>;
  /** Remembered choices of hidden, archived or missing accounts, ignored: key → the account. */
  unavailable: Record<string, Ignored>;
  /** Folio choices found under a former name of their fund house: key → that name. */
  formerNames?: Record<string, string>;
  /** Remembered fund choices. */
  fundChoices: Record<string, FundChoice | undefined>;
  amfi: AmfiCheck;
  /** The page's route location, new each time the page is opened again. */
  visit: unknown;
  busy: Busy;
  setBusy: (busy: Busy) => void;
  onRemember: (remembered: DetailedRemembered) => void;
  /** Remembers each choice in `funds`, by its fund's key, with the asset its price label reads. */
  onPriceAssets: (funds: [string, ChosenFund][]) => void;
  /** Adds the accounts the import created to the page's accounts. */
  onCreated: (accounts: Account[]) => void;
  /** Leaves the review for the file form; `notice` says what happened. */
  onAnother: (notice?: string) => void;
}) {
  const { api } = ctx;
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const id = (part: string) => `${uid}-${part.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  // Wealthfolio values an account that tracks holdings from its snapshots alone, so transactions go to
  // the others, which include NOT_SET. A bank account can be any of them.
  const targets = accounts.filter((a) => a.trackingMode !== "HOLDINGS");
  // Wealthfolio refuses purchases, sales and dividends in a credit card account, so funds go to the others.
  const funds = targets.filter((a) => a.accountType !== "CREDIT_CARD");
  // The accounts this review created, by proposed ID: importing again goes into them, never creating another.
  const created = useRef(new Map<string, Account>());
  // Proposals whose new account Wealthfolio answered with an ID the review can't use (`createdId`): it
  // may have created one anyway, so this review never asks for another.
  const unusable = useRef(new Set<string>());
  // How the screen names each account: told apart from another account of the same name.
  const labels = accountLabels(allAccounts);
  /**
   * The account as the screen names it, shown and in accessible names: told apart from another
   * account of the same name. A new account's name is its own: no other account has it.
   */
  function accountName(accountId: string) {
    const account = created.current.get(accountId) ?? [...created.current.values()].find((a) => a.id === accountId);
    if (account) return labels.get(account.id)?.text ?? account.name;
    if (isProposed(accountId)) return proposalNames.get(proposalKey(accountId)) ?? "";
    return labels.get(accountId)?.text ?? "the bank account";
  }

  // Who each folio belongs to: a box per PAN, and one per folio printed without a PAN. A folio's
  // entries under both names of a renamed fund house share their choices, so they go together: with
  // the one PAN printed for them, even if one entry has none, or in a box of their own when none is
  // printed or different PANs are. A box of different PANs goes by the folio, not either holder.
  const { boxes, boxByFolio } = useMemo(() => {
    const found = new Map<string, FundsBox>();
    const boxByFolio = new Map<CasFolio, FundsBox>();
    // Every PAN printed, its folios' own box or not.
    const printedPans = new Set<string>();
    for (const choice of folioChoices(data.folios)) {
      const pans = new Set(choice.folios.flatMap((f) => (f.PAN ? [panKey(f.PAN)] : [])));
      for (const pan of pans) printedPans.add(pan);
      const key = pans.size === 1 ? [...pans][0] : choice.key;
      const box = found.get(key) ?? { key, name: "", who: "", title: "", folios: [], pan: pans.size === 1, differentPans: pans.size > 1 };
      found.set(key, box);
      for (const folio of choice.folios) boxByFolio.set(folio, box);
    }
    // Sections of a folio can be interleaved with others in the box.
    for (const folio of data.folios) boxByFolio.get(folio)!.folios.push(folio);
    const investor = data.investor_info.name?.trim() || "This investor";
    const boxes = [...found.values()];
    const pans = boxes.filter((b) => b.pan);
    // A PAN's box goes by its first folio printed with the PAN.
    const firstOf = (box: FundsBox) => box.folios.find((f) => f.PAN)!;
    for (const box of pans) {
      // One of several PANs printed without a name goes by its PAN on the screen, and its new account
      // by the PAN's end: Wealthfolio keeps account names, so don't copy a whole short PAN either.
      const pan = firstOf(box).PAN!.trim();
      box.name = firstOf(box).name?.trim() || "";
      if (!box.name && printedPans.size > 1) {
        box.name = `PAN ${pan}`;
        box.who = pan.length > 4 ? `PAN ending ${pan.slice(-4)}` : "This investor";
      }
      box.name ||= investor;
      box.name = box.name.replace(/\s+/g, " ");
    }
    for (const box of boxes) {
      if (box.differentPans) {
        box.name = foliosName(box.folios);
        box.title = `${box.name} (different PANs printed)`;
        continue;
      }
      box.name ||= box.folios[0].name?.trim() || investor;
      box.who ||= box.name;
      if (!box.pan) box.title = `${foliosName(box.folios)} (no PAN printed)`;
    }
    for (const box of pans) {
      const same = pans.filter((b) => b.name === box.name).length > 1;
      box.title = `${box.name}${same ? ` (PAN ${firstOf(box).PAN})` : ""}'s funds`;
    }
    return { boxes, boxByFolio };
  }, [data]);
  const boxOf = (folio: CasFolio) => boxByFolio.get(folio)!;
  const boxKeys = new Set(boxes.map((b) => b.key));
  const boxBankKeys = new Set(boxes.map((b) => bankKey(b.key)));
  // Bank choices of folios in a box of their own: a later statement can list the folio under a PAN,
  // where the same key is its row's, and no choice there is Same as above.
  const ownBankKeys = new Set(boxes.filter((b) => !b.pan).map((b) => bankKey(b.key)));
  const differentPanKeys = new Set(boxes.filter((b) => b.differentPans).map((b) => b.key));

  // A new account each funds' select offers, created when the transactions are imported: "Mutual
  // funds" for the first box, with its investor's name, or its PAN's end, for the others, and each
  // of a PAN's folios its own, named after it.
  const [renamed, setRenamed] = useState<Record<string, string>>({});
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  // Names an import tried and couldn't create, kept while the created accounts take theirs.
  const tried = useRef<Record<string, string>>({});
  const proposalNames = proposedNames(
    [
      ...boxes.map((box, i) => ({ key: box.key, base: "Mutual funds", who: i ? box.who : undefined })),
      ...boxes.filter((b) => b.pan).flatMap((b) => folioChoices(b.folios).map((c) => ({ key: c.key, base: folioName(c.folios[0]) }))),
    ],
    allAccounts.flatMap((a) => [a.name, labels.get(a.id)!.text]),
    { ...tried.current, ...renamed },
  );
  const proposed = (key: string): Proposed => ({ id: proposedId(key), name: proposalNames.get(key) ?? "" });
  // Accounts this review creates don't change what it preselected.
  const proposeNew = useRef(funds.length === 0).current;

  // Like a hidden, archived or missing one, a remembered account that tracks holdings is ignored, and
  // so is a credit card for funds; its row says why.
  const usable = Object.fromEntries(
    Object.entries(accountChoices).filter(([key, value]) =>
      key.startsWith("bank-") ? value === NO_BANK || targets.some((a) => a.id === value) : value === LEFT_OUT || funds.some((a) => a.id === value)),
  );
  const ignored: Record<string, Ignored> = {
    ...unavailable,
    ...Object.fromEntries(
      Object.entries(accountChoices).flatMap(([key, value]) => {
        if (key in usable) return [];
        const found = accounts.find((a) => a.id === value);
        if (!found) return [];
        const card = found.trackingMode !== "HOLDINGS" && found.accountType === "CREDIT_CARD";
        return [[key, { ids: [found.id], name: labels.get(found.id)?.text ?? found.name, ...(card && { why: NOT_FOR_FUNDS }) }]];
      }),
    ),
  };

  const items = useMemo(() => fundItems(data), [data]);
  const itemOf = new Map(items.map((item) => [item.key, item]));
  const labelOf = new Map(items.map((item, i) => [item.key, `${item.name.trim()}${nameNumber(items, i, item.noun)}`]));

  // The review's own choices, over the remembered ones.
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [answers, setAnswers] = useState<Record<string, FundChoice | undefined>>({});
  const [matched, setMatched] = useState<Record<string, ChosenFund>>({});
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set());
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  // Funds whose question was answered in this review: only their answers are listed under Questions
  // for you, whatever their row's Change picks later. Change on another fund's row is a change there.
  const [fromQuestion, setFromQuestion] = useState<ReadonlySet<string>>(new Set());
  // Answers to the rare questions: skip (true) or import a possible duplicate, by its transaction's
  // key, and skip or import a fund whose rows don't add up, by its folio's scheme, with what it was
  // answered for.
  const [duplicateAnswers, setDuplicateAnswers] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [unbalancedAnswers, setUnbalancedAnswers] = useState<ReadonlyMap<string, { skip: boolean; evidence: string }>>(new Map());
  // Each bank check's answer and ticks, for the pairs they were given for.
  const [checkAnswers, setCheckAnswers] = useState<Record<string, BankAnswer>>({});
  const [ticks, setTicks] = useState<Record<string, { signature: string; keys: string[]; changed: boolean }>>({});
  const [showAll, setShowAll] = useState(false);
  // A folio's choice found under its fund house's other names opens its box's folios, to say so.
  const [open, setOpenState] = useState<Record<string, boolean>>(() => Object.fromEntries(boxes.filter((box) => box.pan && box.folios.some((f) =>
    [folioKey(f), bankKey(folioKey(f))].some((key) => key in formerNames || unavailable[key]?.under))).map((box) => [`part:${box.key}`, true])));
  const setOpen = (key: string, yes: boolean) => setOpenState((all) => ({ ...all, [key]: yes }));
  const [editor, setEditor] = useState<Editor | null>(null);
  const [nag, setNag] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  // The plan couldn't be worked out: with the add-on's own explanation, if it has one.
  const [prepareError, setPrepareError] = useState<{ why: string; message: string; clear: () => boolean } | null>(null);
  const [imported, setImportedState] = useState<Imported | null>(null);
  // The latest result, for Try again, which goes on from it.
  const latestImported = useRef<Imported | null>(null);
  const setImported = (next: Imported) => {
    latestImported.current = next;
    setImportedState(next);
  };
  // Accounts the last import couldn't create; it imported nothing else, so the review stays.
  const [notCreated, setNotCreated] = useState<NotCreated[]>([]);
  const [stale, setStale] = useState<StaleEntry[] | null>(null);
  // The last import was refused because Wealthfolio has some of it now, so the review was read again.
  const [savedMeanwhile, setSavedMeanwhile] = useState(false);
  const [error, setError] = useState("");
  // Bumped when the page is opened again or bank entries changed: Wealthfolio may have changed meanwhile.
  const [generation, setGeneration] = useState(0);
  const wide = useWide();

  // Each choice as its select shows it: an account ID, `LEFT_OUT`, `NO_BANK`, "" for Same as above or
  // None, null for none yet.
  const valueOf = (key: string): string | null => {
    const value = key in picks ? picks[key] : key in ignored ? null : usable[key];
    // A box's select shows `NO_BANK`, picked or remembered, as its None.
    if (value !== undefined) return boxBankKeys.has(key) && value === NO_BANK ? "" : value;
    // A folio with conflicting PANs needs a choice even when the profile has no funds account.
    return boxKeys.has(key) ? (proposeNew && !differentPanKeys.has(key) ? proposedId(key) : null) : "";
  };
  /** The PAN's box whose choices a folio's Same as above takes, or undefined for a folio in a box of its own. */
  const aboveOf = (folio: CasFolio) => {
    const box = boxOf(folio);
    return box.pan ? box.key : undefined;
  };
  /** Where a folio's transactions go: an account, `LEFT_OUT`, or undefined until chosen. */
  const folioAccount = (folio: CasFolio, value = valueOf) => {
    const own = value(folioKey(folio));
    const above = aboveOf(folio);
    if (!above || own === null) return own || undefined;
    return own || value(above) || undefined;
  };
  const accountOf = (folio: CasFolio) => {
    const to = folioAccount(folio);
    return to && to !== LEFT_OUT ? to : undefined;
  };
  /** The bank choice that sets the folio's bank account, and its value. */
  const bankChoiceOf = (folio: CasFolio, value = valueOf) => {
    const own = bankKey(folioKey(folio));
    const mine = value(own);
    const above = aboveOf(folio);
    if (above && mine === "") return { key: bankKey(above), value: value(bankKey(above)) };
    return { key: own, value: mine };
  };
  /** The folio's bank account; undefined for none, null until chosen again. */
  const bankOf = (folio: CasFolio, value = valueOf) => {
    const chosen = bankChoiceOf(folio, value).value;
    return chosen === null ? null : !chosen || chosen === NO_BANK ? undefined : chosen;
  };
  /** Whether a folio is imported, left out, or waits for an account or bank account. */
  const folioState = (folio: CasFolio, value = valueOf) => {
    const to = folioAccount(folio, value);
    if (to === LEFT_OUT) return "out";
    const bank = bankOf(folio, value);
    if (!to || bank === null) return "undecided";
    return bank === to ? "conflict" : "ok";
  };
  const undecidedFolios = data.folios.filter((f) => folioState(f) === "undecided" || folioState(f) === "conflict");
  const conflicts = new Set(data.folios.filter((f) => folioState(f) === "conflict").map((f) => bankChoiceOf(f).key));
  const accountQuestion = undecidedFolios.length > 0;

  const choiceOf = (key: string): FundChoice | undefined =>
    key in answers ? answers[key] : matched[key] ? { fund: matched[key] } : fundChoices[key];
  const fundOf = (key: string) => {
    const choice = choiceOf(key);
    return choice && "fund" in choice ? choice.fund : undefined;
  };
  const foliosOf = (key: string) => data.folios.filter((f) => f.schemes.some((s) => fundKey(s) === key));
  const fundNameOf = (key: string) => shownName(itemOf.get(key)!, fundOf(key));
  const included = (folio: CasFolio) => folioAccount(folio) !== LEFT_OUT;
  /**
   * A fund's units on the statement in the folios imported, and how many folios those are where it's
   * in more than one: "8.053 units", "in 1 of its 2 folios".
   */
  const onStatement = (key: string) => {
    const sections = foliosOf(key);
    const includedSections = sections.filter(included);
    const all = folioChoices(sections).length;
    const imported = folioChoices(includedSections).length;
    const total = includedSections.flatMap((f) => f.schemes.filter((s) => fundKey(s) === key)).reduce((sum, s) => add(sum, dec(s.close)), dec("0"));
    return {
      units: `${units(format(total))} units`,
      where: all < 2 ? undefined : imported < all ? `in ${imported} of its ${all} folios` : `in ${all} folios`,
    };
  };

  // Funds that need an answer: in a folio that's imported, or whose account isn't chosen yet, and with
  // no fund confirmed.
  const questionKeys = items.filter((item) => !choiceOf(item.key) && foliosOf(item.key).some(included)).map((item) => item.key);
  const changing = editor?.itemKey;
  const changingRef = useRef(changing);
  changingRef.current = changing;
  const searches = useHoldingSearches(ctx, items, {
    wanted: changing && !questionKeys.includes(changing) ? [...questionKeys, changing] : questionKeys,
    handled,
    amfiSearches: amfi.searches,
    onMatch: (key, fund) => {
      if (!choiceOf(key)) setMatched((all) => ({ ...all, [key]: fund }));
    },
    // The focus goes to what the search found, without using or picking it; a failed one leaves it in the box.
    onTyped: (key, outcome) => {
      const picker = pickerIds(changingRef.current === key ? id(`picker-change-${key}`) : id(`picker-${key}`));
      if ("error" in outcome || !outcome.found) {
        focusSoon(picker.field, false, outcome.origin);
        return announce("error" in outcome ? "The search didn't work." : nothingFound(itemOf.get(key)!, outcome.text));
      }
      if (outcome.total === 1) {
        focusSoon(picker.single, false, outcome.origin);
        announce("1 result found. Use it to continue.");
      } else {
        focusSoon(picker.firstTyped, false, outcome.origin);
        announce(`${plural(outcome.found, "result")} found. Choose one to continue.`);
      }
    },
  });
  // A question shows once its first search is done, so funds AMFI confirms don't flash up as questions.
  const searched = useRef(new Set<string>());
  for (const { key } of items) {
    const auto = searches.get(key).auto;
    if (auto && auto.status !== "searching") searched.current.add(key);
  }
  const lookingUp = questionKeys.filter((key) => !searched.current.has(key));
  const openKeys = questionKeys.filter((key) => searched.current.has(key));

  /** The account, fund and bank account of a folio's scheme, once all are chosen. */
  const target = (folio: CasFolio, scheme: CasScheme) => {
    const fund = fundForPlan(fundOf(fundKey(scheme)));
    if (!fund || folioState(folio) !== "ok") return undefined;
    return { accountId: accountOf(folio)!, asset: fund, bankAccountId: bankOf(folio) ?? undefined };
  };

  // The automatic plan: worked out again whenever the accounts, funds or chosen funds that don't add up
  // change, from reads of Wealthfolio cached until the page is opened again.
  const cache = useRef({ reads: new Map<string, Promise<unknown>>() });
  const firstVisit = useRef(true);
  useEffect(() => {
    if (firstVisit.current) {
      firstVisit.current = false;
      return;
    }
    cache.current = { reads: new Map() };
    setGeneration((n) => n + 1);
  }, [visit]);
  const destinations = data.folios.map((f) => [folioState(f), accountOf(f) ?? "", bankOf(f) ?? ""]);
  // Where each folio goes, as its questions were answered: creating the chosen account doesn't change it.
  const asked = destinations.map(([state, account, bank]) => [state, [...created.current].find(([, a]) => a.id === account)?.[0] ?? account, bank]);
  // The destinations, funds and host reads that the rare questions' cards were worked out from.
  const questionSignature = JSON.stringify([generation, asked, items.map((item) => fundForPlan(fundOf(item.key)) ?? null)]);
  // A folio can print the same scheme name twice. Each section gets its own answer.
  const sectionKeys = new Map<CasScheme, string>(data.folios.flatMap((folio, i) => folio.schemes.map((scheme, j) => [scheme, `${i}:${j}`])));
  const schemeKey = (scheme: CasScheme) => sectionKeys.get(scheme)!;
  // A "don't add up" answer belongs to its folio's account and bank account and to its fund, so
  // changing another folio or fund keeps it; it counts only while they're as it was given for. The
  // units it's about are the statement's. A possible duplicate's answer belongs to its rows and
  // Wealthfolio's, checked each time the plan is worked out.
  const unbalancedEvidence = new Map(data.folios.flatMap((folio, i) => folio.schemes.map((scheme) =>
    [schemeKey(scheme), JSON.stringify([asked[i], fundForPlan(fundOf(fundKey(scheme))) ?? null])] as const)));
  const unbalancedAnswer = (key: string) => {
    const answer = unbalancedAnswers.get(key);
    return answer && answer.evidence === unbalancedEvidence.get(key) ? answer.skip : undefined;
  };
  const importsUnbalanced = (key: string) => unbalancedAnswer(key) === false;
  const skipsHeld = (t: PlannedTransaction) => t.transaction.held?.some(({ scheme }) => unbalancedAnswer(schemeKey(scheme)) === true) ?? false;
  const [attempt, setAttempt] = useState(0);
  const signature = JSON.stringify([
    questionSignature,
    destinations,
    attempt,
    [...unbalancedAnswers].filter(([key]) => importsUnbalanced(key)).map(([key]) => key).sort(),
  ]);
  // Try again stays, busy, while the plan is worked out again, so its focus does too; once it's worked
  // out, the focus goes to the bar's summary, unless the user moved it meanwhile.
  const [retrying, setRetrying] = useState(false);
  const retryFrom = useRef<Element | null>(null);
  const settleRetry = (ok: boolean) => {
    const from = retryFrom.current;
    retryFrom.current = null;
    setRetrying(false);
    if (ok && from) focusSoon(id("summary"), false, from);
  };
  const latestPrepare = useRef(0);
  useEffect(() => {
    if (imported) return;
    const run = ++latestPrepare.current;
    setPrepareError(null);
    prepare(signature).then(
      (next) => {
        if (run !== latestPrepare.current) return;
        // A plan worked out with other evidence drops its answers: they don't come back if it does.
        const before = prepared && duplicateEvidence(prepared);
        const after = duplicateEvidence(next);
        setDuplicateAnswers((all) => new Map([...all].filter(([key]) => after.has(key) && before?.get(key) === after.get(key))));
        setUnbalancedAnswers((all) => new Map([...all].filter(([key, answer]) => answer.evidence === unbalancedEvidence.get(key))));
        setPrepared(next);
        settleRetry(true);
      },
      (e) => {
        if (run !== latestPrepare.current) return;
        api.logger.error(`Couldn't work out what will be imported: ${String(e)}`);
        const why = explanation(e);
        const message = `${CANT_PLAN}${why ? ` ${why}` : ""}`;
        setPrepareError({ why, message, clear: announceWhile(message) });
        settleRetry(false);
      },
    );
  }, [signature]);
  const current = prepared?.signature === signature ? prepared : null;

  async function prepare(signature: string): Promise<Prepared> {
    const { reads } = cache.current;
    const once = <T,>(key: string, read: () => Promise<T>): Promise<T> => {
      if (!reads.has(key)) {
        const promise = read();
        reads.set(key, promise);
        promise.catch(() => reads.delete(key));
      }
      return reads.get(key) as Promise<T>;
    };
    // Groups span accounts; shortcut: the host hides archived activities until its search API includes them.
    const existing = await once("activities", () => api.activities.getAll());
    const timeZone = await once("timezone", () => engineTimeZone(api.settings));
    const funds = await fundsIn(existing, (assetId) => once(`profile:${assetId}`, () => api.assets.getProfile(assetId)));
    // A fund that starts with units needs Wealthfolio to hold exactly those before the statement.
    const opening = openingUnits(data, target, existing, funds, timeZone);
    const covered = new Set(opening.filter(sameUnits).flatMap((f) => f.schemes));
    const entered = giftEntries(existing, funds, timeZone);
    const activities = indexActivities(existing, funds);
    const mapping = mapStatement(data, {
      target: (folio, scheme) => {
        const t = target(folio, scheme);
        return t && { ...t, openingCovered: covered.has(scheme), importUnbalanced: importsUnbalanced(schemeKey(scheme)) };
      },
      alreadyImported: activities.has,
      hasRecord: activities.hasRecord,
      entered: (row) => entered(row).length > 0,
      savedTrade: transmissionTrades(existing, funds, timeZone),
    });
    const rows = rowsOf(mapping);
    // Wealthfolio checks rows against their account, so rows for an account still to create are
    // checked once it's created, just before they're imported. Until then they're new, as an
    // account with no activities has them.
    const known = rows.filter((row) => !isProposed(row.accountId));
    const checkedKnown = known.length ? await once(`check:${sha256(JSON.stringify(known))}`, () => api.activities.checkImport(known)) : [];
    let at = 0;
    const checked = rows.map((row) => (isProposed(row.accountId) ? { ...row, isValid: true } : checkedKnown[at++]));
    const plan = planImport(mapping, existing, checked, funds, timeZone);
    // A bank transfer already linked to another can't be used.
    const candidates = [...new Map(plan.flatMap((t) => bankCandidates(t, existing, timeZone)).map((a) => [a.id, a])).values()];
    const linked = new Set<string>();
    await Promise.all(
      candidates.filter((a) => a.activityType.startsWith("TRANSFER")).map(async (a) => {
        if (await once(`pair:${a.id}`, () => api.activities.getTransferPair(a.id))) linked.add(a.id);
      }),
    );
    const entries = candidates.filter((a) => !linked.has(a.id));
    const facts = entries.length
      ? await once(`facts:${entries.map((a) => a.id).sort().join(",")}`, () => readEntryFacts(api, entries))
      : new Map<string, EntryFacts>();
    return { signature, questionSignature, existing, funds, timeZone, mapping, plan, linked, facts, opening };
  }

  // Which confirmed fund each asset of `activities` is. A fund without an asset ID goes by the symbol
  // and exchange on each asset's profile; one with an ID needs its asset to still have the symbol,
  // exchange and type its rows are imported with. Either match needs the import's type.
  async function fundsIn(
    activities: ActivityDetails[],
    profileOf: (assetId: string) => Promise<Awaited<ReturnType<typeof api.assets.getProfile>>>,
    targetOf: typeof target = target,
  ) {
    const chosen = data.folios.flatMap((f) => f.schemes.flatMap((s) => targetOf(f, s) ?? []));
    const funds = chosen.map((t) => t.asset);
    const accountIds = new Set(chosen.map((t) => t.accountId));
    const ids = new Set(funds.flatMap((f) => (f.assetId ? [f.assetId] : [])));
    if (funds.some((f) => !f.assetId)) {
      for (const a of activities) if (a.assetId && accountIds.has(a.accountId)) ids.add(a.assetId);
    }
    const profiles = new Map(
      await Promise.all(
        [...ids].map(async (assetId) => {
          try {
            return [assetId, await profileOf(assetId)] as const;
          } catch (e) {
            api.logger.error(`Couldn't read a Wealthfolio asset's profile: ${String(e)}`);
            throw new Explained(
              "A fund's asset couldn't be read in Wealthfolio. If it was deleted there, choose Change beside its fund and pick its replacement.",
            );
          }
        }),
      ),
    );
    const refs = fundRefs(funds, new Map([...profiles].map(([assetId, p]) => [assetId, fundRef(p.instrumentSymbol ?? "", p.instrumentExchangeMic)])));
    const byFund = new Map([...refs].map(([assetId, ref]) => [ref, assetId]));
    for (const f of funds) {
      const assetId = f.assetId || byFund.get(fundRef(f.symbol, f.exchangeMic));
      if (!assetId) continue;
      const profile = profiles.get(assetId)!;
      if (!profile.instrumentType) {
        throw new Explained(`The type of ${f.name} isn't set in Wealthfolio. Set its type there, then choose Change beside the fund and confirm it again.`);
      }
      if (
        fundRef(profile.instrumentSymbol ?? "", profile.instrumentExchangeMic) !== fundRef(f.symbol, f.exchangeMic) ||
        instrumentType(profile.instrumentType) !== instrumentType(f.instrumentType)
      ) {
        throw new Explained(`The symbol, exchange or type of ${f.name} changed in Wealthfolio. Choose Change beside the fund and confirm it again.`);
      }
    }
    return refs;
  }

  // What the plan sends, and what the review says about it.
  const plan = current?.plan ?? [];
  const planned = plannedOf(plan);
  // A possible duplicate is asked about: some of its rows equal what Wealthfolio has, or Wealthfolio's
  // check flags it. One Wealthfolio has all of, by its row IDs or by value, as an older import or one
  // entered by hand, was imported before; a merger's isn't forced.
  const forced = (t: PlannedTransaction) => canImportAnyway(t) && duplicateAnswers.get(transactionKey(t)) === false;
  /** What became of each possible duplicate, for the transactions' counts. */
  const duplicateState = (t: PlannedTransaction): DuplicateState | undefined => {
    if (!canImportAnyway(t)) return t.status === "duplicate" ? "never" : undefined;
    const answer = duplicateAnswers.get(transactionKey(t));
    return answer === undefined ? "open" : answer ? "skipped" : "imported";
  };
  const sentOf = (t: PlannedTransaction) => sends(t, forced);
  const sentPlan = plan.filter(sentOf);
  /** Each transaction's own folio: the one its first row is in. */
  const folioOfTransaction = new Map(
    (current?.mapping.outcomes ?? []).filter((o) => o.transaction && o.row === o.transaction.rows[0]).map((o) => [o.transaction!, o.folio]),
  );

  // The bank entries that may be transactions' bank sides, one check per box and bank account, shown
  // under the bank choice that set it.
  const matches = current ? bankMatches(sentPlan, current.existing, current.linked, current.timeZone) : new Map<PlannedTransaction, ActivityDetails>();
  const pairs = current
    ? bankPairs({
        transactions: sentPlan.filter((t) => t.transaction.bank),
        matches,
        existing: current.existing,
        linked: current.linked,
        facts: current.facts,
        amcOf: (t) => folioOfTransaction.get(t.transaction)?.amc ?? "",
        timeZone: current.timeZone,
      })
    : [];
  const checks: BankCheckModel[] = [];
  for (const pair of pairs) {
    const folio = folioOfTransaction.get(pair.t.transaction)!;
    const box = boxOf(folio);
    const bankId = pair.t.transaction.bank!.accountId;
    const boxBank = valueOf(bankKey(box.key));
    const anchor = boxBank === bankId
      ? bankKey(box.key)
      : bankChoiceOf(box.folios.find((f) => folioState(f) === "ok" && bankOf(f) === bankId)!).key;
    let check = checks.find((c) => c.id.startsWith(`${box.key}|`) && c.bankId === bankId);
    if (!check) {
      check = {
        id: `${box.key}|${bankId}`, anchor, bankId, bankName: accountName(bankId),
        label: `${box.title} · ${accountName(bankId)}`, box: box.title,
        pairs: [], signature: "",
      };
      checks.push(check);
    }
    check.pairs.push(pair);
  }
  for (const check of checks) check.signature = check.pairs.map((p) => p.key).sort().join("\n");
  const tickedOf = (check: BankCheckModel) => {
    const own = ticks[check.id];
    return new Set(own && own.signature === check.signature ? own.keys : check.pairs.filter((p) => p.strong).map((p) => p.key));
  };
  const answerOf = (check: BankCheckModel) => {
    const answer = checkAnswers[check.id];
    return answer && answer.signature === check.signature ? answer : undefined;
  };
  // Keep the starting ticks when evidence changes; different pairs need a fresh selection and answer.
  useEffect(() => {
    const changed = checks.filter((c) => ticks[c.id]?.signature !== c.signature);
    if (!changed.length) return;
    setTicks((all) => {
      let next = all;
      for (const check of changed) {
        if (next[check.id]?.signature === check.signature) continue;
        next = { ...next, [check.id]: { signature: check.signature, keys: check.pairs.filter((p) => p.strong).map((p) => p.key), changed: false } };
      }
      return next;
    });
    setCheckAnswers((all) => {
      let next = all;
      for (const check of changed) {
        if (!next[check.id] || next[check.id].signature === check.signature) continue;
        const { [check.id]: _, ...rest } = next;
        next = rest;
      }
      return next;
    });
  });
  const openChecks = checks.filter((c) => !answerOf(c));
  const reusedKeys = new Set(checks.flatMap((c) => (answerOf(c)?.linked ? [...tickedOf(c)] : [])));
  const pairOf = new Map(pairs.map((p) => [p.t, p]));
  const reused = (t: PlannedTransaction) => {
    const pair = pairOf.get(t);
    return !!pair && reusedKeys.has(pair.key);
  };

  // Keep the last plan's questions and closing warnings together while an answer works out a new plan.
  const shown = current ?? (prepared?.questionSignature === questionSignature ? prepared : null);
  const settled = shown ? settledUnbalanced(shown.mapping, current ? planned : plannedOf(shown.plan)) : new Set<CasScheme>();
  const blockedSchemes = new Set((current?.mapping.warnings ?? []).filter((w) => w.leftOut && w.rows.length === 0 && !settled.has(w.section)).map((w) => w.section));
  // Each fund in each account, with its transactions and units from the planned transactions.
  const groups = current
    ? fundGroups({ data, mapping: current.mapping, planned, sent: sentOf, target, existing: current.existing, funds: current.funds, timeZone: current.timeZone })
    : [];
  const multiBox = boxes.length > 1;
  const rows: FundRow[] = groups.filter((g) => g.sent > 0).map((group) => {
    const keys = [...new Set(group.schemes.map((s) => fundKey(s.scheme)))];
    const item = itemOf.get(keys[0])!;
    const fund = fundOf(item.key)!;
    const names = [...new Set(group.schemes.map((s) => boxOf(s.folio).name))];
    let note: string | undefined;
    if (unitsDiffer(group)) {
      const why = group.unbalanced
        ? "Imported with the difference you accepted."
        : group.forced
          ? group.forced === 1
            ? `Includes another ${statementWord(sentPlan.find((t) => t.status !== "new" && groupsOfTransaction(t).includes(group.key))!, group.accountId)} you chose.`
            : `Includes the ${group.forced} possible duplicates you chose.`
          : group.other
            ? `${plural(group.other, "transaction")} of this fund ${group.other === 1 ? "isn't" : "aren't"} imported now.`
            : group.schemes.some(({ scheme }) => settled.has(scheme))
              ? "Check the closing balance warning against the PDF."
              : "Wealthfolio's other transactions of this fund differ from the statement.";
      note = `After import: ${units(format(group.after!))} units · Statement: ${units(format(group.statement))}. ${why}`;
    }
    if (group.forced) {
      // Another cash dividend changes no units, only the income.
      const income = sentPlan.filter((t) => t.status !== "new" && groupsOfTransaction(t).includes(group.key) && rowUnits(t.transaction.activity) === undefined);
      if (income.length) {
        const amount = income.reduce((total, t) => add(total, abs(dec(String(t.transaction.activity.amount ?? t.transaction.cash?.amount ?? "0")))), dec("0"));
        const incomeNote = income.length === 1
          ? `Includes another ${statementWord(income[0], group.accountId)} you chose: ${rupees(format(amount))} more income.`
          : `Includes ${income.length} possible duplicates you chose: ${rupees(format(amount))} more income.`;
        note = note ? `${note} ${incomeNote}` : incomeNote;
      }
    }
    return {
      id: group.key,
      group,
      groupTitle: multiBox ? `${list(names)} → ${accountName(group.accountId)}` : `To ${accountName(group.accountId)}`,
      item,
      items: keys.map((key) => itemOf.get(key)!),
      fund,
      by: item.key in answers ? "you" : matched[item.key] ? "auto" : "before",
      name: shownName(item, fund),
      label: "",
      unitsAfter: group.after === undefined ? undefined : units(format(group.after)),
      note,
      touched: keys.some((key) => touched.has(key)),
    };
  });
  function groupsOfTransaction(t: PlannedTransaction) {
    return [t.transaction.activity, t.transaction.receiving?.activity].flatMap((activity) =>
      activity ? [`${activity.accountId}|${fundRef(activity.symbol!, activity.exchangeMic)}`] : []);
  }
  rows.forEach((row, i) => {
    row.label = `${row.name.trim()}${nameNumber(rows, i, "fund")}`;
  });
  const readyKeys = new Set(rows.flatMap((r) => r.items.map((i) => i.key)));
  /**
   * A fund as the counts take it: one investor's, however many folios and accounts it's in. A row of
   * Ready to import can be a fund in one of its accounts, or several investors' funds in one account.
   */
  const lineOf = (folio: CasFolio, scheme: CasScheme) => `${boxOf(folio).key}|${fundKey(scheme)}`;
  // The statement rows the import sends: the funds they're for are the ready count, Ready to import's
  // and the bar's.
  const sentOutcomes = (current?.mapping.outcomes ?? []).filter((o) => {
    const t = o.transaction && planned.get(o.transaction);
    return !!t && sentOf(t);
  });
  const readyLines = new Set(sentOutcomes.map((o) => lineOf(o.folio, o.scheme)));
  /** The funds a row's new transactions are for. */
  const linesOfRow = (row: FundRow) =>
    sentOutcomes.filter((o) => row.group.schemes.some((s) => s.scheme === o.scheme)).map((o) => lineOf(o.folio, o.scheme));
  // A fund has nothing new in an account when none of its own rows there is sent, left out or waiting,
  // and none of its sections is held back, whatever another fund confirmed as the same listing has (#370).
  const nothingNewKeys = [...new Set(groups.flatMap((g) => {
    const pending = new Set(g.schemes.filter((s) => s.sent || s.other || blockedSchemes.has(s.scheme)).map((s) => fundKey(s.scheme)));
    return g.schemes.map((s) => fundKey(s.scheme)).filter((key) => !pending.has(key));
  }))].filter((key) => !readyKeys.has(key));
  const nothingNewFunds = nothingNewKeys.map((key) => ({ key, name: fundNameOf(key) }));
  const autoCount = new Set(rows.filter((r) => r.by === "auto").map((r) => r.item.key)).size;

  // What this import leaves out.
  const why = (folio: CasFolio, scheme: CasScheme): Waiting => {
    if (folioAccount(folio) === LEFT_OUT) return "notImported";
    const choice = choiceOf(fundKey(scheme));
    return choice && !("fund" in choice) ? "skipped" : "answers";
  };
  const counts = current
    ? breakdown({
        mapping: current.mapping, planned, sent: sentOf, why, duplicate: duplicateState,
        skipsHeld,
      })
    : undefined;
  const earlier: EarlierFund[] = (() => {
    if (!current) return [];
    const waiting = new Map<string, { schemes: CasScheme[]; count: number }>();
    for (const outcome of current.mapping.outcomes) {
      if (outcome.leftOut?.kind !== "opening") continue;
      const key = fundKey(outcome.scheme);
      const entry = waiting.get(key) ?? { schemes: [], count: 0 };
      if (!entry.schemes.includes(outcome.scheme)) entry.schemes.push(outcome.scheme);
      entry.count++;
      waiting.set(key, entry);
    }
    // A fund whose rows are only events still waits, with none of its transactions.
    for (const f of current.opening.filter((f) => !sameUnits(f))) {
      for (const scheme of f.schemes) {
        const key = fundKey(scheme);
        if (dec(scheme.open).n === 0n || waiting.get(key)?.schemes.includes(scheme)) continue;
        const entry = waiting.get(key) ?? { schemes: [], count: 0 };
        entry.schemes.push(scheme);
        waiting.set(key, entry);
      }
    }
    // Each scheme's account and folio, as the units check grouped them.
    const unitsOfScheme = new Map(current.opening.flatMap((f) => f.schemes.map((s) => [s, f] as const)));
    const folioOf = new Map(data.folios.flatMap((f) => f.schemes.map((s) => [s, f.folio] as const)));
    const sumOf = (schemes: CasScheme[]) => schemes.reduce((total, s) => add(total, dec(s.open)), dec("0"));
    const unitsOf = (schemes: CasScheme[]) => units(format(sumOf(schemes)));
    /** Units as the screen shows them, with a minus sign. */
    const shown = (value: Dec) => units(format(value)).replace(/^-/, "−");
    /** What Wealthfolio has of the fund in this account before the statement, when it isn't nothing. */
    const heldOf = (f: FundUnits, key: string): EarlierHeld | undefined => {
      if (f.held === undefined) return { kind: "uncounted", by: (f.uncounted ?? []).map((u) => ({ ...u, day: longDate(u.day) })) };
      // Another fund of the statement that goes to the same Wealthfolio fund in this account shares
      // what it has, so neither can say how many of those are its own.
      if (isZero(f.held) || f.schemes.some((s) => fundKey(s) !== key)) return undefined;
      const gap = sub(f.statement, f.held);
      return cmp(gap, dec("0")) > 0 ? { kind: "short", has: shown(f.held), add: shown(gap) } : { kind: "over", has: shown(f.held), extra: shown(neg(gap)) };
    };
    // A new account is created only when transactions ready to import go into it, as the bar says.
    const creating = new Set(rows.map((r) => r.group.accountId));
    const uncreated = (accountId: string) => isProposed(accountId) && !created.current.has(accountId) && !creating.has(accountId);
    return [...waiting].map(([key, { schemes, count }]) => {
      // A fund whose folios go to more than one account says which account needs which units.
      const spread = new Set(current.opening.filter((f) => f.schemes.some((s) => fundKey(s) === key)).map((f) => f.accountId)).size > 1;
      const byAccount = new Map<FundUnits, CasScheme[]>();
      // In the statement's order: events-only schemes join `waiting` after the others.
      for (const s of [...folioOf.keys()].filter((s) => schemes.includes(s))) {
        const f = unitsOfScheme.get(s)!;
        byAccount.set(f, [...(byAccount.get(f) ?? []), s]);
      }
      const accounts = [...byAccount].map(([f, list]) => {
        const held = heldOf(f, key);
        return { units: unitsOf(list), account: accountName(f.accountId), folios: [...new Set(list.map((s) => folioOf.get(s)!))], ...(held && { held }) };
      });
      const outcomes = count ? [] : current.mapping.outcomes.filter((o) => fundKey(o.scheme) === key);
      const folios = [...new Set([...byAccount.values()].flat().map((s) => folioOf.get(s)!))];
      return {
        key,
        name: shownName(itemOf.get(key)!, fundOf(key)),
        units: `${unitsOf(schemes)} units`,
        waiting: count,
        // A folio can have both an empty section and transactions for the same fund.
        ...(outcomes.length > 0 && {
          noTransactionsIn: { folios, parts: outcomes.some((o) => folios.includes(o.folio.folio)) },
        }),
        // A fund in one account that has none of them says only its units.
        accounts: spread || accounts.some((a) => a.held) ? accounts : undefined,
        uncreated: [...byAccount].filter(([f]) => uncreated(f.accountId)).map(([f, list]) => ({
          account: accountName(f.accountId),
          folios: [...new Set(list.map((s) => folioOf.get(s)!))],
        })),
      };
    });
  })();
  const skipped = items.filter((item) => {
    const choice = choiceOf(item.key);
    return choice && !("fund" in choice) && foliosOf(item.key).some(included);
  });
  // Each folio left out, its funds counted as its row under Save to counts them.
  const notImported = folioChoices(data.folios.filter((f) => folioAccount(f) === LEFT_OUT)).map(({ name, funds }) => `${name} (${plural(funds, "fund")})`);
  // Each fund's possible duplicates skipped by an answer, counted as the bar counts them.
  const skippedDuplicates = (() => {
    const byFund = new Map<string, Set<PlannedTransaction>>();
    for (const o of current?.mapping.outcomes ?? []) {
      const t = o.transaction && planned.get(o.transaction);
      if (!t || duplicateState(t) !== "skipped") continue;
      const key = fundKey(o.scheme);
      byFund.set(key, (byFund.get(key) ?? new Set()).add(t));
    }
    return [...byFund].map(([key, skipped]) => ({ key, name: fundNameOf(key), count: skipped.size }));
  })();

  // The questions only some imports ask, from the plan as last worked out, so a card stays while an
  // answer works the plan out again: funds whose rows don't add up, then possible duplicates.
  const staleQuestions = shown?.questionSignature !== questionSignature;
  const shownById = new Map((shown?.existing ?? []).map((a) => [a.id, a]));
  const onDay = (date: Date | string | undefined) => {
    try {
      return longDate(localDay(date, shown?.timeZone ?? "UTC"));
    } catch {
      return String(date ?? "");
    }
  };
  /**
   * A transaction's or warning's scheme, found by its fund house, folio and scheme, so a plan worked
   * out again since still has it: another fund house's folio can have its number and a scheme printed
   * with the same name.
   */
  const schemeOf = ({ amc, folio, scheme: name }: { amc: string; folio: string; scheme: string }) =>
    data.folios.flatMap((f) => (f.amc === amc && f.folio === folio ? f.schemes : [])).find((s) => s.scheme === name);
  /** The name a transaction's fund goes by on the Review screen, as its fund's question and rows give it. */
  const transactionFund = (t: PlannedTransaction) => {
    const scheme = schemeOf(t.transaction);
    return scheme ? fundNameOf(fundKey(scheme)) : t.transaction.scheme;
  };
  // Reopening an accepted difference holds its transactions back before the next plan arrives.
  const shownWarnings = shown?.mapping.warnings ?? [];
  const reopened = new Set(shownWarnings.flatMap((w) =>
    w.unbalanced && !w.leftOut && !importsUnbalanced(schemeKey(w.section)) ? [w.section] : [],
  ));
  // Match warnings using the names before Review substitutes an ISIN or scheme code.
  const settledRows = new Set([...settled].flatMap((scheme) => reopened.has(scheme) ? [] : [scheme.transactions]));
  const unasked = settledRows.size
    ? statement.folios.flatMap((f) => f.schemes.filter((s) => settledRows.has(s.transactions)))
    : [];
  // Keep an accepted answer's Change button: accepting can change which folio matched an activity.
  const unbalancedFunds = shownWarnings.flatMap((w) =>
    w.unbalanced && (!settled.has(w.section) || !w.leftOut) ? [{ warning: w, scheme: w.section, fund: fundNameOf(fundKey(w.section)) }] : [],
  );
  const unbalancedAsks: Ask[] = unbalancedFunds.map(({ warning: w, scheme, fund }) => {
    const key = schemeKey(scheme);
    // Name the folio in the question and receipt when another imported folio lists the same fund name.
    const twice = data.folios.some((f) => f.folio !== w.folio && included(f) && f.schemes.some((s) => fundNameOf(fundKey(s)) === fund));
    const added = units(w.units?.added ?? "");
    const closing = units(w.units?.closing ?? "");
    const which = twice ? `${fund}, folio ${w.folio}` : fund;
    const already = settled.has(scheme);
    return {
      id: `unbalanced|${key}`,
      words: {
        title: `${fund}'s transactions${twice ? ` in folio ${w.folio}` : ""} don't add up`,
        line: `They add up to ${added} units; the statement says ${closing}. A row may be missing or misread.`,
        main: "Skip this fund",
        other: "Import with this difference",
        receipt: (skip) => `${which}: ${skip ? "skipped" : already ? "difference accepted" : "imported with the difference"}`,
        done: (skip) => !skip && already ? `Difference accepted for ${which}` : `${which} ${skip ? "skipped" : "imported with the difference"}, by your answer`,
      },
      target: which,
      fundKey: fundKey(scheme),
      folio: twice ? w.folio : undefined,
      answer: unbalancedAnswer(key),
      warn: importsUnbalanced(key),
      set: (answer) => setUnbalancedAnswers((all) => {
        const next = new Map(all);
        if (answer === undefined) next.delete(key);
        else next.set(key, { skip: answer, evidence: unbalancedEvidence.get(key)! });
        return next;
      }),
    };
  });
  const heldAgain = new Set(reopened.size ? shown!.mapping.outcomes.flatMap((o) =>
    o.transaction && reopened.has(o.scheme) ? [o.transaction] : [],
  ) : []);
  const offered = (shown?.plan ?? []).filter((t) => canImportAnyway(t) && !heldAgain.has(t.transaction));
  const amountOf = (row: CasTransaction) => (row.amount ? rupees(format(abs(dec(row.amount)))) : undefined);
  const rowWord = (row: CasTransaction) => STATEMENT_WORDS[row.type] ?? row.type.toLowerCase();
  /**
   * A statement row's place among the rows of its fund and folio with the same movement, day and
   * amount, in the statement's order, which no answer changes; undefined when no other row is equal.
   * A fund can have more than one section of a folio, and two fund houses' folios can share a number.
   * Each row also gets its folio, fund and equality key to tell when its fund has one in another folio.
   */
  const { places, equals } = useMemo(() => {
    const places = new Map<CasTransaction, { n: number; of: number }>();
    const equals = new Map<CasTransaction, { folio: string; fund: string; key: string }>();
    for (const folio of data.folios) {
      const groups = new Map<string, CasTransaction[]>();
      for (const scheme of folio.schemes) {
        const where = { folio: folio.folio, fund: fundKey(scheme) };
        for (const row of scheme.transactions) {
          const key = JSON.stringify([row.date, rowWord(row), amountOf(row)]);
          const groupKey = JSON.stringify([where.fund, key]);
          const group = groups.get(groupKey) ?? [];
          group.push(row);
          groups.set(groupKey, group);
          equals.set(row, { ...where, key });
        }
      }
      for (const group of groups.values()) {
        if (group.length > 1) group.forEach((row, i) => places.set(row, { n: i + 1, of: group.length }));
      }
    }
    return { places, equals };
  }, [data]);
  const placeOf = (row: CasTransaction) => places.get(row);
  /** " (1 of 2)" after a movement, for a row with a place. */
  const marker = (place: ReturnType<typeof placeOf>) => (place ? ` (${place.n} of ${place.of})` : "");
  const rowWhen = (row: CasTransaction) => `${longDate(row.date)} · ${readableName(row.description).trim() || row.type}${marker(placeOf(row))}`;
  const rowDetails = (row: CasTransaction) => [rowWhen(row), amountOf(row)].filter(Boolean).join(" · ");
  const blockedWarnings = blockedRowWarnings(shownWarnings);
  const blockedNotes = distinctNotes(blockedWarnings, (w, detail) => {
    const details = list(w.rows.filter((row) => !row.type.endsWith("_TAX")).map(rowDetails));
    const name = detail === "scheme" ? w.scheme : fundNameOf(fundKey(w.section));
    const code = detail === "scheme" ? w.section.isin || `${w.section.rta} ${w.section.rta_code}` : undefined;
    const label = detail ? ` (${[w.amc, code].filter(Boolean).join(" · ")})` : "";
    return `${name}${label}, folio ${w.folio}. ${details}. ${w.message}`;
  }).map((text, i) => {
    const { section, rows } = blockedWarnings[i];
    return { id: `${schemeKey(section)}:${section.transactions.indexOf(rows[0])}`, text };
  });
  // Group by today's screen names once, so rendering each table row needs only a lookup.
  const equalFolios = useMemo(() => {
    const names = new Map(items.map(({ key }) => [key, fundNameOf(key)]));
    const groups = new Map<string, Set<string>>();
    const folios = new Map<CasTransaction, Set<string>>();
    for (const [row, own] of equals) {
      const key = JSON.stringify([own.key, names.get(own.fund)]);
      const all = groups.get(key) ?? new Set<string>();
      all.add(own.folio);
      groups.set(key, all);
      folios.set(row, all);
    }
    return folios;
  }, [equals, items, answers, matched, fundChoices]);
  /** Whether another folio has the same fund and a row with this movement, day and amount. */
  const inTwoFolios = (row: CasTransaction) => (equalFolios.get(row)?.size ?? 0) > 1;
  /**
   * Each fund's transactions left out for a reason of their own, with each reversal pair on its own
   * line and each row's place among equal ones. Those left out because Wealthfolio has the same
   * activities, perhaps entered by hand, share a line by kind, day and activity IDs. A gift's two
   * sides count once.
   */
  const leftOutFunds: LeftOutFund[] = (() => {
    if (!counts) return [];
    type Line = { whens: string[]; reason: string; entered?: HandEntry; transactions: Set<PlannedTransaction> };
    const byFund = new Map<string, Omit<LeftOutFund, "label" | "lines"> & { reasons: Map<string | NonNullable<RowOutcome["leftOut"]> | CasTransaction, Line> }>();
    for (const { row, reason } of counts.leftOut) {
      const key = fundKey(row.scheme);
      const fund = byFund.get(key) ?? {
        key,
        name: fundNameOf(key),
        canChange: !!fundOf(key),
        reasons: new Map(),
      };
      const t = row.transaction && planned.get(row.transaction);
      const entered = t?.handEntry;
      // The mapper gives both rows in a reversal pair the same reason object.
      const pair = row.leftOut?.kind === "reversal" ? row.leftOut : undefined;
      // An unmatched reversal is a line of its own too: its advice is about that row.
      const single = !pair && (row.row.type === "REVERSAL" || isBouncedPurchase(row.row)) ? row.row : undefined;
      const by = pair ?? single ?? JSON.stringify(entered ? [entered.kind, row.row.date, [...entered.ids].sort()] : [reason]);
      const line = fund.reasons.get(by) ?? { whens: [], reason, entered, transactions: new Set() };
      const folio = (pair || single) && inTwoFolios(row.row) ? ` · folio ${row.folio.folio}` : "";
      line.whens.push(pair || single ? `${rowDetails(row.row)}${folio}` : rowWhen(row.row));
      if (t?.handEntry) line.transactions.add(t);
      fund.reasons.set(by, line);
      byFund.set(key, fund);
    }
    const funds = [...byFund.values()];
    return funds.map(({ reasons, ...fund }, i) => ({
      ...fund,
      label: `${fund.name.trim()}${nameNumber(funds, i, "fund")}`,
      lines: [...reasons.values()].map(({ whens, reason, entered, transactions }) => ({
        when: list(whens),
        reason: entered ? handEnteredReason(entered, transactions.size) : reason,
      })),
    }));
  })();
  /** How a statement row is told from equal ones: its place, and whether to name its folio. */
  const whichRow = (row: CasTransaction) => ({ place: marker(placeOf(row)), folio: inTwoFolios(row) });
  /** A transaction's fund as the screen names it, with its folio when that fund has an equal row in another. */
  const fundInFolio = (t: PlannedTransaction) =>
    inTwoFolios(t.transaction.rows[0]) ? `${transactionFund(t)}, folio ${t.transaction.folio}` : transactionFund(t);
  /**
   * A fund of the units check after an import as the Review screen names it, and its label there,
   * which tells it from another fund the screen names the same.
   */
  const unitsFund = ({ schemes: [scheme] }: FundUnits) => {
    const key = fundKey(scheme);
    return itemOf.has(key)
      ? { key, name: fundNameOf(key), label: labelOf.get(key)! }
      : { key, name: fundName(readableName(scheme.scheme)) || readableName(scheme.scheme), label: readableName(scheme.scheme) };
  };
  /** A transaction's place among equal rows of its fund and folio on the statement: " (1 of 2)", or "". */
  const transactionPlace = (t: PlannedTransaction) => marker(placeOf(t.transaction.rows[0]));
  // What a possible duplicate's line and buttons name it by: its fund, movement, amount and day.
  const duplicateWords = offered.map((t) => ({
    fund: transactionFund(t), word: statementWord(t), money: amountOf(t.transaction.rows[0]), when: longDate(t.transaction.rows[0].date),
  }));
  const duplicateAccounts = new Set<string>();
  const duplicateAsks: Ask[] = offered.map((t, i) => {
    const key = transactionKey(t);
    const { activity, folio, rows: [first] } = t.transaction;
    const { fund, word, money, when } = duplicateWords[i];
    const row = t.rows.find((r) => r.existingId || r.flagged);
    const there = row && shownById.get(row.existingId ?? row.duplicateOfId ?? "");
    const account = accountName(there?.accountId ?? row?.activity.accountId ?? activity.accountId);
    duplicateAccounts.add(account);
    // An equal question in another folio: its heading, line, buttons and answered line name the folio too.
    const twin = duplicateWords.some((o, j) => offered[j].transaction.folio !== folio && o.fund === fund && o.word === word && o.money === money && o.when === when);
    const says = twin ? `${fund}, folio ${folio}` : fund;
    const inFolio = twin ? ` in folio ${folio}` : "";
    // Equal transactions in this folio: this one's place among them on the statement.
    const place = placeOf(first);
    const which = marker(place);
    const facts: LineFacts = { day: when, units: first.units && dec(first.units).n !== 0n ? `${units(format(abs(dec(first.units))))} units` : undefined, amount: money };
    // The transaction's statement line, with its place.
    const statementLine = [when, capital(rowWord(first)) + which, says, facts.units, money].filter(Boolean).join(" · ");
    const thereFacts = there && ((): LineFacts => {
      const amount = there.amount ?? (there.quantity && there.unitPrice ? format(mul(dec(String(there.quantity)), dec(String(there.unitPrice)))) : null);
      return {
        day: onDay(there.date),
        units: there.quantity && Number(there.quantity) !== 0 ? `${units(format(abs(dec(String(there.quantity)))))} units` : undefined,
        amount: amount ? rupees(format(abs(dec(String(amount))))) : undefined,
      };
    })();
    const thereLine = there && thereFacts && (() => {
      const type = there.activityType === "DIVIDEND" && there.subtype === "DRIP" ? "Reinvested dividend" : WEALTHFOLIO_TYPES[there.activityType] ?? there.activityType;
      const how = there.sourceRecordId?.startsWith(RECORD_PREFIX) ? "imported by this add-on"
        : there.sourceSystem === "CSV" ? "imported from a file" : there.sourceRecordId ? "imported" : "entered by hand";
      return [
        thereFacts.day, type, there.assetName || there.assetSymbol || undefined, thereFacts.units, thereFacts.amount,
        `${how}${there.createdAt ? ` on ${onDay(there.createdAt)}` : ""}`,
      ].filter(Boolean).join(" · ");
    })();
    const evidence = (
      <>
        <p>
          <span className="text-foreground font-medium">On this statement:</span> {statementLine}
        </p>
        <p>
          <span className="text-foreground font-medium">Already in {account}:</span> {thereLine ?? "Wealthfolio reports an equal transaction there."}
        </p>
        <p>{bothRealWords(facts, thereFacts)}</p>
        {place && <p>{placeWords(place, word, money, when)}</p>}
      </>
    );
    return {
      id: `duplicate|${key}`,
      words: {
        title: row?.activity === t.transaction.bank ? `The bank entry for this ${word}${which}${inFolio} may already be in ${account}`
          : `This ${word}${which}${inFolio} may already be in ${account}`,
        line: "",
        main: "Skip this transaction",
        other: `Import it as another ${word}`,
        receipt: (skip) => `${money ? `${money} ` : ""}${word}${which} of ${says} on ${when}: ${skip ? "skipped" : `imported as another ${word}`}`,
        done: (skip) => (skip ? "skipped" : "imported"),
      },
      evidence,
      target: `${says}, ${word}${which}${money ? ` of ${money}` : ""} on ${when}`,
      answer: duplicateAnswers.get(key),
      set: (answer) => setDuplicateAnswers((all) => {
        const next = new Map(all);
        if (answer === undefined) next.delete(key);
        else next.set(key, answer);
        return next;
      }),
    };
  });
  const asks = [...unbalancedAsks, ...duplicateAsks];
  // Equal questions are told apart by number, as elsewhere.
  const targets0 = asks.map((a) => ({ name: a.target }));
  asks.forEach((a, i) => {
    a.target += nameNumber(targets0, i, a.id.startsWith("duplicate|") ? "transaction" : "fund");
  });
  // Under Not included, one line for each question skipped, its folio named where the fund's in two,
  // as its card does. A line needs its fund, to name it. Its Change is named as its question's
  // buttons are, so it keeps its question's number when the other question is answered otherwise.
  const skippedUnbalanced = unbalancedAsks.flatMap(({ answer, fundKey: key, folio, id, target }) => {
    if (answer !== true || !key) return [];
    return [{ id, name: `${fundNameOf(key)}${folio ? `, folio ${folio}` : ""}`, label: target }];
  });
  // Change answer's names, numbered when two answered lines read the same.
  const answerNameOf = new Map(answerNames(asks.map((a) => a.answer === undefined ? undefined : a.words.receipt(a.answer))).map((n, i) => [asks[i].id, n]));
  const openAsks = asks.filter((a) => a.answer === undefined);
  // Fund lines, by box: what the counts say.
  const lines = boxes.flatMap((box) =>
    [...new Set(box.folios.flatMap((f) => f.schemes.map(fundKey)))].map((key) => ({ box, key })),
  );
  const lineState = ({ box, key }: { box: FundsBox; key: string }) => {
    const schemes = box.folios.flatMap((f) => f.schemes.filter((s) => fundKey(s) === key).map((scheme) => ({ folio: f, scheme })));
    const outcomes = (current?.mapping.outcomes ?? []).filter((o) => box.folios.includes(o.folio) && fundKey(o.scheme) === key);
    if (readyLines.has(`${box.key}|${key}`)) return "ready";
    if ((questionKeys.includes(key) && schemes.some(({ folio }) => included(folio))) || schemes.some(({ folio }) => undecidedFolios.includes(folio)) ||
      schemes.some(({ scheme }) => openAsks.some((a) => a.id === `unbalanced|${schemeKey(scheme)}`)) ||
      outcomes.some((o) => {
        const t = o.transaction && planned.get(o.transaction);
        return !!t && (duplicateState(t) === "open" || (t.status === "held" && !skipsHeld(t)));
      })) return "question";
    if (schemes.every(({ folio, scheme }) => target(folio, scheme) && !blockedSchemes.has(scheme)) && outcomes.every((o) => o.transaction && planned.get(o.transaction)?.status === "existing")) return "nothing";
    return "out";
  };
  const states = lines.map(lineState);
  const readyCount = states.filter((s) => s === "ready").length;
  const outCount = states.filter((s) => s === "out").length;

  // Every open question: the account choice and payment checks under Save to, and the questions section's cards.
  const openQuestions: OpenQuestions = { account: accountQuestion, checks: openChecks.length, cards: openKeys.length + openAsks.length, fundsOnly: !openAsks.length };
  const questionCount = questionTotal(openQuestions);
  // What the count includes besides the questions section's cards, which each line that counts them says.
  const countParts = questionParts(openQuestions);
  /** "6 questions left: the account choice and 5 fund questions" */
  const questionsWords = (words: string) => `${plural(questionCount, "question")} ${words}${countParts ? `: ${countParts}` : ""}`;
  const nothing = !accountQuestion && data.folios.every((f) => folioAccount(f) === LEFT_OUT);

  // Ids the focus moves to.
  const ids = {
    heading: id("heading"),
    another: id("another"),
    keep: id("keep-reviewing"),
    summary: id("summary"),
    ready: id("ready"),
    before: id("before"),
    questions: id("questions"),
    question: (key: string) => id(`q-${key}`),
    answerButton: (key: string) => id(`answer-${key}`),
    picker: (key: string) => id(`picker-${key}`),
    changePanel: (rowId: string) => id(`change-panel-${rowId}`),
    row: (row: FundRow, item = row.item) => ({ change: id(`change-${row.id}${item.key === row.item.key ? "" : `-${item.key}`}`) }),
    ask: (askId: string) => id(`ask-${sha256(askId)}`),
    askAnswer: (askId: string) => id(`ask-answer-${sha256(askId)}`),
    check: (checkId: string) => id(`check-${checkId}`),
    checkChange: (checkId: string) => id(`check-change-${checkId}`),
    showAll: id("show-all"),
    every: id("every"),
    notCreated: id("not-created"),
    savedMeanwhile: id("saved-meanwhile"),
  };
  // The accounts the last import couldn't create, while something still goes to them.
  const missingNow = notCreated.filter((n) => data.folios.some((f) => accountOf(f) === n.accountId));

  /** The select a folio's account question is answered in. */
  const questionKey = (folio: CasFolio) => {
    if (folioState(folio) === "conflict") return bankChoiceOf(folio).key;
    if (!folioAccount(folio)) return valueOf(folioKey(folio)) === null ? folioKey(folio) : (aboveOf(folio) ?? folioKey(folio));
    return bankChoiceOf(folio).key;
  };
  /** Focuses a folio's account question, the first one by default, opening its box's folios when it's there. */
  const focusAccountQuestion = (force = false, origin?: Element | null, folio = undecidedFolios[0]) => {
    if (!folio) return;
    const key = questionKey(folio);
    const box = boxOf(folio);
    if (key !== box.key && key !== bankKey(box.key)) setOpen(`part:${box.key}`, true);
    focusSoon(key, force, origin);
  };
  const focusCheck = (check: BankCheckModel, force = false, origin?: Element | null) => {
    if (!boxKeys.has(check.anchor.replace(/^bank-/, ""))) {
      const folio = data.folios.find((f) => bankKey(folioKey(f)) === check.anchor);
      if (folio && boxOf(folio).pan) setOpen(`part:${boxOf(folio).key}`, true);
    }
    focusSoon(ids.check(check.id), force, origin);
  };
  const askStop = (ask: Ask): QuestionStop => ({
    id: `ask|${ask.id}`,
    open: ask.answer === undefined,
    go: (force, origin) => focusSoon(ids.ask(ask.id), force, origin),
  });
  /**
   * Every question in the order it's shown, answered ones too: under Save to, each box's and then
   * each of its folios' account and bank account, with the payment checks under the bank account
   * they're for; then the funds to match, the funds whose rows don't add up and possible duplicates.
   */
  const questionOrder = (): QuestionStop[] => [
    ...boxes.flatMap((box) => [box.key, bankKey(box.key), ...(box.pan ? folioChoices(box.folios).flatMap(({ key }) => [key, bankKey(key)]) : [])])
      .flatMap((key) => [
        ...undecidedFolios.filter((f) => questionKey(f) === key).slice(0, 1).map((folio): QuestionStop => ({
          id: `account|${key}`,
          open: true,
          go: (force, origin) => focusAccountQuestion(force, origin, folio),
        })),
        ...checks.filter((c) => c.anchor === key).map((check): QuestionStop => ({
          id: `check|${check.id}`,
          open: !answerOf(check),
          go: (force, origin) => focusCheck(check, force, origin),
        })),
      ]),
    ...items.map((item): QuestionStop => ({
      id: `fund|${item.key}`,
      open: openKeys.includes(item.key),
      go: (force, origin) => focusSoon(ids.question(item.key), force, origin),
    })),
    ...asks.map(askStop),
  ];
  const firstOpen = () => questionOrder().find((q) => q.open);
  const nextQuestion = () => {
    const first = firstOpen();
    if (first) first.go(true);
    else focusSoon(ids.summary, true);
  };

  // As "Reading the statement…" ends: says what's still looked up, until the first searches are done.
  useEffect(() => {
    if (lookingUp.length) announce(`Looking up ${plural(lookingUp.length, "fund")}…`);
  }, []);
  // Says what the first searches found, once they're all done.
  const initial = useRef<readonly string[] | null>(questionKeys);
  useEffect(() => {
    const keys = initial.current;
    if (!keys || !current || lookingUp.length || keys.some((key) => !searched.current.has(key))) return;
    initial.current = null;
    const found = keys.filter((key) => matched[key]).length;
    announce(`${found ? `${plural(found, "fund")} found automatically on AMFI. ` : ""}${questionCount ? `${questionsWords("for you")}.` : "No questions for you."}`);
  });
  // Once AMFI is turned on, the open questions are searched again: says how many it matched.
  const amfiFocus = useRef<Element | null>(null);
  const amfiBatch = useRef<{ keys: string[]; origin: Element | null } | null>(null);
  const amfiSeen = useRef(amfi.searches);
  useEffect(() => {
    if (amfiSeen.current !== amfi.searches) {
      amfiSeen.current = amfi.searches;
      amfiBatch.current = openKeys.length ? { keys: openKeys, origin: amfiFocus.current } : null;
      amfiFocus.current = null;
      return;
    }
    const batch = amfiBatch.current;
    if (!batch) return;
    if (!current || lookingUp.length || batch.keys.some((key) => searches.get(key).auto?.status === "searching")) return;
    amfiBatch.current = null;
    const found = batch.keys.filter((key) => matched[key]).length;
    announce(`AMFI added: ${plural(found, "fund")} matched. ${questionCount ? `${questionsWords(questionCount === 1 ? "remains" : "remain")}.` : "No questions remain."}`);
    const first = firstOpen();
    if (first) first.go(false, batch.origin);
    else focusSoon(ids.summary, false, batch.origin);
  });

  /** What the bar's status says once every question is answered. */
  const allAnswered = () => `All questions answered.${(counts?.toImport || counts?.importedDuplicates) && !editor ? " Ready to import." : ""}`;
  // The question just answered, until the plan is worked out again with its answer.
  const afterAnswer = useRef<string | null>(null);
  const afterChange = useRef<string | null>(null);
  useEffect(() => {
    if (!current) return;
    const changed = afterChange.current;
    if (changed) {
      afterChange.current = null;
      const row = rows.find((r) => r.items.some((i) => i.key === changed));
      focusSoon(row ? ids.row(row, itemOf.get(changed)!).change : rows.length ? ids.ready : ids.summary);
    }
    const from = afterAnswer.current;
    if (!from) return;
    afterAnswer.current = null;
    // On to the next open question below the one answered, or the first above it when none is left
    // below; with none left, to the bar's summary.
    // Changed evidence can reopen the question just answered.
    const next = nextOpen(questionOrder(), from) ?? firstOpen();
    if (next) return next.go();
    if (lookingUp.length) return focusSoon(ids.questions);
    focusSoon(ids.summary);
    announce(allAnswered());
  });

  /** A rare question's answer: the focus moves on once the plan is worked out again with it. */
  const answerAsk = (ask: Ask, main: boolean) => {
    if (staleQuestions) return;
    ask.set(main);
    afterAnswer.current = askStop(ask).id;
  };
  const reopenAsk = (ask: Ask) => {
    ask.set(undefined);
    focusSoon(ids.ask(ask.id));
  };
  const answer = (key: string, choice: FundChoice) => {
    setAnswers((all) => ({ ...all, [key]: choice }));
    setFromQuestion((all) => new Set(all).add(key));
    setHandled((all) => new Set(all).add(key));
    setTouched((all) => new Set(all).add(key));
    searches.settle(key);
    // A fund's question below this one is there whatever the answer; any other question waits for
    // the plan, which the answer can change.
    const from = `fund|${key}`;
    const order = questionOrder();
    const below = order.slice(order.findIndex((q) => q.id === from) + 1).find((q) => q.open);
    if (below?.id.startsWith("fund|")) {
      afterAnswer.current = null;
      below.go();
    } else {
      afterAnswer.current = from;
    }
  };
  // A fund reopened before this read looked it up, until its lookup is done.
  const reopenedLookup = useRef<string | null>(null);
  useLayoutEffect(() => {
    const reopenedKey = reopenedLookup.current;
    if (!reopenedKey || lookingUp.includes(reopenedKey)) return;
    reopenedLookup.current = null;
    // In the commit that shows the question, however long the lookup took: its heading gets the focus
    // only from the bar's summary, in the active frame.
    if (!openKeys.includes(reopenedKey) || !document.hasFocus() || document.activeElement?.id !== ids.summary) return;
    const heading = document.getElementById(ids.question(reopenedKey));
    heading?.focus();
    heading?.scrollIntoView?.({ block: "nearest" });
  });
  // Check the summary's focus before other Review moves in the same commit, such as Try again.
  const { said, announce, announceWhile, focusSoon } = useReviewFocus();

  const lookupText = `Looking up ${plural(lookingUp.length, "fund")}…`;
  // A reopened fund has an answer entry with no choice. More than one can still be looking up.
  const reopenedLookupCount = lookingUp.some((key) => key in answers) ? lookingUp.length : 0;
  const lookupAnnouncement = useRef<{ count: number; error: typeof prepareError; clear?: () => boolean }>({ count: 0, error: null });
  useLayoutEffect(() => {
    const previous = lookupAnnouncement.current;
    const cleared = previous.clear?.();
    const newError = prepareError !== previous.error ? prepareError : null;
    // A new error already announced. Add the count only if a later message hasn't replaced it.
    const sayLookup = reopenedLookupCount && (newError ? newError.clear() : cleared || reopenedLookupCount > previous.count);
    const message = prepareError ? `${lookupText} ${prepareError.message}` : lookupText;
    // Once the lookups end, the error that's still there is said again, and taken back if it goes
    // before it's read out, as when the folio is left out.
    const clear = sayLookup
      ? announceWhile(message)
      : !reopenedLookupCount && cleared && prepareError ? announceWhile(prepareError.message) : undefined;
    lookupAnnouncement.current = { count: reopenedLookupCount, error: prepareError, clear };
  }, [reopenedLookupCount, prepareError]);

  const reopen = (key: string) => {
    if (busyEditor(`answer-${key}`)) return;
    reopenedLookup.current = null;
    setAnswers((all) => ({ ...all, [key]: undefined }));
    if (searched.current.has(key) || !foliosOf(key).some(included)) return focusSoon(ids.question(key));
    // Its choice was remembered, so this read didn't look the fund up, and its question shows once the
    // lookup is done. Meanwhile the focus waits on the bar's summary, which says so.
    reopenedLookup.current = key;
    focusSoon(ids.summary, false, document.activeElement);
  };
  // A payment check's answer doesn't change the plan, so the focus moves on at once.
  const answerCheck = (check: BankCheckModel, linked: boolean) => {
    const shown = new Map(check.pairs.map((p) => [p.entry.id, { entry: p.entry, facts: current!.facts.get(p.entry.id)! }]));
    setCheckAnswers((all) => ({ ...all, [check.id]: { linked, signature: check.signature, shown } }));
    const receipt = `${checkReceipt(check, linked ? check.pairs.filter((p) => tickedOf(check).has(p.key)).length : 0)}.`;
    const next = nextOpen(questionOrder(), `check|${check.id}`);
    if (next) {
      next.go();
      announce(receipt);
    } else if (lookingUp.length) {
      focusSoon(ids.questions);
      announce(`${receipt} Looking up ${plural(lookingUp.length, "fund")}…`);
    } else {
      focusSoon(ids.summary);
      announce(`${receipt} ${allAnswered()}`);
    }
  };

  // One edit at a time: asking for another goes back to the open one.
  const busyEditor = (wanted: string) => {
    if (!editor || editor.rowId + editor.itemKey === wanted) return false;
    setNag(true);
    focusSoon(ids.changePanel(editor.rowId), false, document.activeElement);
    announce("Save or cancel this edit first.");
    return true;
  };
  const closeEditor = (focusId?: string) => {
    if (focusId && editor) setTouched((all) => new Set(all).add(editor.itemKey));
    setEditor(null);
    setNag(false);
    if (focusId) focusSoon(focusId, false, document.activeElement);
  };
  const openEditor = (rowId: string, item: FundItem, name: string, returnTo: string) => {
    if (busyEditor(rowId + item.key)) return;
    if (editor) return closeEditor(returnTo);
    setNag(false);
    setEditor({ rowId, itemKey: item.key, name });
    focusSoon(ids.changePanel(rowId), false, document.activeElement);
  };
  const change = (item: FundItem, choice: FundChoice) => {
    setAnswers((all) => ({ ...all, [item.key]: choice }));
    setHandled((all) => new Set(all).add(item.key));
    setTouched((all) => new Set(all).add(item.key));
    searches.settle(item.key);
    afterChange.current = item.key;
    closeEditor();
    announce(`${labelOf.get(item.key)}: ${answerWords(item, choice)}.`);
  };
  /** A fund's Change panel: its search in place, with Skip and Cancel. */
  const changePanel = (rowId: string, item: FundItem, returnTo: string) => (
    <div id={ids.changePanel(rowId)} data-focus-first="true" tabIndex={-1} className="grid gap-3 rounded-lg border p-4">
      <p className="text-muted-foreground text-sm">On your statement: {item.name}</p>
      {nag && <p className="text-warning text-sm">Save or cancel this edit first.</p>}
      <Picker
        item={item}
        label={labelOf.get(item.key)!}
        search={searches.get(item.key)}
        searches={searches}
        base={ids.picker(`change-${item.key}`)}
        onUse={(fund) => change(item, { fund })}
      >
        <Button type="button" variant="outline" aria-label={`Skip this fund: ${labelOf.get(item.key)}`} onClick={() => change(item, { leftOut: true })}>
          Skip this fund
        </Button>
        <Button type="button" variant="ghost" aria-label={`Cancel the change to ${labelOf.get(item.key)}`} onClick={() => closeEditor(returnTo)}>
          Cancel
        </Button>
      </Picker>
    </div>
  );
  const handlers: FundRowHandlers = {
    ids: ids.row,
    label: (row, item) => `${labelOf.get(item.key)!} in ${accountName(row.group.accountId)}`,
    changing: editor?.rowId,
    changingItem: editor?.itemKey,
    changingAssetId: editor
      ? labelAssetId(rows.find((row) => row.id === editor.rowId)?.fund) ?? labelAssetId(fundOf(editor.itemKey))
      : undefined,
    nag,
    onChange: (row, item = row.item) => openEditor(row.id, item, item.key === row.item.key ? row.name : item.name, ids.row(row, item).change),
    changePanel: (row) => {
      const item = itemOf.get(editor?.itemKey ?? row.item.key)!;
      return changePanel(row.id, item, ids.row(row, item).change);
    },
  };
  // Keep Change on its fund's shown line after the plan settles, or close it if none remains.
  useEffect(() => {
    if (!editor || !current) return;
    const shown = [
      ...rows.filter((r) => r.items.some((i) => i.key === editor.itemKey)).map((r) => r.id),
      ...(leftOutFunds.some((f) => f.key === editor.itemKey && f.canChange) ? [`left|${editor.itemKey}`] : []),
    ];
    if (shown.includes(editor.rowId)) return;
    if (shown[0]) setEditor({ ...editor, rowId: shown[0] });
    else closeEditor();
  });

  // Account choices: a change of where something goes clears what only it needed.
  const chooseAccount = (key: string, chosen: string) => {
    // None in a folio's own box is `NO_BANK`, like a row's None, and is remembered so. A PAN's box's
    // None stays empty, like no choice.
    const value = !chosen && ownBankKeys.has(key) ? NO_BANK : chosen;
    const after = (k: string) => (k === key ? value : valueOf(k));
    setPicks((all) => ({ ...all, [key]: value }));
    // A rename goes with its new account.
    if (renaming?.key === key && value !== proposedId(key)) setRenaming(null);
    // Answers and typed searches of funds no longer imported go.
    const dropped = items.filter((item) => foliosOf(item.key).every((f) => folioState(f, after) === "out")).map((i) => i.key);
    if (dropped.length) {
      setAnswers((all) => Object.fromEntries(Object.entries(all).filter(([k]) => !dropped.includes(k))));
      setFromQuestion((all) => new Set([...all].filter((k) => !dropped.includes(k))));
      for (const k of dropped) searches.settle(k);
      if (editor && dropped.includes(editor.itemKey)) closeEditor();
    }
  };

  const searchChanges = items.filter((item) => {
    const s = searches.get(item.key);
    return !!s.text.trim() || !!s.typed || !!s.picked;
  }).length;
  const changes =
    Object.entries(picks).filter(([key, value]) => value !== (accountChoices[key] ?? (boxKeys.has(key) ? null : ""))).length +
    Object.keys(answers).length + duplicateAnswers.size + unbalancedAnswers.size + Object.keys(checkAnswers).length + Object.values(ticks).filter((t) => t.changed).length +
    searchChanges + (editor ? 1 : 0) + Object.keys(renamed).length + (renaming ? 1 : 0);

  const remember = () => {
    // A choice in place of an ignored one is remembered even when it's the same as having none.
    // A new account is remembered once it's created.
    const accountsChanged = Object.entries(picks).filter(([key, value]) => !isProposed(value) && (value !== (accountChoices[key] ?? "") || key in ignored));
    const funds = [
      ...Object.entries(matched).filter(([key]) => !(key in answers)).map(([key, fund]) => [key, { fund }] as [string, FundChoice]),
      ...Object.entries(answers).flatMap(([key, choice]) => (choice ? [[key, choice] as [string, FundChoice]] : [])),
    ];
    onRemember({ accounts: accountsChanged, funds });
  };

  // Rename edits a new account's name in place; its field and Rename button take the focus in turn.
  const renameIds = (key: string) => ({ rename: id(`rename-${key}`), field: id(`rename-field-${key}`) });
  const goToRename = (key: string) => {
    const box = boxKeys.has(key) ? undefined : boxes.find((b) => b.folios.some((f) => folioKey(f) === key));
    if (box) setOpen(`part:${box.key}`, true);
    focusSoon(renameIds(key).field, true);
  };
  const newLine = (key: string, label: string) => (
    <NewAccountLine
      proposed={proposed(key)}
      label={label}
      created="import"
      ids={renameIds(key)}
      editing={renaming?.key === key ? renaming : undefined}
      onRename={() => {
        if (renaming) {
          announce("Save or cancel the new account name first.");
          return goToRename(renaming.key);
        }
        setRenaming({ key, draft: proposed(key).name });
        focusSoon(renameIds(key).field, true);
      }}
      onDraft={(draft) => setRenaming((r) => r && { ...r, draft })}
      onSave={() => {
        if (!renaming) return;
        const problem = nameProblem(renaming.draft, allAccounts.map((a) => a.name),
          Object.entries({ ...tried.current, ...renamed }).filter(([other]) => other !== key).map(([, typed]) => typed),
          [...labels.values()].map((l) => l.text));
        if (problem) {
          setRenaming({ ...renaming, error: problem });
          announce(problem);
          focusSoon(renameIds(key).field, true);
          return;
        }
        const name = renaming.draft.trim();
        setRenamed((all) => ({ ...all, [key]: name }));
        setRenaming(null);
        announce(`The new account will be called ${name}.`);
        focusSoon(renameIds(key).rename, true);
      }}
      onCancel={() => {
        setRenaming(null);
        focusSoon(renameIds(key).rename, true);
      }}
    />
  );

  // A row or transaction with each new account this review created in place of its proposed ID.
  const inCreated = (row: ActivityImport): ActivityImport => {
    const account = row.accountId ? created.current.get(row.accountId) : undefined;
    return account ? { ...row, accountId: account.id } : row;
  };
  const transactionInCreated = (t: PlannedTransaction): PlannedTransaction => {
    const tr = t.transaction;
    return {
      ...t,
      transaction: {
        ...tr,
        activity: inCreated(tr.activity),
        cash: tr.cash && inCreated(tr.cash),
        bank: tr.bank && inCreated(tr.bank),
        arriving: tr.arriving && { ...tr.arriving, activity: inCreated(tr.arriving.activity) },
        receiving: tr.receiving && { ...tr.receiving, activity: inCreated(tr.receiving.activity) },
      },
      rows: t.rows.map((r) => ({ ...r, activity: inCreated(r.activity) })),
    };
  };

  // What the review chose when it imported, for Try again and Check again: the plan behind it can
  // change once accounts exist.
  const reviewedRef = useRef<{ target: typeof target; groups: typeof groups; fundsIn: typeof fundsIn; pointing: Map<string, string[]> } | null>(null);
  /** The accounts a part's rows go to, as the review names them. */
  const needs = (p: Part) => new Set(p.rows.flatMap((r) => (r.accountId ? [r.accountId] : [])));
  /** The fund accounts a part is counted in: its trade's, and the receiving side's of a gift between two. */
  const fundAccounts = (p: Part) =>
    [p.t.transaction.activity.accountId, p.t.transaction.receiving?.activity.accountId].flatMap((a) => (a ? [a] : []));
  /** The new accounts a part needs that Wealthfolio hasn't created. */
  const waitsFor = (p: Part) => [...needs(p)].filter((accountId) => isProposed(accountId) && !created.current.has(accountId));

  /** Creates the new accounts `ids` names that this review hasn't; returns those Wealthfolio didn't create. */
  const createAccounts = async (ids: string[], made: Account[], remembered: [string, string][]) => {
    const missing: NotCreated[] = [];
    for (const accountId of ids) {
      if (created.current.has(accountId)) continue;
      const name = accountName(accountId);
      let account: Account;
      try {
        account = await api.accounts.create(newAccount(name, "TRANSACTIONS"));
      } catch (e) {
        api.logger.error(`Couldn't create the account ${name}: ${String(e)}`);
        // Its name stays as shown while other new accounts take theirs.
        tried.current[proposalKey(accountId)] = name;
        missing.push({ accountId, name, error: String(e) });
        continue;
      }
      // Its ID is checked before it's recorded or used: one the review knows already stops the import.
      try {
        createdId(account, [...accounts, ...allAccounts, ...created.current.values()].map((a) => a.id));
      } catch (e) {
        unusable.current.add(accountId);
        throw e;
      }
      created.current.set(accountId, account);
      made.push(account);
      // The choices that pointed at it are remembered now that it exists.
      for (const key of reviewedRef.current?.pointing.get(accountId) ?? []) remembered.push([key, account.id]);
    }
    return missing;
  };

  /** Whether all of a part's rows went in, as Wealthfolio answered. */
  const landed = (p: Part, result: ImportActivitiesResult) => {
    if (!result.summary.success) return false;
    const back = new Map(result.activities.map((a) => [a.lineNumber, a]));
    return p.rows.every((r) => {
      const a = back.get(r.lineNumber);
      return !!a && !Object.keys(a.errors ?? {}).length && (!!r.forceImport || !(a.duplicateOfId || a.duplicateOfLineNumber));
    });
  };

  /**
   * Sends transactions: creates the new accounts they need (only `only`, for an account's Try again),
   * checks the rows for accounts created now, imports what's ready in one go, then uses the bank
   * entries chosen once their trades are in. A transaction that needs an account Wealthfolio didn't
   * create waits whole, with both sides of a gift and a trade's bank transfer; so does each one
   * Wealthfolio didn't import. One Wealthfolio refuses stays out, with its message. `duplicates` are
   * those of an import Wealthfolio refused because it has some of it now, saved since its check.
   * Throws a `PlanBug`, writing nothing more, when the transactions aren't what `approval` says or
   * the rows as sent contradict each other.
   */
  const sendParts = async (parts: Part[], approval: Approval, made: Account[], remembered: [string, string][], timeZone: string, only?: string) => {
    checkParts(parts, approval.approved, approval.expected, approval.excluded);
    const needed = [...new Set(parts.flatMap(waitsFor))];
    if (needed.some((accountId) => unusable.current.has(accountId))) {
      throw new PlanBug("Wealthfolio answered an earlier request for a new account with an ID the review can't use.");
    }
    const missing = await createAccounts(needed.filter((a) => !only || a === only), made, remembered);
    const held = parts.filter((p) => waitsFor(p).length > 0);
    let ready = parts.filter((p) => !held.includes(p));
    const refused: ActivityImport[] = [];
    let result: ImportActivitiesResult = EMPTY;
    let sent: ActivityImport[] = [];
    let failed = false;
    let duplicates: Part[] = [];
    // The bank entries checked with the rows sent, which the links use.
    let entries = new Map<Part, NonNullable<Part["entry"]>>();
    try {
      // Rows for an account this review created are checked there before anything is imported.
      const fresh = ready.flatMap((p) => p.rows.filter((r) => isProposed(r.accountId)).map((row) => ({ p, row })));
      if (fresh.length) {
        const answers = await api.activities.checkImport(fresh.map((f) => inCreated(f.row)));
        const out = new Set<Part>();
        const rejected = new Map<ActivityImport, ActivityImport>();
        fresh.forEach(({ p, row }, i) => {
          const answer = answers[i];
          if (answer && answer.isValid !== false && !Object.keys(answer.errors ?? {}).length) return;
          out.add(p);
          rejected.set(row, {
            ...inCreated(row), isValid: false,
            errors: Object.keys(answer?.errors ?? {}).length ? answer!.errors : {
              general: [answer ? "Wealthfolio can't import this row." : "Wealthfolio didn't check this row."],
            },
          });
        });
        refused.push(...[...out].flatMap((p) => p.rows.map((row) => rejected.get(row) ?? {
          ...inCreated(row), isValid: false,
          errors: { general: ["Another row of this transaction was rejected, so none of it was imported."] },
        })));
        ready = ready.filter((p) => !out.has(p));
      }
      while (ready.length) {
        sent = ready.flatMap((p) => p.rows.map(inCreated));
        // The rows as sent, with each new account's ID, and the bank entries their cash goes to.
        checkRows(sent, true);
        entries = new Map(ready.flatMap((p) => (p.entry ? [[p, p.entry] as const] : [])));
        checkBankEntries([...entries].map(([p, entry]) => ({ t: transactionInCreated(p.t), entry: entry.row, entryId: approval.approved.get(p.t)?.entryId })), true);
        result = await api.activities.import(sent);
        if (result.summary.success) break;
        api.logger.error(`Wealthfolio didn't import the transactions: ${(result.summary as { errorMessage?: string }).errorMessage ?? "no reason given"}`);
        const errors = new Map(result.activities.filter((a) => Object.keys(a.errors ?? {}).length).map((a) => [a.lineNumber, a]));
        const out = ready.filter((p) => p.rows.some((r) => errors.has(r.lineNumber)));
        if (!out.length) {
          failed = true;
          break;
        }
        // Validation saved nothing: leave each refused transaction out whole, then send the rest.
        // Each failed attempt removes at least one transaction, so this always ends.
        for (const p of out) {
          refused.push(...p.rows.map((row) => errors.get(row.lineNumber) ?? {
            ...inCreated(row), isValid: false,
            errors: { general: ["Another row of this transaction was rejected, so none of it was imported."] },
          }));
        }
        ready = ready.filter((p) => !out.includes(p));
        sent = [];
        result = EMPTY;
      }
    } catch (e) {
      if (e instanceof PlanBug) throw e;
      api.logger.error(`Wealthfolio didn't import the transactions: ${String(e)}`);
      failed = true;
      // Nothing of it was saved, but Wealthfolio now has some of it, from another import.
      if (isDuplicateActivity(e)) duplicates = ready;
    }
    if (failed) {
      // Nothing went in: what wasn't refused waits for Try again, as it was.
      const out = new Set(refused.map((r) => r.lineNumber));
      held.push(...parts.filter((p) => !held.includes(p) && !p.rows.some((r) => out.has(r.lineNumber))));
      ready = [];
      sent = [];
      result = EMPTY;
    }
    if (refused.length) {
      // Reported as rows Wealthfolio rejected.
      const summary = result.summary;
      result = {
        ...result,
        activities: [...result.activities, ...refused],
        summary: { ...summary, total: (summary.total ?? 0) + refused.length, skipped: (summary.skipped ?? 0) + refused.length },
      };
    }
    const done = ready.filter((p) => landed(p, result));
    // Each bank entry used, once its transaction's trade is in.
    const links: BankLink[] = [];
    for (const p of ready.filter((p) => entries.has(p))) {
      const entry = entries.get(p)!;
      const line = p.t.transaction.activity.lineNumber;
      const trade = result.activities.find((a) => a.lineNumber === line);
      const wasForced = sent.some((r) => r.lineNumber === line && r.forceImport);
      const ok = trade && !Object.keys(trade.errors ?? {}).length && (wasForced || !(trade.duplicateOfId || trade.duplicateOfLineNumber));
      links.push({
        transaction: p.t,
        bankRow: entry.row,
        day: bankDay(entry.row, p.t, timeZone),
        facts: entry.facts,
        ...(ok
          ? await reuseBankEntry(api, transactionInCreated(p.t), entry.row, entry.facts, timeZone)
          : { error: "The trade wasn't imported, so the bank's entry was left as it is.", stage: "trade" as const, changes: [], warnings: [] }),
      });
    }
    for (const link of links) if (link.error) api.logger.error(link.error);
    if (sent.length || links.length) {
      invalidateQueries(api, QueryKeys.ACTIVITY_DATA);
      invalidateQueries(api, QueryKeys.ACTIVITIES);
    }
    return { missing, held, done, result, sent, links, failed, duplicates };
  };

  /**
   * Each fund's units, read back from Wealthfolio, in the accounts that got all their transactions:
   * a fund whose account wasn't created, or whose transactions wait, isn't checked.
   */
  const checkClosing = async (state: Imported): Promise<FundUnits[]> => {
    const reviewed = reviewedRef.current!;
    const blocked = new Set(state.parts.filter((p) => !state.done.has(p)).flatMap((p) => [...fundAccounts(p), ...waitsFor(p)]));
    const saved = new Set([...state.done].flatMap(fundAccounts));
    const inAccount = (f: CasFolio, s: CasScheme) => {
      const t = reviewed.target(f, s);
      if (!t || (isProposed(t.accountId) && !created.current.has(t.accountId))) return undefined;
      return { ...t, accountId: created.current.get(t.accountId)?.id ?? t.accountId };
    };
    // Only funds this import sent transactions for: one whose rows all wait isn't checked.
    const touched = new Set(reviewed.groups.filter((g) => g.sent > 0 && saved.has(g.accountId) && !blocked.has(g.accountId))
      .flatMap((g) => g.schemes.map((s) => s.scheme)));
    const accountIds = [...new Set(data.folios.flatMap((f) => f.schemes.flatMap((s) => {
      const t = touched.has(s) ? inAccount(f, s) : undefined;
      return t ? [t.accountId, ...(t.bankAccountId ? [t.bankAccountId] : [])] : [];
    })))];
    if (!accountIds.length) return [];
    const after = (await Promise.all(accountIds.map((accountId) => api.activities.getAll(accountId)))).flat();
    const targetOf = (f: CasFolio, s: CasScheme) => (touched.has(s) ? inAccount(f, s) : undefined);
    const funds = await reviewed.fundsIn(after, (assetId) => api.assets.getProfile(assetId), targetOf);
    const closing = closingUnits(data, targetOf, after, funds, await engineTimeZone(api.settings));
    // A Yahoo Finance choice made from a new listing has no asset ID, and Wealthfolio can save its asset
    // priced from its default source. The asset `fundsIn` found for it, with the choice's symbol,
    // exchange and type, goes with the choice for its price label alone: imports still match the asset
    // by its symbol and exchange.
    const byRef = new Map([...funds].map(([assetId, ref]) => [ref, assetId]));
    const priced = new Map<string, ChosenFund>();
    for (const folio of data.folios) {
      for (const scheme of folio.schemes) {
        const asset = targetOf(folio, scheme)?.asset;
        if (!asset || asset.assetId || asset.providerId?.trim() !== YAHOO) continue;
        const assetId = byRef.get(fundRef(asset.symbol, asset.exchangeMic));
        if (assetId) priced.set(fundKey(scheme), { ...asset, priceAssetId: assetId });
      }
    }
    if (priced.size) onPriceAssets([...priced]);
    return closing;
  };

  /** Runs the units check for what's imported; one that fails says so, with Check again. */
  const runCheck = async (state: Imported) => {
    let closing: ClosingCheck;
    try {
      closing = await checkClosing(state);
    } catch (e) {
      api.logger.error(`Couldn't check the units in Wealthfolio: ${String(e)}`);
      closing = "failed";
    }
    setImported({ ...(latestImported.current ?? state), closing });
    return closing;
  };

  /**
   * Imports the transactions the review approved: each new account first, then what's ready in one
   * go. A transaction that needs an account Wealthfolio didn't create waits, and so does each one it
   * didn't import, and each account's Try again goes on from what waits for it, with the review as it
   * was. Try again never creates an account twice, nor imports a transaction or adds a transfer again.
   * When nothing went in, the review stays as it was, with Try again.
   */
  const runImport = async () => {
    // Only what was reviewed and answered is imported.
    if (!current || !canImport) return;
    remember();
    // Firefox keeps the focus on the pressed button while it's disabled; the others drop it.
    const pressed = document.activeElement;
    setBusy("import");
    setError("");
    setNotCreated([]);
    setSavedMeanwhile(false);
    const made: Account[] = [];
    const nowRemembered: [string, string][] = [];
    // The review stays as it was, its alert saying why, and the focus goes there.
    const stay = () => focusSoon(ids.notCreated, false, pressed);
    try {
      // What the review approved: the transactions it sends, the possible duplicates imported anyway,
      // and the bank entry chosen for each transaction's cash.
      const approval: Approval = {
        approved: new Map(sentPlan.map((t) => [t, { importAnyway: forced(t), ...(reused(t) && { entryId: matches.get(t)?.id }) }])),
        expected: sentPlan,
      };
      // Re-read what the user accepted, even when revisiting refreshed the plan behind the receipt.
      const approved = new Map(checks.flatMap((c) => answerOf(c)?.linked ? [...answerOf(c)!.shown] : []));
      const chosen = checkBankEntries(sentPlan.filter(reused).map((t) => {
        const entryId = approval.approved.get(t)?.entryId;
        return { t, entry: entryId === undefined ? undefined : approved.get(entryId)?.entry, entryId };
      }));
      const shownFacts = new Map([...approved].map(([entryId, shown]) => [entryId, shown.facts]));
      let checked: Awaited<ReturnType<typeof recheckEntries>>;
      try {
        checked = await recheckEntries(api, chosen, shownFacts, accountName, current.timeZone);
      } catch (e) {
        api.logger.error(`Couldn't read the bank entries chosen again: ${String(e)}`);
        setError(RECHECK_FAILED);
        return stay();
      }
      if (checked.stale.length) {
        setStale(checked.stale);
        const latest = checked;
        const disclosed = new Set(latest.stale.map((s) => s.before.id));
        setCheckAnswers((all) => {
          let next = all;
          for (const check of checks) {
            const answer = next[check.id];
            if (!answer?.linked || answer.signature !== check.signature) continue;
            const shown = new Map(answer.shown);
            for (const pair of check.pairs) {
              const entry = latest.current.get(pair.t);
              if (entry && disclosed.has(entry.id)) shown.set(entry.id, { entry, facts: latest.facts.get(entry.id)! });
            }
            next = { ...next, [check.id]: { ...answer, shown } };
          }
          return next;
        });
        cache.current = { reads: new Map() };
        setGeneration((n) => n + 1);
        return;
      }
      setStale(null);
      const parts = plan.flatMap((t): Part[] => {
        const rows = importRows([t], forced, reused);
        if (!rows.length) return [];
        const row = reused(t) ? checked.current.get(t) : undefined;
        return [{ t, rows, entry: row && { row, facts: checked.facts.get(row.id)! } }];
      });
      const pointing = new Map<string, string[]>();
      for (const key of new Set([...boxes.map((b) => b.key), ...data.folios.map(folioKey)])) {
        const value = valueOf(key);
        if (isProposed(value)) pointing.set(value, [...(pointing.get(value) ?? []), key]);
      }
      reviewedRef.current = { target, groups, fundsIn, pointing };

      const run = await sendParts(parts, approval, made, nowRemembered, current.timeZone);
      if (run.duplicates.length) {
        // Nothing went in, but Wealthfolio has some of it now, saved since its check. The plan is
        // worked out again from fresh reads, as Try again does, before another import: what's there
        // is no longer sent, and answers stay where their evidence is unchanged.
        setNotCreated(run.missing);
        setSavedMeanwhile(true);
        cache.current = { reads: new Map() };
        setAttempt((n) => n + 1);
        return focusSoon(ids.savedMeanwhile, false, pressed);
      }
      if (!run.done.length && !run.result.activities.length) {
        // Nothing went in: the review stays as it was, saying why.
        setNotCreated(run.missing);
        if (run.failed) setError(IMPORT_FAILED);
        return stay();
      }
      const state: Imported = {
        result: run.result, sent: run.sent, parts, done: new Set(run.done), held: run.held, found: [], recheck: new Set(), links: run.links, closing: undefined, timeZone: current.timeZone,
        approved: approval.approved,
      };
      setImported(state);
      await runCheck(state);
      const imported = run.done.length;
      const summary = imported === parts.length
        ? `${plural(imported, "transaction")} imported.`
        : `${imported} of ${plural(parts.length, "transaction")} imported.`;
      announce([
        summary,
        ...outcomesOf(state).filter((a) => a.state !== "imported").map((a) => `${outcomeWords(a)}${a.retryable ? ` Try again for ${a.name}.` : ""}`),
        ...run.links.filter((l) => l.stage).map((l) => `${linkLine(l, fundInFolio, transactionPlace)}${canRetryLink(l) ? " Try again to link the bank entry." : ""}`),
        ...(latestImported.current?.closing === "failed" ? ["Saved, but the units couldn't be checked in Wealthfolio. Check again."] : []),
      ].join(" "));
    } catch (e) {
      api.logger.error(`The import stopped: ${String(e)}`);
      setError(e instanceof PlanBug ? PLAN_BUG : IMPORT_FAILED);
      if (!latestImported.current) stay();
    } finally {
      settleCreated(made, nowRemembered);
      setBusy("");
    }
  };

  /**
   * The transactions Wealthfolio has all or part of now that it didn't have when the review was
   * worked out, by its own check of their rows (`savedSincePlanned`), all checked in one go.
   */
  const savedSince = async (parts: Part[]) => {
    const rows = parts.flatMap((p) => p.rows.map(inCreated));
    const answers = await api.activities.checkImport(rows);
    if (answers.length !== rows.length || rows.some((_, i) => {
      const answer = answers[i];
      return !answer || answer.isValid === false || Object.keys(answer.errors ?? {}).length > 0;
    })) throw new Error("Wealthfolio didn't check every row for duplicates.");
    let at = 0;
    return parts.filter((p) => savedSincePlanned(p.t, p.rows, answers.slice(at, (at += p.rows.length))));
  };

  /** Try again beside an account: creates it if it wasn't, then imports what waits for it. */
  const retryAccount = async (key: string) => {
    const state = latestImported.current;
    if (!state) return;
    const uncreated = isProposed(key) && !created.current.has(key);
    const eligible = (p: Part) => (uncreated ? needs(p).has(key) : fundAccounts(p).includes(key) && !waitsFor(p).length);
    const parts = state.held.filter(eligible);
    const pressed = document.activeElement;
    setBusy("import");
    setError("");
    const made: Account[] = [];
    const remembered: [string, string][] = [];
    try {
      // Transactions of an import Wealthfolio refused as a duplicate are checked again first.
      const unchecked = parts.filter((p) => state.recheck.has(p));
      let found: Part[] = [];
      if (unchecked.length) {
        try {
          found = await savedSince(unchecked);
        } catch (e) {
          api.logger.error(`Couldn't check which transactions Wealthfolio has now: ${String(e)}`);
          setError("We couldn't check which of these transactions Wealthfolio has now, so nothing more was imported. Try again.");
          return;
        }
      }
      const sending = parts.filter((p) => !found.includes(p));
      const foundFirst = found.length;
      // What it must send, of what the review approved: what still waits for this account, neither
      // imported nor found in Wealthfolio.
      const excluded = new Set([...state.done, ...state.found, ...found].map((p) => p.t));
      const approval: Approval = {
        approved: state.approved,
        expected: state.parts.filter((p) => state.held.includes(p) && !excluded.has(p.t) && eligible(p)).map((p) => p.t),
        excluded,
      };
      // The bank entries chosen are read again, as before the first import.
      const entryChecks = sending.map(({ t, entry }) => ({ t, entry: entry?.row, entryId: state.approved.get(t)?.entryId }));
      const linking = checkBankEntries(entryChecks.filter(({ entry, entryId }) => entry || entryId !== undefined));
      if (linking.length) {
        let latest: Awaited<ReturnType<typeof recheckEntries>>;
        try {
          latest = await recheckEntries(api, linking, new Map(sending.flatMap((p) => (p.entry ? [[p.entry.row.id, p.entry.facts] as const] : []))), accountName, state.timeZone);
        } catch (e) {
          api.logger.error(`Couldn't read the bank entries chosen again: ${String(e)}`);
          setError("We couldn't check the bank entries you chose again, so nothing more was imported. Try again.");
          return;
        }
        if (latest.stale.length) {
          setError("A bank entry you chose changed since the import, so nothing more was imported. Read the statement again to review it.");
          return;
        }
        const refreshed = new Map(checkBankEntries(linking.map(([t]) => ({
          t, entry: latest.current.get(t), entryId: state.approved.get(t)?.entryId,
        }))));
        for (const p of sending) {
          const row = refreshed.get(p.t);
          if (row) p.entry = { row, facts: latest.facts.get(row.id)! };
        }
      }
      const run = await sendParts(sending, approval, made, remembered, state.timeZone, key);
      const recheck = new Set([...state.recheck].filter((p) => !unchecked.includes(p)));
      let refused = "";
      if (run.duplicates.length) {
        // Nothing went in, but Wealthfolio has some of it now, saved since its check. Before another
        // import, its own check says which transactions: those wait for the user, the rest for Try
        // again, each whole.
        const why = "Nothing more was imported: Wealthfolio refused it as a duplicate of something saved elsewhere while the import ran";
        try {
          const more = await savedSince(run.duplicates);
          found = [...found, ...more];
          const n = more.length;
          const of = run.duplicates.length;
          refused = n
            ? `Nothing more was imported: Wealthfolio now has ${n === of ? (n === 1 ? "this transaction" : `these ${n} transactions`) : `${n} of these ${plural(of, "transaction")}`}, in whole or in part, saved elsewhere while the import ran.${n < of ? " Try again imports the rest." : ""}`
            : `${why}, but the check couldn't confirm any newly saved transactions. Try again.`;
        } catch (e) {
          api.logger.error(`Couldn't check which transactions Wealthfolio has now: ${String(e)}`);
          for (const p of run.duplicates) recheck.add(p);
          refused = `${why}, and we couldn't check which of these transactions it has. Try again.`;
        }
      }
      const next: Imported = {
        ...state,
        result: mergeResults(state.result, run.result),
        sent: [...state.sent, ...run.sent],
        done: new Set([...state.done, ...run.done]),
        held: [...state.held.filter((p) => !parts.includes(p)), ...run.held.filter((p) => !found.includes(p))],
        found: [...state.found, ...found],
        recheck,
        links: [...state.links, ...run.links],
      };
      setImported(next);
      if (refused) setError(refused);
      if (run.done.length) await runCheck(next);
      const outcome = outcomesOf(latestImported.current ?? next).find((a) => a.key === key);
      announce([
        refused ||
          (foundFirst
            ? `Wealthfolio now has ${foundFirst} of these transactions, in whole or in part, saved elsewhere, so ${foundFirst === 1 ? "it wasn't" : "they weren't"} imported again.`
            : ""),
        outcome ? `${outcomeWords(outcome)}${outcome.state === "imported" ? "." : ""}` : "",
        ...run.links.filter((l) => l.stage).map((l) => `${linkLine(l, fundInFolio, transactionPlace)}${canRetryLink(l) ? " Try again to link the bank entry." : ""}`),
        ...(run.done.length && latestImported.current?.closing === "failed" ? ["Saved, but the units couldn't be checked in Wealthfolio. Check again."] : []),
      ].filter(Boolean).join(" "));
    } catch (e) {
      api.logger.error(`The import stopped: ${String(e)}`);
      setError(e instanceof PlanBug ? PLAN_BUG : "Nothing more was imported. Try again.");
    } finally {
      settleCreated(made, remembered);
      setBusy("");
      focusSoon(importIds(id("result")).account(key), false, pressed);
    }
  };

  /** Try again beside a bank entry that wasn't linked: goes on from the step that failed. */
  const retryLink = async (link: BankLink) => {
    const state = latestImported.current;
    if (!state) return;
    const pressed = document.activeElement;
    setBusy("import");
    let next = link;
    try {
      setError("");
      const t = transactionInCreated(link.transaction);
      const from = { fundId: link.fundId, converted: link.converted };
      const checked = await recheckLink(api, t, link.bankRow, link.facts, state.timeZone, from);
      const again = await reuseBankEntry(api, t, checked.row, checked.facts, state.timeZone,
        { ...from, converted: checked.converted, linked: checked.linked },
        checked.converted && !from.converted ? link.facts : checked.facts);
      if (again.error) api.logger.error(again.error);
      next = { ...link, ...again, changes: [...new Set([...link.changes, ...again.changes])], warnings: again.warnings };
      setImported({ ...(latestImported.current ?? state), links: (latestImported.current ?? state).links.map((l) => (l === link ? next : l)) });
      invalidateQueries(api, QueryKeys.ACTIVITY_DATA);
      invalidateQueries(api, QueryKeys.ACTIVITIES);
      announce(next.stage ? `Still not done. ${linkWords(next)}` : `The bank entry of ${longDate(link.day)} is linked.`);
    } catch (e) {
      api.logger.error(`Couldn't resume the bank link: ${String(e)}`);
      setError(explanation(e) || "We couldn't check the bank entries again. Nothing more was changed. Try again.");
    } finally {
      setBusy("");
      const result = importIds(id("result"));
      focusSoon(next.stage ? result.link(next) : result.linked, false, pressed);
    }
  };

  /** Check again: the units check, run again. */
  const checkAgain = async () => {
    const state = latestImported.current;
    if (!state) return;
    const pressed = document.activeElement;
    setBusy("check");
    try {
      const closing = await runCheck(state);
      announce(closing === "failed"
        ? "The units still couldn't be checked in Wealthfolio."
        : closing?.some((f) => !sameUnits(f))
          ? unitsDifferWords(closing.filter((f) => !sameUnits(f)).length, closing.length)
          : "Checked in Wealthfolio: units match the statement.");
    } finally {
      setBusy("");
      focusSoon(importIds(id("result")).units, false, pressed);
    }
  };

  /** Each account the import went to, and what it did there. */
  const outcomesOf = (state: Imported): ImportOutcome[] => {
    const keys: string[] = [];
    for (const p of state.parts) {
      for (const key of [...fundAccounts(p), ...waitsFor(p)]) if (!keys.includes(key)) keys.push(key);
    }
    return keys.map((key) => {
      const imported = [...state.done].filter((p) => fundAccounts(p).includes(key)).length;
      const uncreated = isProposed(key) && !created.current.has(key);
      const unfinished = state.parts.filter((p) => !state.done.has(p) && (uncreated ? needs(p).has(key) : fundAccounts(p).includes(key)));
      const waiting = unfinished.length;
      const retryable = state.held.some((p) => (uncreated ? needs(p).has(key) : fundAccounts(p).includes(key) && !waitsFor(p).length));
      const waitingFor = [...new Set(unfinished.flatMap(waitsFor).filter((a) => a !== key))].map(accountName).join(" and ");
      const proposal = isProposed(key) ? proposalKey(key) : "";
      const box = boxes.find((b) => b.key === proposal);
      const folio = uncreated && !box ? folioChoices(data.folios.filter((f) => folioKey(f) === proposal))[0] : undefined;
      return {
        key,
        accountId: created.current.get(key)?.id ?? (isProposed(key) ? undefined : key),
        name: accountName(key),
        isNew: isProposed(key),
        who: uncreated ? (box ? `${box.name}'s` : folio ? `${folio.name}'s` : undefined) : undefined,
        imported,
        waiting,
        retryable,
        waitingFor,
        state: uncreated && waiting ? "not-created" : waiting ? "failed" : "imported",
      };
    });
  };

  /**
   * Accounts an import created join the page's, and the choices that pointed at them are remembered
   * and now name them, so a review that stays goes on with them as existing accounts.
   */
  const settleCreated = (made: Account[], remembered: [string, string][]) => {
    if (made.length) onCreated(made);
    if (!remembered.length) return;
    onRemember({ accounts: remembered, funds: [] });
    setPicks((all) => ({ ...all, ...Object.fromEntries(remembered) }));
  };

  const registrar = REGISTRARS[statement.file_type] ?? statement.file_type;
  const from = statementDay(statement.statement_period.from);
  const to = statementDay(statement.statement_period.to);
  const who = list([...new Set(boxes.filter((b) => !b.differentPans).map((b) => b.name))]) || statement.investor_info.name?.trim() || "This investor";
  const header = (
    <ReviewHeader
      ids={{ heading: ids.heading, another: ids.another, keep: ids.keep, discard: id("discard") }}
      title={`Transactions, ${longDate(from)} to ${longDate(to)}`}
      lines={[`${registrar} statement · ${who} · ${fileName}`]}
      changes={imported ? 0 : changes}
      unfinished={!!imported && (imported.done.size !== imported.parts.length || imported.links.some((l) => l.stage) || imported.closing === "failed")}
      discard={discard}
      onAnother={() => onAnother()}
      onDiscard={() => {
        setDiscard(true);
        focusSoon(ids.keep, false, document.activeElement);
      }}
      onKeep={() => {
        setDiscard(false);
        focusSoon(ids.another, false, document.activeElement);
      }}
    />
  );
  const status = (
    <p id={id("status")} role="status" className="sr-only">
      {busy === "import" ? "Saving…" : busy === "check" ? "Checking the units…" : said}
    </p>
  );

  if (imported) {
    return (
      <div className="grid gap-6">
        {header}
        {status}
        {error && (
          <Alert variant="destructive">
            <AlertTitle>{error}</AlertTitle>
          </Alert>
        )}
        <ImportResult
          result={imported.result}
          sent={imported.sent}
          found={imported.found.map((p) => ({ transaction: p.t, entryDay: p.entry && bankDay(p.entry.row, p.t, imported.timeZone) }))}
          total={imported.parts.length}
          imported={imported.done.size}
          outcomes={outcomesOf(imported)}
          closing={imported.closing}
          links={imported.links}
          chosen={imported.parts.filter((p) => p.entry).length}
          transactions={imported.parts.map((p) => p.t)}
          fundName={fundInFolio}
          place={transactionPlace}
          unitsFund={unitsFund}
          accountName={accountName}
          base={id("result")}
          onRetryAccount={(key) => start(api.logger, retryAccount(key))}
          onRetryLink={(link) => start(api.logger, retryLink(link))}
          onCheckAgain={() => start(api.logger, checkAgain())}
          onOpenAccount={(accountId) => {
            api.navigation.navigate(`/accounts/${accountId}`).catch(() => api.toast.error("Couldn't open the account."));
          }}
        />
      </div>
    );
  }

  const amfiFunds = openKeys.filter((key) => {
    const item = itemOf.get(key)!;
    const auto = searches.get(key).auto;
    return item.isin && auto?.status === "done" && !auto.amfi;
  }).length;
  const answeredKeys = items.filter((item) => fromQuestion.has(item.key) && answers[item.key] && foliosOf(item.key).some(included)).map((i) => i.key);
  const anyQuestions = questionKeys.length > 0 || answeredKeys.length > 0 || asks.length > 0;
  const openCount = openKeys.length + openAsks.length;
  const answeredCount = answeredKeys.length + asks.length - openAsks.length;
  /** A rare question's card while it's open, then its answered line. */
  const askView = (ask: Ask, level: 4 | 5 = 4) => {
    if (ask.answer !== undefined) {
      return (
        <ul key={ask.id} className="grid">
          <AskAnswered text={ask.words.receipt(ask.answer)} name={answerNameOf.get(ask.id)} warn={ask.warn} buttonId={ids.askAnswer(ask.id)} onChange={() => reopenAsk(ask)} />
        </ul>
      );
    }
    return (
      <AskCard
        key={ask.id}
        headingId={ids.ask(ask.id)}
        title={ask.words.title}
        target={ask.target}
        level={level}
        main={{ label: ask.words.main, name: `${ask.words.main}: ${ask.target}`, onClick: () => answerAsk(ask, true) }}
        other={{ label: ask.words.other, name: `${ask.words.other}: ${ask.target}`, onClick: () => answerAsk(ask, false) }}
        disabled={busy !== "" || staleQuestions}
      >
        {ask.evidence ?? <p>{ask.words.line}</p>}
      </AskCard>
    );
  };
  // More than three possible duplicates go under one heading, a card each.
  const duplicateViews = duplicateAsks.length > 3 ? (
    <section aria-labelledby={id("duplicates")} className="grid grid-cols-1 gap-3">
      <h4 id={id("duplicates")} className="font-semibold" style={{ overflowWrap: "anywhere" }}>
        {duplicateAsks.length} transactions may already be in {duplicateAccounts.size === 1 ? [...duplicateAccounts][0] : "Wealthfolio"}
      </h4>
      {duplicateAsks.map((ask) => askView(ask, 5))}
    </section>
  ) : (
    duplicateAsks.map((ask) => askView(ask))
  );
  const values = Object.fromEntries(
    [...boxes.map((b) => b.key), ...boxes.map((b) => bankKey(b.key)), ...data.folios.flatMap((f) => [folioKey(f), bankKey(folioKey(f))])].map((key) => [key, valueOf(key)]),
  );
  // Boxes whose funds' account is a usable remembered one that this review hasn't changed.
  const rememberedBoxes = new Set(boxes.filter((b) => !!usable[b.key] && !(b.key in picks)).map((b) => b.key));
  // A folio's own bank choice, or one of its checks, keeps its box's folios open.
  const partOpen = Object.fromEntries(boxes.map((box) => [
    box.key,
    !!open[`part:${box.key}`] || openChecks.some((c) => box.folios.some((f) => bankKey(folioKey(f)) === c.anchor)),
  ]));
  const checkFor = (anchor: string) =>
    checks.filter((c) => c.anchor === anchor).map((check) => {
      const answer = answerOf(check);
      const ticked = tickedOf(check);
      return (
        <div key={check.id} className="mt-2">
          <BankCheck
            check={check}
            ticked={ticked}
            answered={answer ? (answer.linked ? ticked.size : 0) : undefined}
            facts={current!.facts}
            fundName={(pair) => fundInFolio(pair.t)}
            place={(pair) => transactionPlace(pair.t)}
            headingId={ids.check(check.id)}
            changeId={ids.checkChange(check.id)}
            pairId={(pair) => id(`pair-${pair.key}`)}
            onTick={(key, yes) =>
              setTicks((all) => {
                const keys = new Set(tickedOf(check));
                if (yes) keys.add(key);
                else keys.delete(key);
                return { ...all, [check.id]: { signature: check.signature, keys: [...keys], changed: true } };
              })
            }
            onLink={() => answerCheck(check, true)}
            onNone={() => answerCheck(check, false)}
            onChange={() => {
              setCheckAnswers((all) => {
                const { [check.id]: _, ...rest } = all;
                return rest;
              });
              focusSoon(ids.check(check.id));
            }}
          />
        </div>
      );
    });
  const editWhat = editor ? `your change to ${editor.name}` : "";
  const differ = rows.filter((r) => r.note);
  const perAccount = [...new Set(rows.map((r) => r.group.accountId))].map((accountId) => {
    const inAccount = rows.filter((r) => r.group.accountId === accountId);
    return { accountId, transactions: inAccount.reduce((n, r) => n + r.group.sent, 0), funds: new Set(inAccount.flatMap(linesOfRow)).size };
  });
  // The bank movements of what's sent, by box and bank account.
  const bankLines = boxes.flatMap((box) => {
    const ofBox = sentPlan.filter((t) => t.transaction.bank && box.folios.includes(folioOfTransaction.get(t.transaction)!));
    return [...new Set(ofBox.map((t) => t.transaction.bank!.accountId))].map((bankId) => {
      const moving = ofBox.filter((t) => t.transaction.bank!.accountId === bankId);
      const { linked, created } = bankMovements(moving, reused);
      const purchases = moving.some((t) => paid({ t }));
      const payouts = moving.some((t) => !paid({ t }));
      const bank = accountName(bankId);
      const flows = purchases && payouts
        ? `${box.name}'s purchases transfer from ${bank}, and sales and payouts back to it`
        : purchases
          ? `${box.name}'s purchases transfer from ${bank}`
          : `${box.name}'s sales and payouts transfer to ${bank}`;
      const counted = !linked
        ? `${created === 1 ? "it gets a new transfer" : `${created} get new transfers`}`
        : !created
          ? `${linked === 1 ? "it uses an entry" : `${bothOrAll(linked)} use entries`} already there`
          : `${linked} ${linked === 1 ? "uses an entry" : "use entries"} already there, ${created} ${created === 1 ? "gets a new transfer" : "get new transfers"}`;
      return `${flows}: ${counted}.`;
    });
  });
  const leftWords = `${questionsWords("left")} before importing.`;
  const toImport = (counts?.toImport ?? 0) + (counts?.importedDuplicates ?? 0);
  // The new accounts the import creates first.
  const creating = perAccount.filter((a) => isProposed(a.accountId)).length;
  // Whether the review can be imported as it stands: the import button's checks, which Try again shares.
  const canImport = !questionCount && !lookingUp.length && !nothing && !!current && !!counts && toImport > 0 && !editor && !renaming &&
    busy === "" && !prepareError;
  // While the plan is worked out, or couldn't be, there's no count to give.
  const importLabel = !current || !counts
    ? "Import"
    : creating
      ? `Create ${creating === 1 ? "account" : `${creating} accounts`} and import ${plural(toImport, "transaction")}`
      : `Import ${plural(toImport, "transaction")}`;
  // What the answers to the rare questions do.
  const answerParts = [
    ...(() => {
      const skipped = duplicateAsks.filter((a) => a.answer === true).length;
      const imported = duplicateAsks.filter((a) => a.answer === false).length;
      return [
        imported && `${plural(imported, "possible duplicate")} imported by your answer`,
        skipped && `${plural(skipped, "possible duplicate")} skipped by your answer`,
      ];
    })(),
    ...unbalancedAsks.filter((a) => a.answer !== undefined).map((a) => a.words.done(a.answer!)),
  ].filter((part): part is string => !!part);
  const answerLine = answerParts.length
    ? [
        <p key="answers" className="text-muted-foreground">
          {capital(answerParts.join("; "))}.
        </p>,
      ]
    : [];
  const range = `${month(from)} to ${month(to)}`;

  return (
    <div className="space-y-6">
      {header}
      {status}
      <SearchDown down={searches.down} />
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{plural(lines.length, "fund")}</Badge>
        {lookingUp.length > 0 ? (
          <Badge variant="outline">
            <Spinner /> Looking up {lookingUp.length}…
          </Badge>
        ) : (
          <>
            {current && <Badge variant="outline">{readyCount} ready</Badge>}
            {current && outCount > 0 && <Badge variant="outline">{outCount} not included</Badge>}
            {questionCount > 0 && (
              <Button type="button" variant="outline" size="xs" className="border-warning" onClick={nextQuestion}>
                {plural(questionCount, "question")}
                {countParts && <span className="sr-only">: {countParts}</span>}
              </Button>
            )}
          </>
        )}
      </div>
      <StatementWarnings
        lines={[
          ...warningLines(statement.parse_warnings, {
            statement,
            nameOf: (key) => (itemOf.has(key) ? fundNameOf(key) : undefined),
            asksUnbalanced: true,
            unasked,
          }),
          ...blockedNotes,
        ]}
        before="importing"
      />
      <SaveToDetailed
        boxes={boxes}
        targets={targets}
        funds={funds}
        labels={labels}
        proposed={(key) => created.current.has(proposedId(key)) ? undefined : proposed(key)}
        newLine={newLine}
        values={values}
        ignored={Object.fromEntries(Object.entries(ignored).filter(([key]) => !(key in picks)))}
        formerNames={Object.fromEntries(Object.entries(formerNames).filter(([key]) => !(key in picks)))}
        conflicts={conflicts}
        remembered={rememberedBoxes}
        open={Object.fromEntries(boxes.map((b) => [b.key, partOpen[b.key]]))}
        onOpen={(key, yes) => setOpen(`part:${key}`, yes)}
        onChange={chooseAccount}
        checks={checkFor}
        partId={id("save-to")}
      />
      {/* A fund's asset that changed or went in Wealthfolio: each fund's Change is at hand. The status
          region already said it. */}
      {prepareError?.why && (
        <Alert variant="destructive" role="group" aria-label={CANT_PLAN}>
          <AlertTitle>{CANT_PLAN}</AlertTitle>
          <AlertDescription>
            <p>{prepareError.why}</p>
            <ul className="grid gap-2">
              {items.filter((item) => fundOf(item.key)).map((item) => (
                <li key={item.key}>
                  {labelOf.get(item.key)} · <LinkButton type="button" aria-label={`Change: ${labelOf.get(item.key)}`} onClick={() => reopen(item.key)}>Change</LinkButton>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {anyQuestions && (
        <section aria-labelledby={ids.questions} className="grid gap-3">
          <h3 id={ids.questions} tabIndex={-1} className="text-muted-foreground text-sm font-semibold uppercase tracking-wide">
            {questionsHeading(openQuestions)}
            {openCount > 0 && ` · ${openCount} of ${openCount + answeredCount} left`}
          </h3>
          {amfiFunds > 0 && amfi.status !== "on" && (
            <Alert variant="warning">
              <AlertDescription>
                <p>
                  {amfi.status === "off" ? "AMFI isn't added" : "AMFI may not be added"}, so {amfiFunds === 1 ? "1 fund was" : `${amfiFunds} funds were`} only
                  searched on Yahoo Finance and {amfiFunds === 1 ? "needs" : "need"} you. Add AMFI to match {amfiFunds === 1 ? "it" : "them"} for you.
                </p>
                {amfi.outcome && <p className="text-warning">{amfi.outcome}</p>}
                <div className="flex flex-wrap gap-2">
                  <WrapButton
                    type="button"
                    variant={amfi.settingsOpened ? "outline" : "default"}
                    onClick={amfi.openSettings}
                  >
                    Open Market data settings
                  </WrapButton>
                  {amfi.settingsOpened && (
                    <WrapButton
                      type="button"
                      onClick={() => {
                        amfiFocus.current = document.activeElement;
                        void amfi.check();
                      }}
                    >
                      {amfi.checking && <Spinner />}
                      I've added AMFI: check
                    </WrapButton>
                  )}
                </div>
              </AlertDescription>
            </Alert>
          )}
          {lookingUp.length > 0 && (
            <p className="text-muted-foreground flex items-center gap-2 text-sm">
              <Spinner /> Looking up {plural(lookingUp.length, "fund")}…
            </p>
          )}
          {openCount === 0 && answeredCount > 0 && lookingUp.length === 0 ? (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-2 rounded-lg border p-3">
              <span aria-hidden="true" className="text-success">
                ✓
              </span>
              <span>{answeredCount === 1 ? "Question answered." : `${bothOrAll(answeredCount, true)} questions answered.`}</span>
              <Disclosure
                id={id("show-answers")}
                label={open.answers ? "Hide answers" : "Show answers"}
                open={!!open.answers}
                onOpenChange={(yes) => setOpen("answers", yes)}
              >
                <ul className="mt-2 grid gap-2">
                  {answeredKeys.map((key) => (
                    <AnsweredLine
                      key={key}
                      item={itemOf.get(key)!}
                      label={labelOf.get(key)!}
                      choice={answers[key]!}
                      buttonId={ids.answerButton(key)}
                      onChange={() => reopen(key)}
                    />
                  ))}
                  {asks.map((ask) => (
                    <AskAnswered key={ask.id} text={ask.words.receipt(ask.answer!)} name={answerNameOf.get(ask.id)} warn={ask.warn} buttonId={ids.askAnswer(ask.id)} onChange={() => reopenAsk(ask)} />
                  ))}
                </ul>
              </Disclosure>
            </div>
          ) : (
            <div className="grid gap-3">
              {items
                .filter((item) => openKeys.includes(item.key) || answeredKeys.includes(item.key))
                .map((item) =>
                  openKeys.includes(item.key) ? (
                    <QuestionCard
                      key={item.key}
                      item={item}
                      label={labelOf.get(item.key)!}
                      skip="fund"
                      action="import"
                      {...onStatement(item.key)}
                      search={searches.get(item.key)}
                      searches={searches}
                      base={ids.picker(item.key)}
                      amfiOn={amfi.status === "on"}
                      headingId={ids.question(item.key)}
                      onAnswer={(choice) => answer(item.key, choice)}
                    />
                  ) : (
                    <ul key={item.key} className="grid">
                      <AnsweredLine
                        item={item}
                        label={labelOf.get(item.key)!}
                        choice={answers[item.key]!}
                        buttonId={ids.answerButton(item.key)}
                        onChange={() => reopen(item.key)}
                      />
                    </ul>
                  ),
                )}
              {unbalancedAsks.map((ask) => askView(ask))}
              {duplicateViews}
            </div>
          )}
        </section>
      )}
      {(rows.length > 0 || nothingNewKeys.length > 0) && (
        <section aria-labelledby={ids.ready} className="grid gap-3">
          <h3 id={ids.ready} tabIndex={-1} className="text-muted-foreground text-sm font-semibold uppercase tracking-wide">
            Ready to import ({readyCount})
          </h3>
          {autoCount > 0 && (
            <p className="text-muted-foreground text-sm">{plural(autoCount, "fund")} found automatically on AMFI. Change any that look wrong.</p>
          )}
          {rows.length > 0 && (
            <FundsReadyTable
              ctx={ctx}
              rows={rows}
              wide={wide}
              showAll={showAll}
              onShowAll={() => {
                setShowAll(true);
                focusSoon(ids.ready, false, document.activeElement);
              }}
              showAllId={ids.showAll}
              handlers={handlers}
            />
          )}
          {nothingNewFunds.map((fund, i) => (
            <p key={fund.key} className="text-muted-foreground text-sm">
              Nothing new for {fund.name}.{" "}
              <LinkButton type="button" aria-label={`Change: ${fund.name.trim()}${nameNumber(nothingNewFunds, i, "fund")}, nothing new`} onClick={() => reopen(fund.key)}>
                Change
              </LinkButton>
            </p>
          ))}
        </section>
      )}
      <NotIncludedDetailed
        earlier={earlier}
        skipped={skipped.map((item) => ({ key: item.key, name: labelOf.get(item.key)! }))}
        unbalanced={skippedUnbalanced}
        notImported={notImported}
        duplicates={skippedDuplicates}
        leftOut={leftOutFunds}
        registrar={registrar}
        from={longDate(from)}
        open={open}
        setOpen={setOpen}
        partId={id("not-included")}
        changeId={(key) => id(`left-change-${key}`)}
        onReopen={reopen}
        // Its own question again, as its Change answer does: the fund's choice and other answers stay.
        onReopenAsk={(askId) => {
          const ask = unbalancedAsks.find((a) => a.id === askId);
          if (ask) reopenAsk(ask);
        }}
        onChange={(key) => openEditor(`left|${key}`, itemOf.get(key)!, fundNameOf(key), id(`left-change-${key}`))}
        changePanel={(key) => editor?.rowId === `left|${key}` && changePanel(editor.rowId, itemOf.get(key)!, id(`left-change-${key}`))}
      />
      {counts && <TransactionsSummary breakdown={counts} range={range} partId={id("transactions")} />}
      {(missingNow.length > 0 || error) && (
        <div id={ids.notCreated} tabIndex={-1} className="grid gap-2">
          <NotCreatedAlert accounts={missingNow} nothing="imported" />
          {error && (
            <Alert variant="destructive">
              <AlertTitle>{error}</AlertTitle>
              <AlertDescription>The review is as you left it.</AlertDescription>
            </Alert>
          )}
          <WrapButton type="button" variant="outline" className="justify-self-start" aria-label="Try again importing transactions" onClick={() => start(api.logger, runImport())} disabled={!canImport}>
            Try again
          </WrapButton>
        </div>
      )}
      {savedMeanwhile && (
        <div id={ids.savedMeanwhile} tabIndex={-1}>
          <Alert variant="warning">
            <AlertTitle>Nothing was imported: Wealthfolio already has some of these transactions</AlertTitle>
            <AlertDescription>
              They were saved elsewhere while the import ran, such as in another window. The review now shows what Wealthfolio has. Check it, then
              import again.
            </AlertDescription>
          </Alert>
        </div>
      )}
      {stale && stale.length > 0 && (
        <Alert variant="warning">
          <AlertTitle>Nothing was imported: bank entries you chose changed</AlertTitle>
          <AlertDescription>
            The review now shows them as Wealthfolio has them. Check them, then import again.
            <ul className="list-disc ps-4">
              {stale.map((s) => (
                <li key={s.before.id}>{staleText(s, accountName, fundInFolio, transactionPlace)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {open.every && current && (
        <section id={ids.every} aria-label="Every transaction on this statement">
          <ActivityTable
            mapping={current.mapping}
            plan={plan}
            sent={sentOf}
            linked={reused}
            accountName={accountName}
            which={whichRow}
            label="Every transaction on this statement"
          />
        </section>
      )}
      <Footer
        summaryId={ids.summary}
        {...((): { lines: ReactNode[]; narrow?: Narrow } => {
          if (busy === "import") {
            return {
              lines: perAccount.map((a) => {
                const name = <span className="font-semibold">{accountName(a.accountId)}</span>;
                return (
                  <p key={a.accountId}>
                    {isProposed(a.accountId) && !created.current.has(a.accountId) ? (
                      <>
                        Creating {name} and importing {plural(a.transactions, "transaction")}…
                      </>
                    ) : (
                      <>
                        Importing {plural(a.transactions, "transaction")} into {name}…
                      </>
                    )}
                  </p>
                );
              }),
            };
          }
          const lookupLine = <p key="l">{lookupText}</p>;
          const reopenedLines = reopenedLookupCount ? [lookupLine] : [];
          if (renaming) return { lines: [...reopenedLines, <p key="r" className="text-warning">Save or cancel the new account name first.</p>] };
          if (prepareError && !nothing) {
            return {
              lines: [
                ...reopenedLines,
                <p key="x" className="text-destructive">{CANT_PLAN}</p>,
                ...(prepareError.why ? [<p key="why">{prepareError.why}</p>] : []),
              ],
            };
          }
          if (editor) return { lines: [...reopenedLines, <p key="e" className="text-warning">Save or cancel {editWhat} first.</p>] };
          if (lookingUp.length) return { lines: [lookupLine] };
          if (questionCount) return { lines: [<p key="q">{leftWords}</p>] };
          if (nothing && counts?.total !== 0) return { lines: [<p key="n">Nothing from this statement will be imported.</p>] };
          if (!current || !counts) return { lines: [<p key="w" className="text-muted-foreground">Working out what will be imported…</p>] };
          const see = (
            <p key="see">
              <LinkButton
                alone
                type="button"
                aria-expanded={!!open.every}
                aria-controls={ids.every}
                onClick={() => setOpen("every", !open.every)}
              >
                See every transaction
              </LinkButton>
            </p>
          );
          if (!toImport) {
            // Whether “Not included” lists anything, as it shows only then.
            const notIncluded = [earlier, skipped, notImported, skippedUnbalanced, skippedDuplicates, leftOutFunds].some((part) => part.length > 0);
            const none = <p key="0">{nothingWords(counts, notIncluded)}</p>;
            return { lines: [none, ...answerLine, see], narrow: { brief: none, more: [...answerLine, see], warnings: 0 } };
          }
          const mains = perAccount.map((a) => (
            <p key={a.accountId}>
              {isProposed(a.accountId) ? (
                <>
                  Create the Wealthfolio account <span className="font-semibold">{accountName(a.accountId)}</span> and import{" "}
                  {plural(a.transactions, "transaction")} for {plural(a.funds, "fund")} into it.
                </>
              ) : (
                <>
                  Import {plural(a.transactions, "transaction")} for {plural(a.funds, "fund")} into{" "}
                  <span className="font-semibold">{accountName(a.accountId)}</span>.
                </>
              )}
            </p>
          ));
          const rest = [
            ...(differ.length
              ? [
                  <p key="d" className="text-warning">
                    {differ.length === 1 ? "1 fund's units" : `${differ.length} funds' units`} won't match the statement after importing:{" "}
                    {list(differ.map((r) => r.name))}.
                  </p>,
                ]
              : []),
            ...bankLines.map((line) => (
              <p key={line} className="text-muted-foreground">
                {line}
              </p>
            )),
            ...answerLine,
            see,
          ];
          const lines = [...mains, ...rest];
          const warnings = differ.length ? 1 : 0;
          if (mains.length === 1) return { lines, narrow: { brief: mains[0], more: rest, warnings } };
          // Several accounts: one line for all of them, each account's own line folded.
          const transactions = plural(perAccount.reduce((n, a) => n + a.transactions, 0), "transaction");
          // A fund in two of them counts once, as in the ready count.
          const funds = plural(readyLines.size, "fund");
          const brief = (
            <p key="brief">
              {creating
                ? `Create ${plural(creating, "new account")} and import ${transactions} for ${funds} into ${plural(perAccount.length, "account")}.`
                : `Import ${transactions} for ${funds} into ${plural(perAccount.length, "account")}.`}
            </p>
          );
          return { lines, narrow: { brief, more: lines, warnings } };
        })()}
        action={
          questionCount || lookingUp.length
            ? { label: toImport ? importLabel : "Import", disabled: true }
            : nothing || (current && counts && !toImport)
              ? {
                  label: "Finish",
                  disabled: !!editor || !!renaming,
                  onClick: () => {
                    remember();
                    onAnother(`Finished: nothing from ${fileName} was imported.`);
                  },
                }
              : {
                  label: busy === "import" ? "Saving…" : importLabel,
                  disabled: !canImport,
                  busy: busy === "import",
                  onClick: () => start(api.logger, runImport()),
                }
        }
        go={
          (prepareError || (retrying && !editor)) && !renaming && !nothing
            ? {
                label: "Try again",
                busy: retrying,
                onClick: () => {
                  // With an edit open, the button becomes its Go to it and keeps the focus.
                  retryFrom.current = editor || renaming ? null : document.activeElement;
                  setRetrying(true);
                  // Reads Wealthfolio afresh; answers stay when their question's evidence is unchanged.
                  cache.current = { reads: new Map() };
                  setAttempt((n) => n + 1);
                },
              }
            : renaming
              ? { label: "Go to it", onClick: () => goToRename(renaming.key) }
              : editor
              ? { label: "Go to it", onClick: () => focusSoon(ids.changePanel(editor.rowId), true) }
              : questionCount && !lookingUp.length
                ? { label: questionCount === 1 ? "Go to the question" : "Go to the next question", onClick: nextQuestion }
                : undefined
        }
      />
    </div>
  );
}
