import type { Account, AddonContext, Asset, Holding, Quote, UpdateAssetProfile } from "@wealthfolio/addon-sdk";
import { QueryKeys } from "@wealthfolio/addon-sdk";
import { Alert, AlertDescription, AlertTitle, Badge, Button, Spinner } from "@wealthfolio/ui";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { abs, add, dec, format, sub } from "../cas/decimal";
import {
  type AccountPlan,
  asked,
  assetDetails,
  assetNames,
  changesNothing,
  checkUnits,
  type Choices,
  countedAs,
  countedIn,
  existingCost,
  type ExistingSnapshot,
  FUND_SYMBOL,
  type HoldingKind,
  gapLine,
  type Holdings,
  importedRefs,
  included,
  keepsDetails,
  type OtherAccount,
  type PlannedPosition,
  planSnapshots,
  pricesToSave,
  reconcileRecord,
  replacesSnapshot,
  type Source,
  splitSince,
  statementAsset,
  type StatementHolding,
  type UnitCheck,
  undecided,
  unidentified,
  unitStatus,
  unlistedRefs,
} from "../cas/holdings";
import { engineTimeZone, fundRef } from "../cas/plan";
import { checkSave, checkSnapshotPlace, createdId, PLAN_BUG, PlanBug, snapshotPlace } from "../cas/plan-checks";
import { isDepository, type Statement } from "../cas/types";
import { type Ignored, NewAccountLine, type Proposed, type Renaming } from "../components/account-choices";
import type { AmfiCheck } from "../components/amfi-banner";
import type { FundChoice, FundItem } from "../components/fund-choices";
import {
  type AccountOutcome,
  accountWords,
  type HistoryFailure,
  HoldingsResult,
  Mark,
  type NotCreated,
  NotCreatedAlert,
  resultIds,
  unfinishedWords,
  type SavedSnapshots,
  type Unfinished,
} from "../components/holdings-preview";
import { useReviewFocus } from "../components/review/focus";
import { Footer, type Narrow } from "../components/review/footer";
import { ReviewHeader } from "../components/review/header";
import { StatementWarnings } from "../components/review/statement-warnings";
import { SearchDown } from "../components/review/trouble";
import { type Comparison, NotIncluded, type TrackedFund, type TrackedGroup, unitsText } from "../components/review/not-included";
import { Disclosure, labelAssetId, LinkButton, PlanBadges, providerName, shownName, useWide, WrapButton } from "../components/review/parts";
import { AskAnswered, AskCard } from "../components/review/asks";
import { SnapshotTable } from "../components/review/plan-parts";
import { AnsweredLine, answerWords, nothingFound, Picker, pickerIds, QuestionCard } from "../components/review/question";
import { OtherChanges, type ReadyHandlers, type ReadyRow, ReadyTable, planWarnings } from "../components/review/ready";
import { SaveTo } from "../components/review/save-to";
import { statementPlan, useHoldingSearches } from "../components/review/search";
import {
  type ChosenFund,
  fundForPlan,
  holdingKey,
  indexSources,
  investorKey,
  LEFT_OUT,
  readImported,
  readRecordChoices,
  readUnlisted,
  saveImports,
  saveUnlisted,
  securityKey,
  sourceKey,
} from "../lib/choices";
import { type AskWords, answerNames, holdingAskWords, list, sameDateChanges, sameDateWords } from "../lib/asks";
import { explanation, Explained } from "../lib/explained";
import { nextOpen, type QuestionStop } from "../lib/focus";
import { fundName, readableName } from "../lib/fund-name";
import { errorSentence } from "../lib/host-errors";
import { instrumentType } from "../lib/instrument-type";
import { accountLabels } from "../lib/account-labels";
import { nameNumber } from "../lib/name-number";
import { holdingsBase, isProposed, nameProblem, newAccount, proposalKey, proposedId, proposedNames, sourceBase } from "../lib/new-accounts";
import { warningLines } from "../lib/parse-warnings";
import { bothOrAll, plural } from "../lib/plural";
import { type OpenQuestions, questionParts, questionsHeading, questionTotal } from "../lib/questions-left";
import { longDate, parseCost, quantity, rupees, shortDate, units } from "../lib/review-format";
import { sha256 } from "../lib/sha256";
import { invalidateQueries, start } from "../lib/start";

/** Remembered or chosen: investor key or source key → account ID, or `LEFT_OUT`. */
export type HoldingsAccountChoices = Record<string, string>;

type Api = AddonContext["api"];
type HostInstrument = NonNullable<Holding["instrument"]> & {
  exchangeMic?: string | null;
  pricingMode?: string | null;
  quoteMode?: string | null;
};
const isManual = (instrument: HostInstrument) => (instrument.pricingMode ?? instrument.quoteMode) === "MANUAL";

type Profiles = (assetId: string) => Promise<Asset>;
/** Reads each asset's profile once. */
const profiles = (api: Api): Profiles => {
  const read = new Map<string, Promise<Asset>>();
  return (id) => {
    if (!read.has(id)) {
      const promise = api.assets.getProfile(id);
      read.set(id, promise);
      promise.catch(() => read.delete(id));
    }
    return read.get(id)!;
  };
};

/**
 * Asset ID → `fundRef` of the symbol and exchange on its profile, for each security of `holdings`.
 * A holding shows its asset's display code, which the user can change.
 */
async function refsOf(profileOf: Profiles, holdings: Holding[]) {
  const instruments = holdings.flatMap((h) => (h.holdingType !== "cash" && h.instrument?.id ? [h.instrument as HostInstrument] : []));
  return new Map(await Promise.all(instruments.map(async (instrument) => {
    let asset: Asset;
    try {
      asset = await profileOf(instrument.id);
    } catch (e) {
      throw new Error(`Couldn't read the Wealthfolio profile of ${instrument.name || instrument.symbol}: ${errorSentence(e)} Try again.`);
    }
    return [instrument.id, fundRef(asset.instrumentSymbol || instrument.symbol, asset.instrumentExchangeMic)] as const;
  })));
}

const NOUNS: Record<HoldingKind, FundItem["noun"]> = { fund: "fund", share: "share", bond: "bond", nps: "NPS scheme" };

/** A folio's, demat account's or PRAN's lines on the statement: with units, printed zeros and misread. */
const linesOf = (s: Source) => [...s.holdings, ...(s.zero ?? []), ...(s.misread ?? [])];

/**
 * The statement's holdings, one entry each however many folios, demat accounts or PRANs hold it.
 * Misread lines are asked about too, to hold their asset back; printed zeros are listed as not
 * included, but never asked about.
 */
export function holdingItems(holdings: Holdings): FundItem[] {
  const items = new Map<string, FundItem>();
  for (const h of holdings.sources.flatMap(linesOf)) {
    const key = holdingKey(h);
    if (!items.has(key)) items.set(key, { key, isin: h.isin, name: h.name, cut: h.cut, noun: NOUNS[h.kind], statementAsset: statementAsset(h) });
  }
  return [...items.values()];
}

/** What a holding's question calls the places the statement lists it in, when they're of one kind. */
const PLACES: Record<Source["kind"], string> = { folio: "folios", demat: "demat accounts", nps: "PRANs" };

const text = (value: number | string) => String(value);

async function snapshotDates(api: Api, accountId: string, holdings = true) {
  const snapshots = await api.snapshots.getAll(accountId);
  // getByDate reads manual snapshots for HOLDINGS accounts and calculated ones for other accounts.
  return [...new Set(snapshots.filter((s) => holdings ? s.source !== "CALCULATED" : s.source === "CALCULATED").map((s) => s.snapshotDate.slice(0, 10)))].sort();
}

/** The account's latest snapshot on or before `date`, as `planSnapshots` reads it. */
async function readExisting(api: Api, profileOf: Profiles, accountId: string, date: string): Promise<ExistingSnapshot> {
  const dates = await snapshotDates(api, accountId);
  const base = dates.filter((d) => d <= date).pop() ?? null;
  const later = dates.filter((d) => d > date);
  if (!base) return { date: null, positions: [], cash: {}, later };
  const existing: ExistingSnapshot = { date: base, positions: [], cash: {}, later };
  const holdings = await api.snapshots.getByDate(accountId, base);
  const refs = await refsOf(profileOf, holdings);
  for (const h of holdings) {
    if (h.holdingType === "cash") {
      existing.cash[h.localCurrency] = text(h.quantity);
      continue;
    }
    // The host sends exchange and pricing mode fields that the SDK's type leaves out.
    const instrument = h.instrument as HostInstrument | null | undefined;
    if (!instrument?.id) throw new Error(`a holding in its snapshot of ${base} has no asset`);
    existing.positions.push({
      assetId: instrument.id,
      symbol: instrument.symbol,
      ref: refs.get(instrument.id)!,
      name: instrument.name || instrument.symbol,
      units: text(h.quantity),
      cost: existingCost(h.costBasis),
      currency: h.localCurrency,
      manual: isManual(instrument),
      // refsOf read the profile, so this reads it again from the cache.
      instrumentType: (await profileOf(instrument.id)).instrumentType,
    });
  }
  return existing;
}

/** The asset's latest quote on or before `date`, the price a kept manual-priced holding goes on with. */
async function priceOn(api: Api, assetId: string, date: string) {
  const quotes = await api.quotes.getHistory(assetId);
  const quote = quotes
    .filter((q) => Number.isFinite(q.close) && String(q.timestamp).slice(0, 10) <= date)
    .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
    .pop();
  return quote && { close: text(quote.close), currency: quote.currency, onDate: String(quote.timestamp).slice(0, 10) === date ? quote : undefined };
}

/** A manual quote for the day, the way Wealthfolio's own quote editor saves one. */
const manualQuote = (assetId: string, date: string, price: string, currency: string): Quote => {
  const n = Number(price);
  return {
    // Wealthfolio's `quote_id` for a manual quote; another ID would be deleted first.
    id: `${assetId}_${date}_MANUAL`,
    createdAt: new Date().toISOString(),
    dataSource: "MANUAL",
    timestamp: `${date}T12:00:00.000Z`,
    assetId,
    open: n,
    high: n,
    low: n,
    close: n,
    adjclose: n,
    volume: 0,
    currency,
    notes: null,
  };
};

/**
 * The assets of the account's snapshot on the date, as saved: `fundRef` → ID, for those the save
 * created or found. One whose profile can't be read is missing, as all are when the snapshot can't be
 * read; the caller reports each one it misses.
 */
async function savedAssets(api: Api, accountId: string, date: string) {
  const ids = new Map<string, string>();
  try {
    const profileOf = profiles(api);
    await Promise.all((await api.snapshots.getByDate(accountId, date)).map(async (h) => {
      try {
        for (const [id, ref] of await refsOf(profileOf, [h])) ids.set(ref, id);
      } catch {
        // Keep readable assets' IDs.
      }
    }));
  } catch {
    // None found.
  }
  return ids;
}

/**
 * After the account's snapshot is saved: each manual-priced holding gets the statement's price, or
 * the price it had, on the snapshot's date, over the average cost the save wrote there
 * (wealthfolio/wealthfolio#2331); each bond's and NPS scheme's asset, and each asset of a fund or
 * share priced from statements, gets the statement's details. `saved` gives `savedAssets`, read
 * again for a retry when `fresh`. Returns what didn't work, each with its own retry.
 */
async function afterSave(
  api: Api, plan: AccountPlan, chosen: Choices, listed: ReadonlyMap<string, string>, quotes: ReadonlyMap<string, Quote>,
  saved: (fresh?: boolean) => Promise<ReadonlyMap<string, string>>, snapshotSaved = true,
): Promise<Unfinished[]> {
  const unfinished: Unfinished[] = [];
  const prices = pricesToSave(plan, chosen, listed);
  const described = snapshotSaved ? plan.positions.filter((p) => p.lines.length && included(p, chosen) && keepsDetails(p)) : [];
  if (!prices.length && !described.length) return unfinished;
  const idOf = (p: PlannedPosition) => p.existing?.assetId ?? p.asset?.assetId;
  // An asset the save created or found: `fundRef` → ID.
  const ids = prices.some((p) => !p.assetId) || described.some((p) => !idOf(p)) ? await saved() : new Map<string, string>();
  const attempt = async (what: Unfinished["what"], name: string, write: (fresh: boolean) => Promise<void>) => {
    try {
      await write(false);
    } catch (e) {
      api.logger.error(`Couldn't save the ${what === "price" ? "price" : "statement's details"} of ${name}: ${String(e)}`);
      unfinished.push({ accountId: plan.accountId, name, what, date: plan.date, retry: () => write(true) });
    }
  };
  for (const p of prices) {
    // A failed save left no snapshot to find a new asset in, and the failure is already reported.
    if (!p.assetId && !ids.get(p.ref) && !snapshotSaved) continue;
    await attempt("price", p.name, async (fresh) => {
      const assetId = p.assetId ?? (fresh ? await saved(true) : ids).get(p.ref);
      if (!assetId) throw new Error("not in the saved snapshot");
      const quote = manualQuote(assetId, plan.date, p.price, p.currency);
      const before = quotes.get(assetId);
      await api.quotes.update(assetId, {
        ...quote,
        ...(p.from === "earlier" && before),
        // A provider quote's ID must not be sent: the host would delete that provider row.
        id: quote.id,
        dataSource: quote.dataSource,
        notes: before?.notes ?? null,
      });
    });
  }
  for (const position of described) {
    await attempt("details", position.name, async (fresh) => {
      const assetId = idOf(position) ?? (fresh ? await saved(true) : ids).get(position.ref);
      if (!assetId) throw new Error("not in the saved snapshot");
      const profile = await api.assets.getProfile(assetId);
      let metadata: unknown = profile.metadata;
      for (const { holding } of position.lines) metadata = assetDetails(holding, metadata, profile.instrumentType) ?? metadata;
      if (metadata === profile.metadata) return;
      // Wealthfolio stores the profile as sent: fields left out are cleared, and the price mode goes back to market.
      await api.assets.updateProfile({
        id: assetId,
        name: profile.name ?? null,
        displayCode: profile.displayCode ?? null,
        notes: profile.notes ?? "",
        kind: profile.kind,
        quoteMode: profile.quoteMode,
        quoteCcy: profile.quoteCcy,
        providerConfig: profile.providerConfig ?? null,
        metadata,
      } as UpdateAssetProfile);
    });
  }
  return unfinished;
}

/** Which accounts hold each asset now: `fundRef` → accounts. */
async function holders(api: Api, profileOf: Profiles, accounts: Account[]) {
  const held = new Map<string, (OtherAccount & { id: string })[]>();
  // Named as the screen names them.
  const labels = accountLabels(accounts);
  const modes = new Map<string, boolean>();
  await Promise.all(
    accounts.map(async (account) => {
      let positions = await api.portfolio.getHoldings(account.id);
      const archivedSnapshot = account.isArchived && positions.length === 0;
      if (archivedSnapshot) {
        const date = (await snapshotDates(api, account.id, account.trackingMode === "HOLDINGS")).pop();
        positions = date ? await api.snapshots.getByDate(account.id, date) : [];
      }
      const refs = await refsOf(profileOf, positions);
      for (const h of positions) {
        const instrument = h.instrument as HostInstrument | null | undefined;
        const ref = instrument && refs.get(instrument.id);
        if (!ref) continue;
        const mode = instrument.pricingMode ?? instrument.quoteMode;
        if (mode) modes.set(ref, modes.get(ref) === true || mode === "MANUAL");
        const quantity = Number(h.quantity);
        if (archivedSnapshot || !Number.isFinite(quantity) || quantity === 0) continue;
        const others = held.get(ref) ?? [];
        if (!others.some((o) => o.id === account.id)) {
          others.push({ id: account.id, name: labels.get(account.id)?.text ?? account.name, tracksTransactions: account.trackingMode !== "HOLDINGS" });
        }
        held.set(ref, others);
      }
    }),
  );
  return { held, modes };
}


/** What the automatic plan found: each account's snapshot, who holds what, and the overlap comparison. */
interface Prepared {
  /** The choices it was worked out from. */
  signature: string;
  plans: AccountPlan[];
  quotes: Map<string, Quote>;
  /** `fundRef` → the accounts that hold the asset now. */
  held: Map<string, (OtherAccount & { id: string })[]>;
  /** The check of the confirmed holdings against the accounts that track transactions, when one holds any. */
  checks?: UnitCheck[];
}

/** An edit that's open: a cost editor or a holding's Change. */
type Editor =
  | { kind: "cost"; rowId: string; accountId: string; key: string; name: string; draft: string; error: boolean }
  | { kind: "change"; rowId: string; itemKey: string; name: string };

export interface Remembered {
  accounts: [string, string][];
  funds: [string, FundChoice][];
}

/** A question only some imports ask, on the Review screen. */
interface Ask {
  id: string;
  accountId: string;
  words: AskWords;
  /** What replacing the account's saved holdings changes, for the same-date question. */
  changes?: string[];
  /** What its buttons act on, after their visible labels, with the numbered account when names repeat. */
  target: string;
  /** True for the main (safe) answer, false for the other; undefined until answered. */
  answer: boolean | undefined;
  set: (answer: boolean | undefined) => void;
}

const KINDS: Record<string, string> = { CAMS: "CAMS", KFINTECH: "KFintech", NSDL: "NSDL", CDSL: "CDSL" };
/** The order of an account's rare questions. */
const ASK_ORDER = ["missing", "moved", "overlap", "replace"];
const CANT_PLAN = "We couldn't work out what will be saved. Nothing was saved.";
const OVERLAP_NOTE = "from its transactions. Including it here counts it twice.";

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const unitWords = (item: FundItem, value: string) => quantity(item.noun === "share" || item.noun === "bond" ? item.noun : "unit", value);

/**
 * A summary or depository statement's holdings on one Review screen: where they're saved, what needs
 * an answer, what will be saved and what won't, and one button. Each account's snapshot is worked out
 * again as the answers settle. Nothing is remembered until the snapshots are saved or the review is
 * finished, so Use another file discards it all.
 */
export function HoldingsImport({
  ctx,
  statement,
  holdings,
  fileName,
  accounts,
  allAccounts,
  accountChoices,
  unavailable,
  fundChoices,
  amfi,
  visit,
  busy,
  setBusy,
  onRemember,
  onCreated,
  onAnother,
}: {
  ctx: AddonContext;
  statement: Statement;
  holdings: Holdings;
  fileName: string;
  /** Active accounts. */
  accounts: Account[];
  allAccounts: Account[];
  /** Remembered choices of active, unarchived accounts, or `LEFT_OUT`. */
  accountChoices: HoldingsAccountChoices;
  /** Remembered choices of hidden, archived or missing accounts, ignored: key → the account. */
  unavailable: Record<string, Ignored>;
  /** Remembered fund choices. */
  fundChoices: Record<string, FundChoice | undefined>;
  amfi: AmfiCheck;
  /** The page's route location, new each time the page is opened again. */
  visit: unknown;
  busy: "" | "preview" | "import" | "check";
  setBusy: (busy: "" | "preview" | "import" | "check") => void;
  /** Remembers the review's account and fund choices. */
  onRemember: (remembered: Remembered) => void;
  /** Adds the accounts the save created to the page's accounts. */
  onCreated: (accounts: Account[]) => void;
  /** Leaves the review for the file form; `notice` says what happened. */
  onAnother: (notice?: string) => void;
}) {
  const { api } = ctx;
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const id = (part: string) => `${uid}-${part.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const targets = accounts.filter((a) => a.trackingMode === "HOLDINGS");
  // Accounts that track transactions, which in Wealthfolio include NOT_SET; the unarchived ones are compared.
  const compared = allAccounts.filter((a) => a.trackingMode !== "HOLDINGS" && !a.isArchived);
  // How the screen names each account: told apart from another account of the same name.
  const labels = accountLabels(allAccounts);
  // Like a hidden, archived or missing one, a remembered account that no longer tracks holdings is
  // ignored, and its row says why.
  const usable: HoldingsAccountChoices = Object.fromEntries(
    Object.entries(accountChoices).filter(([, account]) => account === LEFT_OUT || targets.some((a) => a.id === account)),
  );
  const ignored: Record<string, Ignored> = {
    ...unavailable,
    ...Object.fromEntries(
      Object.entries(accountChoices).flatMap(([key, account]) => {
        const found = accounts.find((a) => a.id === account && a.trackingMode !== "HOLDINGS");
        return found ? [[key, { ids: [found.id], name: labels.get(found.id)?.text ?? found.name }]] : [];
      }),
    ),
  };
  const items = useMemo(() => holdingItems(holdings), [holdings]);
  const itemOf = new Map(items.map((item) => [item.key, item]));
  const labelOf = new Map(items.map((item, i) => [item.key, `${item.name.trim()}${nameNumber(items, i, item.noun)}`]));
  const investor = investorKey(holdings.investor);
  const date = longDate(holdings.date);
  // Printed zeros never go in a snapshot; misread lines hold back their asset, so they need one.
  const snapshotKeys = new Set(holdings.sources.flatMap((s) => [...s.holdings, ...(s.misread ?? [])].map(holdingKey)));

  // A new account each select offers, created when the holdings are saved: the investor's, named after
  // the depository or "Mutual funds", and each folio's, demat account's and PRAN's, named after it.
  const [renamed, setRenamed] = useState<Record<string, string>>({});
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  // The accounts this review created, by proposed ID: saving again goes into them, never creating another.
  const created = useRef(new Map<string, Account>());
  // Proposals whose new account Wealthfolio answered with an ID the review can't use (`createdId`): it
  // may have created one anyway, so this review never asks for another.
  const unusable = useRef(new Set<string>());
  // Names a save tried and couldn't create, kept while the created accounts take theirs.
  const tried = useRef<Record<string, string>>({});
  const proposalNames = proposedNames(
    [{ key: investor, base: holdingsBase(statement.file_type) }, ...holdings.sources.map((s) => ({ key: sourceKey(s), base: sourceBase(s) }))],
    allAccounts.flatMap((a) => [a.name, labels.get(a.id)!.text]),
    { ...tried.current, ...renamed },
  );
  const proposed = (key: string): Proposed => ({ id: proposedId(key), name: proposalNames.get(key) ?? "" });
  // Accounts this review creates don't change what it preselected.
  const proposeNew = useRef(targets.length === 0).current;

  // The review's own choices, over the remembered ones.
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [answers, setAnswers] = useState<Record<string, FundChoice | undefined>>({});
  const [matched, setMatched] = useState<Record<string, ChosenFund>>({});
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set());
  // Holdings whose question was answered in this review: only their answers are listed under
  // Questions for you, whatever their row's Change picks later. Change on another row is a change there.
  const [fromQuestion, setFromQuestion] = useState<ReadonlySet<string>>(new Set());
  const [costs, setCosts] = useState<ReadonlyMap<string, ReadonlyMap<string, string>>>(new Map());
  // Answers to the rare questions, by account: keep (true) or remove an account's units of a
  // position, replace (true) or keep an old asset, and keep (true) or replace the holdings saved for the date.
  const [keeps, setKeeps] = useState<ReadonlyMap<string, ReadonlyMap<string, boolean>>>(new Map());
  const [replaced, setReplaced] = useState<ReadonlyMap<string, ReadonlyMap<string, boolean>>>(new Map());
  const [sameDate, setSameDate] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [alsoSave, setAlsoSave] = useState<ReadonlySet<string>>(new Set());
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const [open, setOpenState] = useState<Record<string, boolean>>({});
  const setOpen = (key: string, yes: boolean) => setOpenState((all) => ({ ...all, [key]: yes }));
  const [editor, setEditor] = useState<Editor | null>(null);
  const [nag, setNag] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  // The plan couldn't be worked out: with the add-on's own explanation, if it has one.
  const [prepareError, setPrepareError] = useState<{ why: string } | null>(null);
  const [result, setResult] = useState<SaveResult | null>(null);
  // Accounts the last save couldn't create; it saved nothing else, so the review stays.
  const [notCreated, setNotCreated] = useState<NotCreated[]>([]);
  // The last save stopped at a check of what it was about to write (`PlanBug`).
  const [stopped, setStopped] = useState(false);
  const [saving, setSaving] = useState<Record<string, "saving" | "saved" | "failed">>({});
  // Bumped when the page is opened again: Wealthfolio may have changed meanwhile.
  const [generation, setGeneration] = useState(0);
  // Refreshed holdings can change the evidence for every snapshot and holding question.
  useEffect(() => {
    setSameDate(new Map());
    setKeeps(new Map());
    setReplaced(new Map());
  }, [generation]);
  const wide = useWide();

  // One status region says what changed, and the focus moves with the answers.
  const { said, announce, focusSoon } = useReviewFocus();

  // Each choice as the select shows it: an account ID, `LEFT_OUT`, "" for Same as above, null for none yet.
  // With no account that tracks holdings when the review starts, the investor's new one is chosen.
  const valueOf = (key: string): string | null =>
    key in picks ? picks[key] : key in ignored ? null : (usable[key] ?? (key === investor ? (proposeNew ? proposedId(investor) : null) : ""));
  /** Where a folio, demat account or PRAN goes: an account, `LEFT_OUT`, or undefined until chosen. */
  const destination = (source: Source) => {
    const own = valueOf(sourceKey(source));
    if (own === null) return undefined;
    if (own) return own;
    return valueOf(investor) || undefined;
  };
  const accountOf = (source: Source) => {
    const to = destination(source);
    return to && to !== LEFT_OUT ? to : undefined;
  };
  const choiceOf = (key: string): FundChoice | undefined =>
    key in answers ? answers[key] : matched[key] ? { fund: matched[key] } : fundChoices[key];
  const fundOf = (key: string) => {
    const choice = choiceOf(key);
    return choice && "fund" in choice ? choice.fund : undefined;
  };
  const assetOf = (h: StatementHolding) => {
    const fund = fundForPlan(fundOf(holdingKey(h)));
    // A remembered statement-price choice can predate a corrected statement name.
    return fund?.statementPrices ? { ...fund, name: h.name } : fund;
  };
  const sourcesOf = (key: string) => holdings.sources.filter((s) => [...s.holdings, ...(s.misread ?? [])].some((h) => holdingKey(h) === key));
  const savedSource = (s: Source) => destination(s) !== LEFT_OUT;
  // Accounts whose holdings already saved for the statement's date the user chose to keep: nothing is
  // saved there, so what goes there needs no answers.
  const keptSaved = new Set((prepared?.plans ?? []).filter((plan) => replacesSnapshot(plan) && sameDate.get(plan.accountId) === true).map((p) => p.accountId));
  const savingSource = (s: Source) => savedSource(s) && !keptSaved.has(accountOf(s) ?? "");
  /**
   * A holding's units on the statement in what's saved, and, when the statement lists it in more than
   * one folio, demat account or PRAN, how many of them those units are in: "10 shares", "in 1 of 2
   * demat accounts". Printed zeros and misread lines count among the places it's listed in, but give
   * no units. With a misread line in what's saved, its units are unknown, so there's neither: it says
   * instead that each account the line goes to keeps its holding as it is, or doesn't get one.
   */
  const onStatement = (item: FundItem) => {
    const listed = holdings.sources.filter((s) => linesOf(s).some((h) => holdingKey(h) === item.key));
    const lines = (s: Source) => s.holdings.filter((h) => holdingKey(h) === item.key);
    const misread = (s: Source) => !!s.misread?.some((h) => holdingKey(h) === item.key);
    const known = !listed.some((s) => savingSource(s) && misread(s));
    if (!known) {
      // Those accounts are named when another saved place of the holding goes elsewhere, once each is chosen.
      const to = new Set(listed.filter(savingSource).map(accountOf));
      const held = [...new Set(listed.filter((s) => savingSource(s) && misread(s)).map(accountOf))];
      const names = held.includes(undefined) || held.length === to.size ? undefined : list(held.map((accountId) => accountName(accountId!)));
      return {
        where: !names ? "a line may have been misread, so the import leaves its holding as it is, or doesn't add one"
          : held.length > 1 ? `lines going to ${names} may have been misread, so ${names} keep their holdings as they are, or don't get one`
          : `a line going to ${names} may have been misread, so ${names} keeps its holding as it is, or doesn't get one`,
      };
    }
    const saving = listed.filter((s) => savingSource(s) && lines(s).length > 0);
    const places = new Set(listed.map((s) => s.kind)).size === 1 ? PLACES[listed[0].kind] : "places on this statement";
    return {
      units: unitWords(item, saving.flatMap(lines).reduce((total, h) => format(add(dec(total), dec(h.units))), "0")),
      where: listed.length > 1 ? `in ${saving.length < listed.length ? `${saving.length} of ` : ""}${listed.length} ${places}` : undefined,
    };
  };

  // Holdings that need an answer: on the statement with units or a misread line, in a folio, demat
  // account or PRAN that's saved, and with no asset confirmed.
  const questionKeys = items
    .filter((item) => snapshotKeys.has(item.key) && sourcesOf(item.key).some(savingSource) && !choiceOf(item.key))
    .map((item) => item.key);
  const changing = editor?.kind === "change" ? editor.itemKey : undefined;
  const searches = useHoldingSearches(ctx, items, {
    wanted: changing && !questionKeys.includes(changing) ? [...questionKeys, changing] : questionKeys,
    handled,
    amfiSearches: amfi.searches,
    // Only a holding with no choice is answered this way: Change on a remembered one searches too.
    onMatch: (key, fund) => {
      if (!choiceOf(key)) {
        clearAssetWrites(key, { fund });
        setMatched((all) => ({ ...all, [key]: fund }));
      }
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
  const changingRef = useRef(changing);
  changingRef.current = changing;
  // A question shows once its first search is done, so funds AMFI confirms don't flash up as questions.
  const searched = useRef(new Set<string>());
  for (const { key } of items) {
    const auto = searches.get(key).auto;
    if (auto && auto.status !== "searching") searched.current.add(key);
  }
  const lookingUp = questionKeys.filter((key) => !searched.current.has(key));
  const openKeys = questionKeys.filter((key) => searched.current.has(key));
  const undecidedSources = holdings.sources.filter((s) => destination(s) === undefined);
  const accountQuestion = undecidedSources.length > 0;

  // The automatic plan: worked out again whenever the accounts or confirmed assets change, from reads
  // of Wealthfolio cached until Try again or the page is opened again.
  const cache = useRef({ reads: new Map<string, Promise<unknown>>(), profileOf: profiles(api) });
  const firstVisit = useRef(true);
  useEffect(() => {
    if (firstVisit.current) {
      firstVisit.current = false;
      return;
    }
    cache.current = { reads: new Map(), profileOf: profiles(api) };
    setGeneration((n) => n + 1);
  }, [visit]);

  const destinations = holdings.sources.map((s) => accountOf(s) ?? "");
  const [attempt, setAttempt] = useState(0);
  const signature = JSON.stringify([generation, attempt, destinations, items.map((item) => fundForPlan(fundOf(item.key)) ?? null)]);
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
    if (result) return;
    const run = ++latestPrepare.current;
    setPrepareError(null);
    prepare(signature).then(
      (next) => {
        if (run !== latestPrepare.current) return;
        if (prepared) {
          // Answers apply only to the snapshot or holding they were given for, including after a retry.
          const unchanged = (accountId: string, key?: string) => {
            const evidence = (plans: AccountPlan[]) => {
              const plan = plans.find((p) => p.accountId === accountId);
              if (!plan) return undefined;
              if (key === undefined) return { ...plan.existing,
                positions: [...plan.existing.positions].sort((a, b) => a.assetId.localeCompare(b.assetId)),
                cash: Object.entries(plan.existing.cash).sort(),
              };
              const facts = (p?: PlannedPosition) => {
                if (!p) return undefined;
                // A resolved asset's choice name is a label, including an older display-code placeholder.
                const asset = p.asset?.assetId ? { ...p.asset, name: undefined } : p.asset;
                return [p.ref, p.ask, p.existing, asset, p.lines, p.removable, p.heldBy, p.replacedBy];
              };
              const position = plan.positions.find((p) => p.key === key);
              return position && [plan.existing.date, facts(position),
                position.replaces?.map((key) => facts(plan.positions.find((p) => p.key === key)))];
            };
            const before = evidence(prepared.plans);
            return before !== undefined && JSON.stringify(before) === JSON.stringify(evidence(next.plans));
          };
          setSameDate((all) => new Map([...all].filter(([accountId]) => unchanged(accountId))));
          const fresh = (all: ReadonlyMap<string, ReadonlyMap<string, boolean>>) => new Map([...all].map(([accountId, answers]) =>
            [accountId, new Map([...answers].filter(([key]) => unchanged(accountId, key)))] as const));
          setKeeps(fresh);
          setReplaced(fresh);
        }
        setPrepared(next);
        settleRetry(true);
      },
      (e) => {
        if (run !== latestPrepare.current) return;
        api.logger.error(`Couldn't work out what will be saved: ${String(e)}`);
        const why = explanation(e);
        setPrepareError({ why });
        announce(`${CANT_PLAN}${why ? ` ${why}` : ""}`);
        settleRetry(false);
      },
    );
  }, [signature]);
  const current = prepared?.signature === signature ? prepared : null;

  async function prepare(signature: string): Promise<Prepared> {
    const bySource = holdings.sources.flatMap((source) => {
      const accountId = accountOf(source);
      return accountId ? [{ source, accountId }] : [];
    });
    const ids = [...new Set(bySource.map((s) => s.accountId))];
    const { reads, profileOf } = cache.current;
    const once = <T,>(key: string, read: () => Promise<T>): Promise<T> => {
      if (!reads.has(key)) {
        const promise = read();
        reads.set(key, promise);
        promise.catch(() => reads.delete(key));
      }
      return reads.get(key) as Promise<T>;
    };
    const [existingList, holdersRead] = await Promise.all([
      Promise.all(ids.map(async (accountId) => {
        // An account still to create has no snapshot, nor any import's record.
        const read = await once(`existing:${accountId}`, async () =>
          isProposed(accountId) ? { date: null, positions: [], cash: {}, later: [] } : readExisting(api, profileOf, accountId, holdings.date));
        // Each plan sets fields on these, so it gets its own copy.
        return [accountId, structuredClone(read)] as const;
      })),
      once("holders", () => holders(api, profileOf, allAccounts)),
    ]);
    const existing = new Map(existingList);
    const { held } = holdersRead;
    const modes = new Map(holdersRead.modes);
    const resolved = new Map<string, { assetId: string; symbol: string; exchangeMic?: string; manual: boolean }>();
    const assets = new Map(bySource.flatMap(({ source }) => [...source.holdings, ...(source.misread ?? [])].flatMap((h) => {
      const asset = assetOf(h);
      return asset ? [[fundRef(asset.symbol, asset.exchangeMic), asset] as const] : [];
    })));
    // Without a resolved asset, the choice's own fields create or find it on saving, as before.
    await Promise.all([...assets].map(async ([ref, asset]) => {
      try {
        const found = await once(`asset:${JSON.stringify([asset, holdersRead.modes.get(ref)])}`, async () => {
          let assetId = asset.assetId;
          if (!assetId && (asset.statementPrices || holdersRead.modes.get(ref) || asset.manual)) {
            const same = (await api.market.searchTicker(asset.symbol)).filter((r) =>
              r.existingAssetId && fundRef(r.canonicalSymbol || r.symbol, r.canonicalExchangeMic || r.exchangeMic) === ref);
            const type = instrumentType(asset.instrumentType);
            // Keep exact types first; snapshot saving defaults an unknown choice type to EQUITY.
            const exact = same.find((r) => instrumentType(r.quoteType) === type) ??
              (!/^(EQUITY|CRYPTO|FX|OPTION|METAL|BOND)$/.test(type) ? same.find((r) => instrumentType(r.quoteType) === "EQUITY") : undefined);
            assetId = exact?.existingAssetId;
          }
          if (!assetId && holdersRead.modes.get(ref)) throw new Error("Existing manual asset not found");
          if (!assetId) return undefined;
          // Throws for an asset deleted since it was chosen.
          const profile = await profileOf(assetId);
          return {
            assetId, symbol: profile.instrumentSymbol || asset.symbol, exchangeMic: profile.instrumentExchangeMic ?? undefined,
            manual: profile.quoteMode === "MANUAL",
          };
        });
        if (!found) return;
        resolved.set(ref, found);
        modes.set(ref, found.manual);
        modes.set(fundRef(found.symbol, found.exchangeMic), found.manual);
      } catch {
        // A manual asset's ID is needed to preserve its quote before saving.
        if (modes.get(ref) ?? asset.manual ?? asset.statementPrices) {
          throw new Explained(`Couldn't check how ${asset.name} is priced in Wealthfolio, which saving needs to keep its prices.`);
        }
        // Unresolved: left to the choice's fields.
      }
    }));
    const refs = new Map([...resolved.values()].map((asset) => [asset.assetId, fundRef(asset.symbol, asset.exchangeMic)]));
    const older = [...existing.values()].some((snapshot) => snapshot.date && snapshot.date < holdings.date && snapshot.positions.length > 0);
    const activities = older ? await once("activities", () => api.activities.getAll()) : [];
    const timeZone = older ? await once("timezone", () => engineTimeZone(api.settings)) : "UTC";
    for (const snapshot of existing.values()) {
      const split = splitSince(snapshot, holdings.date, activities, timeZone);
      for (const position of snapshot.positions) {
        position.ref = refs.get(position.assetId) ?? position.ref;
        position.manual = modes.get(position.ref) ?? position.manual;
        position.split = split.has(position.assetId);
      }
    }
    // Capture prices and same-day quote details before the host's snapshot write replaces them.
    const manualIds = new Set([
      ...[...existing.values()].flatMap((s) => s.positions.filter((p) => p.manual).map((p) => p.assetId)),
      ...[...resolved.values()].filter((a) => a.manual).map((a) => a.assetId),
    ]);
    const prices = new Map(await Promise.all([...manualIds].map(async (assetId) =>
      [assetId, await once(`price:${assetId}`, () => priceOn(api, assetId, holdings.date))] as const)));
    for (const snapshot of existing.values()) {
      for (const position of snapshot.positions) position.price = prices.get(position.assetId);
    }
    // Each folio, demat account and PRAN's earlier import into each account: a left-out one's units
    // stay, and those of one that now goes to another account may be counted there again.
    const records = await Promise.all(
      holdings.sources.flatMap((source) => ids.map((accountId) => ({ source, accountId }))).map(async ({ source, accountId }) => {
        const snapshot = existing.get(accountId)!;
        const record = await once(`record:${source.id}|${accountId}|${snapshot.date}`, () => readImported(api.storage, source, accountId, snapshot.date));
        return { key: `${source.id}|${accountId}`, snapshot, record };
      }),
    );
    // Earlier imports of the investor's folios, demat accounts and PRANs this statement doesn't list.
    const unlistedRecords = await Promise.all(ids.map(async (accountId) => {
      const snapshot = existing.get(accountId)!;
      const read = await once(`unlisted:${accountId}|${snapshot.date}`, () =>
        readUnlisted(api.storage, accountId, holdings.investor, holdings.sources, snapshot.date));
      return { accountId, snapshot, records: read };
    }));
    // The remembered choices of holdings recorded without an asset ID under a `fundRef` the account
    // doesn't hold, which may be their asset's earlier one; the statement's holdings' as they are now.
    const read = [...records, ...unlistedRecords.flatMap(({ snapshot, records }) => records.map((record) => ({ snapshot, record })))];
    const keys = new Set(read.flatMap(({ snapshot, record }) => {
      const heldHere = new Set(snapshot.positions.map((p) => p.ref));
      return [...record.remembered].flatMap(([ref, security]) => (heldHere.has(ref) || record.ids?.has(ref) ? [] : security.map(securityKey)));
    }));
    const now = new Map(items.map(({ key }) => [key, fundOf(key)] as const));
    const recordChoices = await readRecordChoices(api.storage, keys, now);
    const remembered = new Map(records.map(({ key, snapshot, record }) => [key, reconcileRecord(record, snapshot, recordChoices)]));
    const unlisted = new Map(unlistedRecords.map(({ accountId, snapshot, records }) =>
      [accountId, records.map(({ keys, ...record }) => ({ keys, ...reconcileRecord(record, snapshot, recordChoices) }))]));
    const plans = planSnapshots(holdings, {
      account: accountOf,
      asset: (holding) => {
        const asset = assetOf(holding);
        if (!asset) return undefined;
        // A remembered choice doesn't store the pricing mode; one priced from statements is manual until Wealthfolio says otherwise.
        const ref = fundRef(asset.symbol, asset.exchangeMic);
        // A remembered asset ID that no longer resolves would make Wealthfolio create a bare asset under it.
        return { ...asset, assetId: undefined, ...resolved.get(ref), manual: modes.get(ref) ?? asset.manual ?? asset.statementPrices };
      },
      existing: (accountId) => existing.get(accountId)!,
      remembered: (source, accountId) => remembered.get(`${source.id}|${accountId}`)?.remembered ?? new Map(),
      recorded: (source, accountId) => remembered.get(`${source.id}|${accountId}`) ?? {},
      heldElsewhere: (ref, accountId) => (held.get(ref) ?? []).filter((o) => o.id !== accountId),
      accountName,
      unlisted: (accountId) => unlisted.get(accountId) ?? [],
    });
    // The funds an account that tracks transactions already holds are compared with it, as Check units did.
    let checks: UnitCheck[] | undefined;
    const overlapping = items.some((item) => {
      const fund = fundOf(item.key);
      return fund && sourcesOf(item.key).some((s) => s.kind === "folio") &&
        (held.get(fundRef(fund.symbol, fund.exchangeMic)) ?? []).some((o) => o.tracksTransactions);
    }) || plans.some((plan) => plan.positions.some((p) => p.heldBy));
    if (overlapping && compared.length) {
      const timeZone = await once("timezone", () => engineTimeZone(api.settings));
      const activities = await once("activities", () => api.activities.getAll());
      // A choice without an asset ID is matched by the symbol and exchange on each asset's profile.
      const identities = new Map<string, string>();
      if (items.some((item) => fundOf(item.key) && !fundOf(item.key)!.assetId)) {
        const assetIds = new Set(activities.filter((a) => a.assetId && compared.some((account) => account.id === a.accountId)).map((a) => a.assetId));
        await Promise.all([...assetIds].map(async (assetId) => {
          const profile = await once(`profile:${assetId}`, () => api.assets.getProfile(assetId));
          identities.set(assetId, fundRef(profile.instrumentSymbol ?? "", profile.instrumentExchangeMic));
        }));
      }
      checks = checkUnits(holdings, { asset: assetOf, accounts: compared, activities, identities, timeZone });
    }
    return { signature, plans, quotes: new Map([...prices].flatMap(([assetId, p]) => p?.onDate ? [[assetId, p.onDate] as const] : [])), held, checks };
  }

  const choicesFor = (accountId: string, plan?: AccountPlan): Choices => {
    const overlap = plan
      ? plan.positions.filter((p) => p.heldBy && p.lines.some((l) => alsoSave.has(holdingKey(l.holding)))).map((p) => p.key)
      : [];
    return {
      flipped: new Set(overlap),
      costs: costs.get(accountId) ?? new Map(),
      keep: keeps.get(accountId) ?? new Map(),
      replace: replaced.get(accountId) ?? new Map(),
    };
  };
  // The plans of the accounts this import saves: not those whose saved holdings the user keeps.
  const allPlans = current?.plans ?? [];
  const plans = allPlans.filter((plan) => !keptSaved.has(plan.accountId));
  // Of those, the ones saving changes something in: a plan that saves none of the statement's rows
  // and keeps the account's holdings as they are creates no account and saves no snapshot.
  const toSave = plans.filter((plan) => !changesNothing(plan, choicesFor(plan.accountId, plan)));
  const previewPlans = plans.filter((plan) => toSave.includes(plan) ||
    asked(plan, choicesFor(plan.accountId, plan)).some((p) => undecided(p, choicesFor(plan.accountId, plan))));
  const clearPositionWrites = (affected: (plan: AccountPlan, position: PlannedPosition) => boolean) => {
    const removed = new Set((current?.plans ?? prepared?.plans ?? []).flatMap((plan) => plan.positions.filter((p) => affected(plan, p)).map((p) => `${plan.accountId}|${p.key}`)));
    const clean = <T,>(all: ReadonlyMap<string, ReadonlyMap<string, T>>) => new Map([...all].map(([account, values]) =>
      [account, new Map([...values].filter(([key]) => !removed.has(`${account}|${key}`)))]));
    setCosts(clean);
    setKeeps(clean);
    setReplaced(clean);
    setEditor((e) => e && removed.has(e.rowId) ? null : e);
  };
  const clearAssetWrites = (key: string, choice?: FundChoice) => {
    const next = choice && "fund" in choice ? choice.fund : undefined;
    const before = fundOf(key);
    const ref = next && fundRef(next.symbol, next.exchangeMic);
    if (before && ref === fundRef(before.symbol, before.exchangeMic) && next?.assetId === before.assetId) return;
    const accounts = new Set(sourcesOf(key).map(accountOf));
    clearPositionWrites((plan, p) => p.lines.some((l) => holdingKey(l.holding) === key) ||
      (accounts.has(plan.accountId) && !!ref && (p.ref === ref || p.lines.some((l) => {
        const asset = assetOf(l.holding);
        return asset && fundRef(asset.symbol, asset.exchangeMic) === ref;
      }))));
  };
  /**
   * The account as the screen names it, shown and in accessible names: told apart from another
   * account of the same name. A new account's name is its own: no other account has it.
   */
  function accountName(accountId: string) {
    const account = created.current.get(accountId) ?? [...created.current.values()].find((a) => a.id === accountId);
    if (account) return labels.get(account.id)?.text ?? account.name;
    if (isProposed(accountId)) return proposalNames.get(proposalKey(accountId)) ?? "";
    return labels.get(accountId)?.text ?? accountId;
  }
  const realAccountName = (accountId: string) =>
    allAccounts.find((a) => a.id === accountId)?.name ?? [...created.current.values()].find((a) => a.id === accountId)?.name ?? accountId;

  // The holdings that will be saved, a row each per account.
  const itemsIn = (position: PlannedPosition) =>
    [...new Set(position.lines.map((l) => holdingKey(l.holding)))].map((key) => itemOf.get(key)!);
  /** A statement row of an account's snapshot, as a ready row shows it. */
  const toRow = (plan: AccountPlan, position: PlannedPosition, chosen: Choices): ReadyRow => {
    const item = itemOf.get(holdingKey(position.lines[0].holding))!;
    const choice = fundOf(item.key) ?? position.asset!;
    const fund = {
      ...choice,
      assetId: position.existing?.assetId ?? position.asset?.assetId ?? choice.assetId,
      manual: position.existing?.manual ?? position.asset?.manual ?? choice.manual,
    };
    const typed = chosen.costs.get(position.key);
    const rowId = `${plan.accountId}|${position.key}`;
    const name = shownName(item, fund);
    const listed = plan.positions.filter((p) => p.lines.length);
    const names = listed.map((p) => {
      const key = holdingKey(p.lines[0].holding);
      return { name: shownName(itemOf.get(key)!, fundOf(key)) };
    });
    return {
      id: rowId,
      accountId: plan.accountId,
      accountName: accountName(plan.accountId),
      position,
      item,
      items: itemsIn(position),
      fund,
      by: item.key in answers ? "you" : matched[item.key] ? "auto" : "before",
      name,
      label: `${name.trim()}${nameNumber(names, listed.indexOf(position), "holding")}`,
      units: unitWords(item, position.units!),
      cost: typed !== undefined
        ? { total: typed, from: "typed" }
        : position.cost ? { total: position.cost.total, from: position.cost.from } : undefined,
      notes: position.notes.filter((note) => !note.endsWith(OVERLAP_NOTE)),
      touched: touched.has(rowId) || position.lines.some((l) => touched.has(holdingKey(l.holding))),
    };
  };
  const rows: ReadyRow[] = plans.flatMap((plan) => {
    const chosen = choicesFor(plan.accountId, plan);
    return plan.positions.filter((p) => p.lines.length && !p.misread && included(p, chosen)).map((position) => toRow(plan, position, chosen));
  });
  // Holdings of folios, demat accounts and PRANs whose account isn't chosen yet, or of every saved
  // one while no snapshot could be worked out: shown as they'll be saved, without what the account's
  // snapshot would add, such as a cost from earlier holdings, and with Change to fix what's wrong.
  const unplanned = !prepared && prepareError ? holdings.sources.filter((s) => destination(s) !== LEFT_OUT) : undecidedSources;
  const waiting = new Map<string, PlannedPosition>();
  for (const source of unplanned) {
    for (const holding of source.holdings) {
      const asset = assetOf(holding);
      if (!asset) continue;
      const ref = fundRef(asset.symbol, asset.exchangeMic);
      const position = waiting.get(ref) ?? { key: ref, ref, name: asset.name || holding.name, asset, lines: [], include: true, notes: [], order: waiting.size };
      position.lines.push({ source, holding });
      waiting.set(ref, position);
    }
  }
  const source0 = (position: PlannedPosition) => position.lines[0].source;
  for (const position of waiting.values()) {
    const held = position.lines.map((l) => l.holding);
    const total = (values: string[]) => format(values.reduce((sum, v) => add(sum, dec(v)), dec("0")));
    position.units = total(held.map((h) => h.units));
    position.value = total(held.map((h) => h.value));
    if (held.every((h) => h.cost !== null)) position.cost = { total: total(held.map((h) => h.cost!)), from: "statement" };
    const item = itemOf.get(holdingKey(held[0]))!;
    rows.push({
      id: `|${position.key}`,
      accountId: "",
      accountName: accountOf(source0(position)) ? accountName(accountOf(source0(position))!) : "an account still to choose",
      position,
      item,
      items: itemsIn(position),
      fund: fundOf(item.key)!,
      by: item.key in answers ? "you" : matched[item.key] ? "auto" : "before",
      name: shownName(item, fundOf(item.key)),
      label: "",
      units: unitWords(item, position.units),
      cost: position.cost,
      notes: [],
      touched: touched.has(`|${position.key}`) || position.lines.some((l) => touched.has(holdingKey(l.holding))),
    });
  }
  rows.forEach((row, i) => {
    row.label = `${row.name.trim()}${nameNumber(rows, i, "holding")}`;
  });
  const readyKeys = new Set(rows.flatMap((r) => r.position.lines.map((l) => holdingKey(l.holding))));
  const autoCount = new Set(rows.filter((r) => r.by === "auto").map((r) => r.item.key)).size;

  // Funds that an account tracking transactions already holds.
  const comparison = (key: string): Comparison => {
    if (!current) return { kind: "checking" };
    const check = current.checks?.find((c) => c.lines.some((l) => holdingKey(l.holding) === key));
    if (!check) return { kind: "unknown", why: "No account that tracks transactions could be compared." };
    const status = unitStatus(check);
    if (status === "review" || check.held === undefined) return { kind: "unknown", why: check.problem ?? "" };
    if (status === "match") return { kind: "match" };
    const accounts = check.accounts.map((a) => ({ ...a, name: accountName(a.id) }));
    return { kind: "differ", theirs: `${units(format(check.held))} units`, ours: units(format(check.statement)), accounts, accountName: accounts.map((a) => a.name).join(", ") };
  };
  const trackedFunds = (prepared ? items : []).flatMap((item) => {
    const fund = fundOf(item.key);
    const folios = sourcesOf(item.key).filter((s) => s.kind === "folio" && !keptSaved.has(accountOf(s) ?? ""));
    if (!fund || !folios.length) return [];
    const inPlans = plans.flatMap((plan) => plan.positions.filter((p) => p.heldBy && p.lines.some((l) => holdingKey(l.holding) === item.key)));
    const by = (prepared!.held.get(inPlans[0]?.ref ?? fundRef(fund.symbol, fund.exchangeMic)) ?? []).filter((o) => o.tracksTransactions);
    if (!by.length) return [];
    const folioUnits = folios.flatMap((s) => s.holdings.filter((h) => holdingKey(h) === item.key)).map((h) => h.units);
    const canSave = folios.some((s) => accountOf(s));
    const savedHere = plans.some((plan) => plan.positions.some((p) => p.heldBy &&
      p.lines.some((l) => holdingKey(l.holding) === item.key) && included(p, choicesFor(plan.accountId, plan))));
    const plan = statementPlan(item);
    return [{
      accounts: by.map((o) => accountName(o.id)).join(", "),
      fund: {
        key: item.key,
        name: shownName(item, fund),
        label: "",
        badges: plan && <PlanBadges own={plan} />,
        units: unitsText(folioUnits.reduce((total, u) => format(add(dec(total), dec(u))), "0")),
        comparison: comparison(item.key),
        canSave,
        included: savedHere,
        notes: inPlans.flatMap((p) => p.notes.filter((note) => !note.endsWith(OVERLAP_NOTE))),
      } satisfies TrackedFund,
    }];
  });
  const allTracked = trackedFunds.map((t) => t.fund);
  allTracked.forEach((fund, i) => {
    fund.label = `${fund.name.trim()}${nameNumber(allTracked, i, "fund")}`;
  });
  const tracked: TrackedGroup[] = [...new Set(trackedFunds.map((t) => t.accounts))].map((accounts) => ({
    accounts,
    funds: trackedFunds.filter((t) => t.accounts === accounts).map((t) => t.fund),
  }));
  const trackedKeys = new Set(trackedFunds.filter((t) => !t.fund.included).map((t) => t.fund.key));
  // Accounts the screen names outside Save to: those that hold one of the statement's holdings, and
  // those its units are compared with. Save to's note says what their numbers mean too.
  const statementRefs = new Set([
    ...(prepared?.plans ?? []).flatMap((plan) => plan.positions.filter((p) => p.lines.length).map((p) => p.ref)),
    ...items.flatMap((item) => {
      const fund = fundOf(item.key);
      return fund ? [fundRef(fund.symbol, fund.exchangeMic)] : [];
    }),
  ]);
  const namedElsewhere = [
    ...[...statementRefs].flatMap((ref) => (prepared?.held.get(ref) ?? []).map((o) => o.id)),
    ...(prepared?.checks ?? []).flatMap((check) => check.accounts.map((a) => a.id)),
  ];
  const counted = trackedFunds.filter((t) => t.fund.included).map((t) => ({ key: t.fund.key, name: t.fund.name, label: t.fund.label }));
  const skipped = items.filter((item) => {
    const choice = choiceOf(item.key);
    return snapshotKeys.has(item.key) && choice && !("fund" in choice) && sourcesOf(item.key).some(savingSource);
  });
  // Funds already tracked elsewhere stay listed unless their account's saved snapshot is kept.
  const unsaved = items.filter((item) => {
    const lines = holdings.sources.filter((s) => s.holdings.some((h) => holdingKey(h) === item.key));
    return lines.length > 0 && lines.every((s) => !savedSource(s)) && !trackedKeys.has(item.key);
  });
  // Statement rows left out so that units aren't counted twice, or by an answer; not one still asked about.
  const defaulted = plans.flatMap((plan) => {
    const chosen = choicesFor(plan.accountId, plan);
    return plan.positions.filter((p) => p.lines.length && !p.misread && !p.heldBy && !included(p, chosen) && !undecided(p, chosen))
      .map((position) => ({ plan, position }));
  });
  // The account's own holdings that it keeps as they are, each with a note to check.
  const keptAsIs = plans.flatMap((plan) => {
    const chosen = choicesFor(plan.accountId, plan);
    return plan.positions.filter((p) => !p.lines.length && !p.misread && p.existing && !p.ask && p.notes.length && included(p, chosen))
      .map((position) => ({ plan, position }));
  });
  const sourceTitle = new Map(holdings.sources.map((s) => [s.label, s.title ?? s.label]));
  const leftOutLines = holdings.leftOut.map((line) => ({ name: line.name, where: sourceTitle.get(line.source) ?? line.source, reason: line.reason }));
  const notIncludedKeys = new Set([
    ...[...trackedKeys].filter((k) => !readyKeys.has(k)),
    ...skipped.map((i) => i.key),
    ...unsaved.map((i) => i.key),
    ...defaulted.flatMap(({ position }) => position.lines.map((l) => holdingKey(l.holding))).filter((k) => !readyKeys.has(k)),
    ...holdings.sources.flatMap((s) => [...(s.zero ?? []), ...(s.misread ?? [])].map(holdingKey)).filter((k) => !readyKeys.has(k)),
  ].filter((k) => !questionKeys.includes(k)));

  // The questions only some imports ask, from the plan as last worked out: an account's holdings
  // already saved for the statement's date first, then each holding the user must decide on.
  const askPlans = ((current ?? prepared)?.plans ?? []).filter((plan) => destinations.includes(plan.accountId));
  /** A position's name, as the Review screen shows it: a fund's without its plan and option. */
  const nameOf = (p: PlannedPosition) => {
    if (!p.lines.length) return FUND_SYMBOL.test(p.existing?.symbol ?? p.asset?.symbol ?? "") ? fundName(p.name) || p.name : p.name;
    const key = holdingKey(p.lines[0].holding);
    return shownName(itemOf.get(key)!, fundOf(key) ?? p.asset);
  };
  const setIn = <T,>(all: ReadonlyMap<string, ReadonlyMap<string, T>>, accountId: string, key: string, value: T | undefined) => {
    const next = new Map(all.get(accountId) ?? []);
    if (value === undefined) next.delete(key);
    else next.set(key, value);
    return new Map(all).set(accountId, next);
  };
  const sameAsks: Ask[] = askPlans.filter(replacesSnapshot).map((plan) => {
    const account = accountName(plan.accountId);
    const words = sameDateWords(account, holdings.date);
    // Holdings still waiting for an answer to which fund they are.
    const waitingHere = holdings.sources.filter((s) => accountOf(s) === plan.accountId)
      .flatMap((s) => s.holdings.filter((h) => !choiceOf(holdingKey(h))).map((h) => ({ name: h.name, units: h.units, noun: countedAs(h.kind) })));
    return {
      id: `same|${plan.accountId}`,
      accountId: plan.accountId,
      words: { ...words, line: "Replacing them with this statement changes:" },
      changes: sameDateChanges(plan, choicesFor(plan.accountId, plan), nameOf, waitingHere),
      target: `holdings in ${accountName(plan.accountId)} for ${date}`,
      answer: sameDate.get(plan.accountId),
      set: (answer) => setSameDate((all) => {
        const next = new Map(all);
        if (answer === undefined) next.delete(plan.accountId);
        else next.set(plan.accountId, answer);
        return next;
      }),
    };
  });
  const holdingAsks: Ask[] = askPlans.filter((plan) => !keptSaved.has(plan.accountId)).flatMap((plan) => {
    const chosen = choicesFor(plan.accountId, plan);
    const account = accountName(plan.accountId);
    // A kind of question at a time, in the statement's order, so a source's questions stay together.
    const asks = asked(plan, chosen).sort((a, b) => ASK_ORDER.indexOf(a.ask!.kind) - ASK_ORDER.indexOf(b.ask!.kind));
    return asks.map((position): Ask => {
      const replace = position.ask!.kind === "replace";
      const answer = replace
        ? (chosen.replace?.has(position.key) ? !chosen.replace.get(position.key) : undefined)
        : chosen.keep?.get(position.key);
      const row = position.ask!.kind === "overlap" ? plan.positions.find((p) => p.key === (position.ask as { row: string }).row) ?? position : position;
      return {
        id: `${plan.accountId}|${position.key}`,
        accountId: plan.accountId,
        words: holdingAskWords(plan, position, {
          account, name: nameOf, provider: (p) => (p.asset ? providerName(p.asset as ChosenFund) : undefined),
          // A statement row's name as printed, not its chosen asset's.
          statement: (p) => {
            const item = itemOf.get(holdingKey(p.lines[0].holding))!;
            return shownName(item);
          },
        }),
        target: `${nameOf(row)} in ${accountName(plan.accountId)}`,
        answer,
        set: replace
          ? (main) => {
              // Its row's cost and open edit go with it whenever it stops being saved.
              if (main !== false) clearPositionWrites((p, q) => p.accountId === plan.accountId && q.key === position.key);
              setReplaced((all) => setIn(all, plan.accountId, position.key, main === undefined ? undefined : !main));
            }
          : (main) => setKeeps((all) => setIn(all, plan.accountId, position.key, main)),
      };
    });
  });
  // Equal names in one account are told apart by number, as elsewhere.
  const targets0 = holdingAsks.map((a) => ({ name: a.target }));
  holdingAsks.forEach((a, i) => {
    const n = nameNumber(targets0, i, "holding");
    a.target += n;
  });
  const asks = [...sameAsks, ...holdingAsks];
  // Change answer's names, numbered when two answered lines still read the same.
  const answerNameOf = new Map(answerNames(asks.map((a) => a.answer === undefined ? undefined : a.words.receipt(a.answer))).map((n, i) => [asks[i].id, n]));
  const openAsks = asks.filter((a) => a.answer === undefined);
  // Only the rare questions are left: the snapshots they decide can be seen already.
  const answeredAll = openKeys.length === 0 && lookingUp.length === 0 && !accountQuestion;
  // Every open question: the account choice under Save to, and the questions section's cards.
  const openQuestions: OpenQuestions = {
    account: accountQuestion,
    checks: 0,
    cards: openKeys.length + openAsks.length,
    fundsOnly: !openAsks.length && openKeys.every((key) => itemOf.get(key)?.noun === "fund"),
  };
  const questionCount = questionTotal(openQuestions);
  // What the count includes besides the questions section's cards, which each line that counts them says.
  const countParts = questionParts(openQuestions);
  /** "14 questions left: the account choice and 13 fund questions" */
  const questionsWords = (words: string) => `${plural(questionCount, "question")} ${words}${countParts ? `: ${countParts}` : ""}`;
  // Nothing to save: every folio, demat account and PRAN is set to Don't save or goes to an account
  // whose saved holdings are kept, or saving changes nothing in the accounts the others go to.
  const nothing = !accountQuestion &&
    (holdings.sources.every((s) => destination(s) === LEFT_OUT || keptSaved.has(accountOf(s) ?? "")) || (!!current && !toSave.length));
  const keptPlans = askPlans.filter((plan) => keptSaved.has(plan.accountId));
  const keptWords = (plan: AccountPlan) => `The holdings in ${accountName(plan.accountId)} for ${date} are kept`;

  // A kept account that still holds funds this statement saves in another account would count them twice.
  const doubles = keptPlans.flatMap((kept) => {
    const held = new Map(kept.existing.positions.flatMap((p) => [[p.ref, p.assetId], [p.assetId, p.assetId]]));
    const found = plans.flatMap((plan) => {
      const chosen = choicesFor(plan.accountId, plan);
      return plan.positions.filter((p) => p.lines.length && !p.misread && included(p, chosen) &&
        (held.has(p.ref) || (!!p.asset?.assetId && held.has(p.asset.assetId)) || (!!p.existing && held.has(p.existing.assetId))))
        .map((position) => ({ plan, position }));
    });
    if (!found.length) return [];
    const account = accountName(kept.accountId);
    const sources = [...new Set(found.flatMap(({ position }) => position.lines.map((l) => l.source)))];
    const names = [...new Map(found.map(({ position }) => [
      held.get(position.ref) ?? held.get(position.asset?.assetId ?? "") ?? held.get(position.existing?.assetId ?? ""), nameOf(position),
    ])).values()];
    const funds = found.every(({ position }) => position.lines.every((l) => l.holding.kind === "fund"));
    const to = list([...new Set(found.map(({ plan }) => accountName(plan.accountId)))]);
    const text = names.length === 1
      ? `${account} will still hold ${names[0]}. Saving it in ${to} too would count its units twice.`
      : `${account} will still hold ${names.length} of these ${funds ? "funds" : "holdings"} (${list(names)}). Saving them in ${to} too would count their units twice.`;
    const button = sources.length === 1
      ? `Keep the ${(sources[0].title ?? sources[0].label).replace(/\s*\([^)]*\)$/, "")} in ${account}`
      : `Keep these ${sources.length} statement sections in ${account}`;
    return [{ accountId: kept.accountId, account, sources, text, button }];
  });

  // Ids the focus moves to.
  const ids = {
    heading: id("heading"),
    another: id("another"),
    keep: id("keep-reviewing"),
    summary: id("summary"),
    ready: id("ready"),
    questions: id("questions"),
    question: (key: string) => id(`q-${key}`),
    ask: (askId: string) => id(`ask-${sha256(askId)}`),
    askAnswer: (askId: string) => id(`ask-answer-${sha256(askId)}`),
    answerButton: (key: string) => id(`answer-${key}`),
    picker: (key: string) => id(`picker-${key}`),
    changePanel: (rowId: string) => id(`change-panel-${rowId}`),
    row: (row: ReadyRow, item = row.item) => ({ change: id(`change-${row.id}${item.key === row.item.key ? "" : `-${item.key}`}`), cost: id(`cost-${row.id}`), field: id(`cost-field-${row.id}`) }),
    showAll: id("show-all"),
    notCreated: id("not-created"),
    stopped: id("stopped"),
  };
  /** Focuses the first account question, opening Save part of it to another account when it's there. */
  const focusAccountQuestion = (force = false, origin?: Element | null) => {
    const source = undecidedSources.find((s) => valueOf(sourceKey(s)) === null);
    if (source) setOpen("part", true);
    focusSoon(source ? sourceKey(source) : investor, force, origin);
  };
  const askStop = (ask: Ask): QuestionStop => ({
    id: `ask|${ask.id}`,
    open: ask.answer === undefined,
    go: (force, origin) => focusSoon(ids.ask(ask.id), force, origin),
  });
  /**
   * Every question in the order it's shown, answered ones too: the account under Save to, then
   * holdings already saved for the date, the holdings to match and the other decisions.
   */
  const questionOrder = (): QuestionStop[] => [
    { id: "account", open: accountQuestion, go: focusAccountQuestion },
    ...sameAsks.map(askStop),
    ...items.map((item): QuestionStop => ({
      id: `fund|${item.key}`,
      open: openKeys.includes(item.key),
      go: (force, origin) => focusSoon(ids.question(item.key), force, origin),
    })),
    ...holdingAsks.map(askStop),
  ];
  const firstOpen = () => questionOrder().find((q) => q.open);
  /**
   * Why none of the statement's holdings that don't go to a kept account are saved, as Not included
   * in this save says of each: "every holding was skipped or is already tracked in Mutual funds".
   * Undefined when one of them has no reason it can name.
   */
  const whyNothing = (other: boolean) => {
    const skippedKeys = new Set(skipped.map((item) => item.key));
    const leftOut = new Set(defaulted.map(({ position }) => position));
    const trackers = new Set<string>();
    const found = new Set<number>();
    for (const s of holdings.sources.filter((s) => !keptSaved.has(accountOf(s) ?? ""))) {
      // Blank or negative units can leave a line only in leftOut, without a reason below.
      if (holdings.leftOut.filter((l) => l.source === s.label).length >
        (s.misread?.length ?? 0) + (s.zero?.length ?? 0)) return undefined;
      const plan = plans.find((p) => p.accountId === accountOf(s));
      for (const h of [...s.holdings, ...(s.misread ?? []), ...(s.zero ?? [])]) {
        const key = holdingKey(h);
        const position = plan?.positions.find((p) => p.lines.some((l) => l.source === s && l.holding === h));
        const reason = destination(s) === LEFT_OUT ? 4
          : s.zero?.includes(h) ? -1
          : s.misread?.includes(h) || position?.misread ? 3
          : skippedKeys.has(key) ? 0
          : position?.heldBy ? 1
          : position && leftOut.has(position) ? 2
          : -1;
        if (reason < 0) return undefined;
        if (reason === 1) for (const account of position!.heldBy!) trackers.add(account.name);
        found.add(reason);
      }
    }
    if (!found.size) return `the statement lists no ${other ? "other " : ""}holdings with units`;
    const reasons = [
      "was skipped",
      `is already tracked in ${trackers.size > 1 ? "at least one of " : ""}${list([...trackers])}`,
      "is left out so that units aren't counted twice",
      "may have been misread",
      "is set to Don't save",
    ];
    const words = reasons.filter((_, i) => found.has(i));
    return `every ${other ? "other " : ""}holding ${words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`}`;
  };
  /** What the bar says when nothing will be saved, and what's announced then once the last question is answered. */
  const nothingLine = () => {
    // What goes to accounts whose saved holdings aren't kept changes nothing there: why.
    const why = plans.length ? whyNothing(keptPlans.length > 0) ?? `no ${keptPlans.length ? "other " : ""}holding on this statement is ready to save` : undefined;
    if (keptPlans.length) {
      return `Nothing will change: you kept the holdings already saved in ${list(keptPlans.map((plan) => accountName(plan.accountId)))} for ${date}${why ? `, and ${why}` : ""}.`;
    }
    if (!plans.length) return "Nothing from this statement will be saved.";
    return `Nothing will be saved: ${why}.`;
  };
  const nothingWords = () =>
    keptPlans.length && !plans.length ? `Nothing will be saved. ${keptPlans.map(keptWords).join(". ")}.` : nothingLine();
  // The accounts the last save couldn't create, while something still goes to them.
  const missingNow = notCreated.filter((n) => current
    ? toSave.some((plan) => plan.accountId === n.accountId)
    : holdings.sources.some((s) => accountOf(s) === n.accountId));
  // Whether the review can be saved as it stands: the save button's checks, which Try again shares.
  const canSave = !questionCount && !lookingUp.length && !nothing && !!current && !editor && !renaming && busy === "" &&
    !prepareError && toSave.length > 0;

  // As "Reading the statement…" ends: says what's still looked up, until the first searches are done.
  useEffect(() => {
    if (lookingUp.length) announce(`Looking up ${plural(lookingUp.length, "holding")}…`);
  }, []);
  // Says what the first searches found, once they're all done and the plan is worked out, so the count
  // includes the questions about saved holdings.
  const initial = useRef<readonly string[] | null>(questionKeys);
  useEffect(() => {
    const keys = initial.current;
    if (!keys || !current || keys.some((key) => !searched.current.has(key))) return;
    initial.current = null;
    const found = keys.filter((key) => matched[key]).length;
    announce(`${found ? `${plural(found, "fund")} found automatically on AMFI. ` : ""}${questionCount ? `${questionsWords("for you")}.` : "No questions for you."}`);
  });
  // Once AMFI is turned on, the open questions are searched again: says how many it matched.
  const amfiFocus = useRef<Element | null>(null);
  const amfiBatch = useRef<{ keys: string[]; started: boolean; seen: number; origin: Element | null } | null>(null);
  const amfiSeen = useRef(amfi.searches);
  useEffect(() => {
    if (amfiSeen.current !== amfi.searches) {
      amfiSeen.current = amfi.searches;
      const keys = openKeys.filter((key) => itemOf.get(key)?.noun === "fund");
      amfiBatch.current = keys.length ? { keys, started: false, seen: 0, origin: amfiFocus.current } : null;
      amfiFocus.current = null;
      return;
    }
    const batch = amfiBatch.current;
    if (!batch) return;
    const running = batch.keys.some((key) => searches.get(key).auto?.status === "searching");
    if (running) {
      batch.started = true;
      return;
    }
    if (!batch.started && ++batch.seen < 3) return;
    if (!current || lookingUp.length) return;
    amfiBatch.current = null;
    const found = batch.keys.filter((key) => matched[key]).length;
    announce(`AMFI added: ${plural(found, "fund")} matched. ${questionCount ? `${questionsWords(questionCount === 1 ? "remains" : "remain")}.` : "No questions remain."}`);
    const first = firstOpen();
    if (first) first.go(false, batch.origin);
    else focusSoon(ids.summary, false, batch.origin);
  });

  // The question just answered, until the plan is worked out again with its answer.
  const afterAnswer = useRef<string | null>(null);
  const afterChange = useRef<{ key: string; accountId: string } | null>(null);
  const afterKept = useRef<string | null>(null);
  useEffect(() => {
    if (!current) return;
    if (afterKept.current) {
      const words = afterKept.current;
      afterKept.current = null;
      const next = firstOpen();
      if (next) next.go();
      else focusSoon(lookingUp.length ? ids.questions : nothing ? ids.summary : ids.ready);
      announce(nothing && !questionCount && !lookingUp.length ? nothingWords() : words);
    }
    const changed = afterChange.current;
    if (changed) {
      afterChange.current = null;
      const row = rows.find((r) => r.accountId === changed.accountId && r.position.lines.some((l) => holdingKey(l.holding) === changed.key));
      const plan = current.plans.find((p) => p.accountId === changed.accountId);
      const position = plan?.positions.find((p) => p.lines.some((l) => holdingKey(l.holding) === changed.key));
      if (plan && position?.ask && undecided(position, choicesFor(plan.accountId, plan))) {
        // Its Change button doesn't exist until the new question is answered.
        focusSoon(ids.ask(`${plan.accountId}|${position.key}`));
      } else {
        const target = row ?? (plan && position ? toRow(plan, position, choicesFor(plan.accountId, plan)) : undefined);
        focusSoon(target ? ids.row(target, itemOf.get(changed.key)!).change : rows.length ? ids.ready : ids.summary);
      }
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
    announce(nothing ? nothingWords() : "All questions answered. Ready to save.");
  });
  /** A rare question's answer: the focus moves on once the plan is worked out again with it. */
  const answerAsk = (ask: Ask, main: boolean) => {
    if (!current) return;
    ask.set(main);
    afterAnswer.current = askStop(ask).id;
    // Keeping an account's saved holdings closes the edits of what it would have saved.
    if (ask.id.startsWith("same|") && main && editor) {
      const inAccount = editor.kind === "cost" ? editor.accountId === ask.accountId : editor.rowId.startsWith(`${ask.accountId}|`);
      if (inAccount) closeEditor();
    }
  };
  const reopenAsk = (ask: Ask) => {
    ask.set(undefined);
    focusSoon(ids.ask(ask.id));
  };

  const answer = (key: string, choice: FundChoice) => {
    clearAssetWrites(key, choice);
    setAnswers((all) => ({ ...all, [key]: choice }));
    setFromQuestion((all) => new Set(all).add(key));
    setHandled((all) => new Set(all).add(key));
    setTouched((all) => new Set(all).add(key));
    searches.settle(key);
    // A holding's question below this one is there whatever the answer; any other question waits
    // for the plan, which the answer can change.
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
  const reopen = (key: string) => {
    if (busyEditor(`answer-${key}`)) return;
    clearAssetWrites(key);
    setAnswers((all) => ({ ...all, [key]: undefined }));
    focusSoon(ids.question(key));
  };

  // One edit at a time: asking for another keeps the open one's draft and goes back to it.
  const editorTarget = (e: Editor) => (e.kind === "cost" ? id(`cost-field-${e.rowId}`) : ids.changePanel(e.rowId));
  const busyEditor = (wanted: string) => {
    if (!editor || editor.rowId + editor.kind + (editor.kind === "change" ? editor.itemKey : "") === wanted) return false;
    setNag(true);
    focusSoon(editorTarget(editor), false, document.activeElement);
    announce("Save or cancel this edit first.");
    return true;
  };
  const closeEditor = (focusId?: string) => {
    if (focusId && editor) setTouched((all) => new Set(all).add(editor.rowId));
    setEditor(null);
    setNag(false);
    if (focusId) focusSoon(focusId, false, document.activeElement);
  };
  const handlers: ReadyHandlers = {
    ids: ids.row,
    label: (row, item) => `${labelOf.get(item.key)!}${row.accountId ? ` in ${accountName(row.accountId)}` : ""}`,
    editing: editor?.kind === "cost" ? { rowId: editor.rowId, draft: editor.draft, error: editor.error } : undefined,
    changing: editor?.kind === "change" ? editor.rowId : undefined,
    changingItem: editor?.kind === "change" ? editor.itemKey : undefined,
    changingAssetId: editor?.kind === "change"
      ? labelAssetId(rows.find((row) => row.id === editor.rowId)?.fund) ?? labelAssetId(fundOf(editor.itemKey))
      : undefined,
    nag,
    onChange: (row, item = row.item) => {
      if (busyEditor(row.id + "change" + item.key)) return;
      if (editor) return closeEditor(ids.row(row, item).change);
      setNag(false);
      setEditor({ kind: "change", rowId: row.id, itemKey: item.key, name: item.key === row.item.key ? row.name : item.name });
      focusSoon(ids.changePanel(row.id), false, document.activeElement);
    },
    onCost: (row) => {
      if (busyEditor(row.id + "cost")) return;
      setNag(false);
      setEditor({ kind: "cost", rowId: row.id, accountId: row.accountId, key: row.position.key, name: row.name, draft: row.cost?.from === "typed" ? row.cost.total : "", error: false });
      focusSoon(ids.row(row).field, false, document.activeElement);
    },
    onDraft: (draft) => setEditor((e) => (e?.kind === "cost" ? { ...e, draft, error: false } : e)),
    onSaveCost: () => {
      if (editor?.kind !== "cost") return;
      const amount = parseCost(editor.draft);
      if (!amount) {
        setEditor({ ...editor, error: true });
        return;
      }
      setCosts((all) => new Map(all).set(editor.accountId, new Map(all.get(editor.accountId) ?? []).set(editor.key, amount)));
      announce(`Purchase cost saved for ${editor.name}: ${rupees(amount)}.`);
      closeEditor(id(`cost-${editor.rowId}`));
    },
    onCancelCost: () => editor && closeEditor(id(`cost-${editor.rowId}`)),
    changePanel: (row) => {
      const item = itemOf.get(editor?.kind === "change" ? editor.itemKey : row.item.key)!;
      const holding = row.position.lines.find((l) => holdingKey(l.holding) === item.key)?.holding;
      if (!holding) return null; // A merged row can split before the effect moves this Change.
      const label = item.key === row.item.key ? row.label : handlers.label(row, item);
      return (
        <div id={ids.changePanel(row.id)} data-focus-first="true" tabIndex={-1} className="grid gap-3 rounded-lg border p-4">
          <p className="text-muted-foreground text-sm">On your statement: {item.statementAsset?.name && holding.details?.name
            ? readableName(holding.details.name) : item.name}</p>
          {nag && <p className="text-warning text-sm">Save or cancel this edit first.</p>}
          <Picker
            item={item}
            label={labelOf.get(item.key)!}
            search={searches.get(item.key)}
            searches={searches}
            base={ids.picker(`change-${item.key}`)}
            onUse={(fund) => change(row, item, { fund })}
            onStatementPrice={() => item.statementAsset && change(row, item, { fund: item.statementAsset })}
          >
            <Button type="button" variant="outline" aria-label={`Skip this holding: ${label}`} onClick={() => change(row, item, { leftOut: true })}>
              Skip this holding
            </Button>
            <Button type="button" variant="ghost" aria-label={`Cancel the change to ${label}`} onClick={() => closeEditor(ids.row(row, item).change)}>
              Cancel
            </Button>
          </Picker>
        </div>
      );
    },
  };
  // Keep Change on its holding's shown row after planning settles, or close it if none remains.
  // Only a failed first plan shows every active holding as unplanned; later failures wait for retry.
  useEffect(() => {
    if (editor?.kind !== "change" || (!current && (!prepareError || prepared))) return;
    const shown = [
      ...rows,
      ...defaulted.map(({ plan, position }) => toRow(plan, position, choicesFor(plan.accountId, plan))),
    ].filter((row) => row.position.lines.some((l) => holdingKey(l.holding) === editor.itemKey));
    if (shown.some((row) => row.id === editor.rowId)) return;
    const moved = shown[0];
    if (moved) setEditor({ ...editor, rowId: moved.id });
    else closeEditor();
  });
  const change = (row: ReadyRow, item: FundItem, choice: FundChoice) => {
    clearAssetWrites(item.key, choice);
    setAnswers((all) => ({ ...all, [item.key]: choice }));
    setHandled((all) => new Set(all).add(item.key));
    // The holding's row stays shown, whichever asset it now goes under.
    setTouched((all) => new Set(all).add(item.key));
    searches.settle(item.key);
    afterChange.current = { key: item.key, accountId: row.accountId };
    closeEditor();
    announce(`${item.key === row.item.key ? row.name : item.name}: ${answerWords(item, choice)}.`);
  };

  // Account choices: a change of where something goes clears what only it needed.
  const chooseAccounts = (chosen: Record<string, string>) => {
    const value = (key: string) => (key in chosen ? chosen[key] : valueOf(key));
    // Where each folio, demat account or PRAN goes after these choices: an account, `LEFT_OUT`, or undecided.
    const after = (source: Source) => {
      const own = value(sourceKey(source));
      if (own === null) return undefined;
      return own || value(investor) || undefined;
    };
    setPicks((all) => ({ ...all, ...chosen }));
    // A rename goes with its new account.
    if (renaming && renaming.key in chosen && chosen[renaming.key] !== proposedId(renaming.key)) setRenaming(null);
    const used = new Set(holdings.sources.map(after).filter((to) => to && to !== LEFT_OUT));
    // Answers and typed searches of holdings no longer saved go, and so do the costs and choices of
    // accounts nothing goes to any more. Saving a fund in both accounts stays for when it's saved again.
    const dropped = items.filter((item) => sourcesOf(item.key).every((s) => after(s) === LEFT_OUT)).map((i) => i.key);
    if (dropped.length) {
      setAnswers((all) => Object.fromEntries(Object.entries(all).filter(([k]) => !dropped.includes(k))));
      setFromQuestion((all) => new Set([...all].filter((k) => !dropped.includes(k))));
      for (const k of dropped) searches.settle(k);
    }
    const moved = holdings.sources.filter((s) => destination(s) !== after(s));
    const movedRefs = new Set(moved.flatMap((s) => s.holdings.flatMap((h) => {
      const asset = assetOf(h);
      return asset ? [fundRef(asset.symbol, asset.exchangeMic)] : [];
    })));
    clearPositionWrites((plan, p) => moved.some((s) => accountOf(s) === plan.accountId || after(s) === plan.accountId) &&
      (p.removable?.some((s) => moved.includes(s)) || movedRefs.has(p.ref) || p.lines.some((l) => {
        const asset = assetOf(l.holding);
        return moved.includes(l.source) || (asset && movedRefs.has(fundRef(asset.symbol, asset.exchangeMic)));
      })));
    const keepUsed = <T,>(map: ReadonlyMap<string, T>) => new Map([...map].filter(([accountId]) => used.has(accountId)));
    setCosts(keepUsed);
    setKeeps(keepUsed);
    setReplaced(keepUsed);
    setSameDate(keepUsed);
    if (editor) {
      const stillSaved = editor.kind === "cost"
        ? used.has(editor.accountId) && !keptSaved.has(editor.accountId)
        : sourcesOf(editor.itemKey).some((s) => after(s) && after(s) !== LEFT_OUT && !keptSaved.has(after(s)!));
      if (!stillSaved) closeEditor();
    }
  };
  const chooseAccount = (key: string, value: string) => void chooseAccounts({ [key]: value });

  // Rename edits a new account's name in place; its field and Rename button take the focus in turn.
  const renameIds = (key: string) => ({ rename: id(`rename-${key}`), field: id(`rename-field-${key}`) });
  const goToRename = (key: string) => {
    if (key !== investor) setOpen("part", true);
    focusSoon(renameIds(key).field, true);
  };
  const newLine = (key: string, label: string) => (
    <NewAccountLine
      proposed={proposed(key)}
      label={label}
      created="save"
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

  const searchChanges = items.filter((item) => {
    const s = searches.get(item.key);
    return !!s.text.trim() || !!s.typed || !!s.picked;
  }).length;
  const sizes = (map: ReadonlyMap<string, ReadonlySet<string> | ReadonlyMap<string, unknown>>) => [...map.values()].reduce((n, v) => n + v.size, 0);
  const changes = Object.entries(picks).filter(([key, value]) => value !== (accountChoices[key] ?? (key === investor ? null : ""))).length +
    Object.keys(answers).length + sizes(costs) + sizes(keeps) + sizes(replaced) + sameDate.size + alsoSave.size + searchChanges + (editor ? 1 : 0) +
    Object.keys(renamed).length + (renaming ? 1 : 0);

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

  const trackedSummary = (): TrackedSummary | undefined => {
    const notSaved = trackedFunds.filter((t) => !t.fund.included);
    if (!notSaved.length) return undefined;
    const differ = notSaved.map((t) => ({ t, c: t.fund.comparison })).find((x) => x.c.kind === "differ");
    return {
      count: notSaved.length,
      accounts: [...new Set(notSaved.map((t) => t.accounts))].join(" and "),
      differ: differ && differ.c.kind === "differ"
        ? { name: differ.t.fund.name, by: units(format(abs(sub(dec(differ.c.theirs.replace(/[^\d.-]/g, "")), dec(differ.c.ours.replace(/[^\d.-]/g, "")))))), accounts: differ.c.accounts }
        : undefined,
    };
  };

  /**
   * Saves each plan's snapshot, first creating its account if it's a new one. A plan whose account
   * isn't created, or whose snapshot isn't saved, saves nothing, and the others go on. `again` saves
   * what an earlier save left in one account, for its Try again: it creates the account if it wasn't,
   * never one that was, and saves its snapshot.
   */
  const runSave = async (again?: { key: string; batch: Pending }) => {
    // An account whose saved holdings are kept isn't saved, nor one where saving changes nothing.
    const run: Pending | null = again?.batch ?? (current && {
      plans: toSave,
      choices: new Map(toSave.map((plan) => [plan.accountId, choicesFor(plan.accountId, plan)])),
      // The statement's price for each manual-priced asset any account's snapshot lists.
      listed: new Map(toSave.flatMap((plan) =>
        pricesToSave(plan, choicesFor(plan.accountId, plan)).filter((p) => p.from === "statement").map((p) => [p.ref, p.price] as const))),
      quotes: current.quotes,
      warnings: rows.flatMap((row) => planWarnings(row).map((warning) => ({ accountId: row.accountId, name: row.name, warning }))),
      tracked: trackedSummary(),
      kept: keptPlans.map((plan) => `${accountName(plan.accountId)}: the holdings already saved for ${date} were kept; nothing changed there.`),
      doubles: doubles.map((d) => d.text),
      selected: toSave,
      replacing: new Set(toSave.filter((plan) => sameDate.get(plan.accountId) === false).map((plan) => plan.accountId)),
      keptPlaces: new Set(keptPlans.map((plan) => snapshotPlace(plan.accountId, plan.date))),
    });
    // Only what was reviewed and confirmed is saved; a retry goes on with what an earlier save left.
    if (!run || (!again && !canSave)) return;
    if (!again) remember();
    // Firefox keeps the focus on the pressed button while it's disabled; the others drop it.
    const pressed = document.activeElement;
    setBusy("import");
    setNotCreated([]);
    setStopped(false);
    // A retry keeps what was saved, and replaces what it tries again.
    const before = again ? result : undefined;
    const pending = before?.pending;
    /** The account a plan goes to, as far as it's known: the one created for a proposal, once it is. */
    const accountOf = (accountId: string) => created.current.get(accountId)?.id ?? accountId;
    // Before anything is written: what's saved is what was approved, from the review or for a retry
    // from what the save it goes on with left, with the snapshots it saves.
    let snapshots: ReturnType<typeof checkSave>;
    try {
      const expected = again ? (pending?.plans ?? []).filter((plan) => plan.accountId === again.key) : toSave;
      if (again && expected.length !== 1) throw new PlanBug("The account retry has no single approved snapshot.");
      if (run.plans.some((plan) => unusable.current.has(plan.accountId) && !created.current.has(plan.accountId))) {
        throw new PlanBug("Wealthfolio answered an earlier request for a new account with an ID the review can't use.");
      }
      snapshots = checkSave({
        plans: run.plans,
        choices: run.choices,
        expected,
        approved: pending?.choices ?? new Map(toSave.map((plan) => [plan.accountId, choicesFor(plan.accountId, plan)])),
        replaces: (plan) => pending ? pending.replacing.has(plan.accountId) : sameDate.get(plan.accountId) === false,
        saved: before?.savedPlans ?? new Set(),
        accountOf,
      });
    } catch (e) {
      api.logger.error(`Nothing was saved: ${String(e)}`);
      setBusy("");
      if (e instanceof PlanBug) {
        setStopped(true);
        announce(PLAN_BUG);
        focusSoon(before ? ids.stopped : ids.notCreated, false, pressed);
      } else {
        api.toast.error(CANT_PLAN);
      }
      return;
    }
    const retried = new Set(run.plans.map((plan) => plan.accountId));
    const outcomes = new Map((before?.saved.accounts ?? []).map((a) => [a.key, a]));
    let unfinished = [...(before?.saved.unfinished ?? [])];
    let history = [...(before?.saved.history ?? [])];
    const savedPlans = new Set(before?.savedPlans ?? []);
    const savedPlaces = new Set(before?.savedPlaces ?? []);
    let bug = false;
    const missing: NotCreated[] = [];
    const left: AccountPlan[] = [];
    const made: Account[] = [];
    const nowRemembered: [string, string][] = [];
    const done = new Set<AccountPlan>();
    try {
      for (const plan of run.plans) {
        setSaving((all) => ({ ...all, [plan.accountId]: "saving" }));
        const chosen = run.choices.get(plan.accountId)!;
        const outcome: AccountOutcome = {
          key: plan.accountId,
          name: accountName(plan.accountId),
          isNew: isProposed(plan.accountId),
          date: plan.date,
          // The statement's holdings it saves, as the review's rows count them.
          holdings: plan.positions.filter((p) => p.lines.length && !p.misread && included(p, chosen)).length,
          state: "saved",
        };
        let accountId = plan.accountId;
        if (isProposed(accountId)) {
          let account = created.current.get(accountId);
          if (!account) {
            const name = accountName(accountId);
            try {
              account = await api.accounts.create(newAccount(name, "HOLDINGS"));
            } catch (e) {
              api.logger.error(`Couldn't create the account ${name}: ${String(e)}`);
              // Its name stays as shown while other new accounts take theirs.
              tried.current[proposalKey(accountId)] = name;
              missing.push({ accountId, name, error: String(e) });
              left.push(plan);
              outcomes.set(plan.accountId, { ...outcome, state: "not-created" });
              done.add(plan);
              setSaving((all) => ({ ...all, [plan.accountId]: "failed" }));
              continue;
            }
            // Its ID is checked before it's recorded or used: one the review knows already stops the save.
            try {
              createdId(account, [...accounts, ...allAccounts, ...created.current.values()].map((a) => a.id));
            } catch (e) {
              unusable.current.add(accountId);
              throw e;
            }
            created.current.set(accountId, account);
            made.push(account);
            // The choices that pointed at it are remembered now that it exists.
            for (const key of [investor, ...holdings.sources.map(sourceKey)]) {
              if (valueOf(key) === accountId) nowRemembered.push([key, account.id]);
            }
          }
          accountId = account.id;
        }
        outcome.accountId = accountId;
        outcome.name = accountName(plan.accountId);
        const into: AccountPlan = accountId === plan.accountId ? plan : { ...plan, accountId };
        const { holdings: positions, cash } = snapshots.get(plan)!;
        // The assets the save created or found, read once, and again for a retry.
        let assetIds: Promise<Map<string, string>> | undefined;
        const savedIds = (fresh = false) => (fresh ? savedAssets(api, accountId, plan.date) : (assetIds ??= savedAssets(api, accountId, plan.date)));
        // Right before saving: a real account, where no other plan of the review goes, as far as its
        // account is known, and where the user didn't keep the holdings, nor this review saved them.
        checkSnapshotPlace(accountId, plan.date, [
          ...(pending ?? run).selected.filter((p) => p !== plan).map((p) => snapshotPlace(accountOf(p.accountId), p.date)),
          ...(pending ?? run).keptPlaces,
          ...savedPlaces,
        ]);
        if (before) {
          unfinished = unfinished.filter((u) => u.accountId !== accountId);
          history = history.filter((h) => h.accountId !== accountId);
        }
        try {
          await api.snapshots.save(accountId, positions, cash, plan.date);
          savedPlans.add(plan.accountId);
          savedPlaces.add(snapshotPlace(accountId, plan.date));
        } catch (e) {
          api.logger.error(`Couldn't save the snapshot of ${realAccountName(accountId)} on ${plan.date}: ${String(e)}`);
          outcomes.set(plan.accountId, { ...outcome, state: "failed" });
          left.push(plan);
          done.add(plan);
          setSaving((all) => ({ ...all, [plan.accountId]: "failed" }));
          // A failed host save can already have written average-cost quotes.
          unfinished.push(...(await afterSave(api, into, chosen, run.listed, run.quotes, savedIds, false)));
          continue;
        }
        outcomes.set(plan.accountId, outcome);
        unfinished.push(...(await afterSave(api, into, chosen, run.listed, run.quotes, savedIds)));
        const writeHistory = async (fresh: boolean) => {
          // The IDs of the assets the save created or found, so that a later import can follow them
          // after their symbol or exchange changes. A record without one goes by remembered choices.
          const unknown = unidentified(plan, chosen);
          const found = unknown.length ? await savedIds(fresh) : new Map<string, string>();
          await saveImports(api.storage, accountId, plan.date, importedRefs(plan, chosen, found));
          await saveUnlisted(api.storage, plan.date, unlistedRefs(plan, chosen));
          // Each folio, demat account and PRAN with a record in the account, so a later statement
          // that doesn't list it finds what it added.
          await indexSources(api.storage, accountId, holdings.investor, [
            ...plan.sources,
            ...[...plan.unread, ...plan.reassigned].filter((u) => u.remembered.size > 0 || u.aside?.size).map((u) => u.source),
          ]);
          if (unknown.some((ref) => !found.has(ref))) throw new Error("an asset the save created or found isn't in the saved snapshot");
        };
        try {
          await writeHistory(false);
        } catch (e) {
          api.logger.error(`Couldn't save the import history of ${realAccountName(accountId)}: ${String(e)}`);
          history.push({ accountId, name: outcome.name, retry: () => writeHistory(true) });
        }
        done.add(plan);
        setSaving((all) => ({ ...all, [plan.accountId]: "saved" }));
      }
    } catch (e) {
      // Saving stopped part-way: the plans it didn't get to can be tried again.
      api.logger.error(`Saving stopped: ${String(e)}`);
      bug = e instanceof PlanBug;
      for (const plan of run.plans.filter((p) => !done.has(p))) {
        left.push(plan);
        const previous = outcomes.get(plan.accountId);
        outcomes.set(plan.accountId, previous ? { ...previous, accountId: previous.accountId ?? created.current.get(plan.accountId)?.id, state: "failed" } : {
          key: plan.accountId, accountId: created.current.get(plan.accountId)?.id, name: accountName(plan.accountId),
          isNew: isProposed(plan.accountId), date: plan.date, holdings: plan.positions.filter((p) => p.lines.length && !p.misread).length, state: "failed",
        });
      }
    } finally {
      setBusy("");
      // The accounts it created join the page's, and the choices that pointed at them now name them.
      if (made.length) onCreated(made);
      if (nowRemembered.length) {
        onRemember({ accounts: nowRemembered, funds: [] });
        setPicks((all) => ({ ...all, ...Object.fromEntries(nowRemembered) }));
      }
      const accounts = [...outcomes.values()];
      if (!before && missing.length > 0 && accounts.every((a) => a.state === "not-created")) {
        // Nothing was saved: the review stays as it was, its alert saying which accounts weren't created.
        setNotCreated(missing);
        focusSoon(ids.notCreated, false, pressed);
      } else {
        const stillLeft = [...(before?.pending?.plans ?? []).filter((plan) => !retried.has(plan.accountId)), ...left];
        setStopped(bug);
        if (bug) focusSoon(ids.stopped, false, pressed);
        setResult({
          saved: { accounts, unfinished, history },
          savedPlans,
          savedPlaces,
          tracked: run.tracked,
          conflicts: run.warnings.filter((w) => savedPlans.has(w.accountId)),
          pending: stillLeft.length ? { ...(pending ?? run), plans: stillLeft } : undefined,
          kept: run.kept,
          doubles: run.doubles,
        });
        if (before) {
          // The retried account's line says how it went, and takes the focus if its button went away.
          const outcome = outcomes.get(run.plans[0].accountId)!;
          announce([
            ...(bug ? [PLAN_BUG] : []),
            outcome.state === "saved" ? accountWords(outcome) : `The holdings in ${outcome.name} still weren't saved. Try again.`,
            ...unfinished.filter((u) => u.accountId === outcome.accountId).map((u) => `${unfinishedWords(u)} ${u.what === "price" ? "Retry saving the price." : "Retry saving the details."}`),
            ...(history.some((h) => h.accountId === outcome.accountId) ? ["Holdings saved, but the import history couldn't be saved. The next import may not know which holdings this statement added. Try again to save the import history."] : []),
          ].join(" "));
          if (!bug) focusSoon(resultIds(id("result")).account(outcome.key), false, pressed);
        } else {
          const saved = accounts.filter((a) => a.state === "saved").length;
          announce([
            ...(bug ? [PLAN_BUG] : []),
            saved === accounts.length ? "Holdings saved." : saved ? `Holdings saved in ${saved} of ${plural(accounts.length, "account")}.` : "No holdings were saved.",
            ...accounts.filter((a) => a.state !== "saved").map((a) => `${accountWords(a)} Try again for ${a.name}.`),
            ...unfinished.map((u) => `${unfinishedWords(u)} ${u.what === "price" ? "Retry saving the price." : "Retry saving the details."}`),
            ...(history.length ? ["Holdings saved, but the import history couldn't be saved. The next import may not know which holdings this statement added. Try again to save the import history."] : []),
          ].join(" "));
        }
      }
      for (const key of [QueryKeys.HOLDINGS, QueryKeys.SNAPSHOTS, QueryKeys.ACCOUNTS, QueryKeys.PORTFOLIO_SUMMARY, QueryKeys.HISTORY_VALUATION]) {
        invalidateQueries(api, key);
      }
    }
  };

  /** Saves again one price or set of details a save left. */
  const retryUnfinished = async (u: Unfinished) => {
    const pressed = document.activeElement;
    setBusy("import");
    const what = u.what === "price" ? `The price of ${u.name} on ${shortDate(u.date)}` : `The statement's details for ${u.name}`;
    try {
      await u.retry();
      setResult((r) => r && { ...r, saved: { ...r.saved, unfinished: r.saved.unfinished.map((x) => (x === u ? { ...x, done: true } : x)) } });
      announce(`${what} ${u.what === "price" ? "was" : "were"} saved.`);
    } catch (e) {
      api.logger.error(`Couldn't save ${what.toLowerCase()} again: ${String(e)}`);
      announce(`${what} still ${u.what === "price" ? "wasn't" : "weren't"} saved.`);
    } finally {
      invalidateQueries(api, QueryKeys.HOLDINGS);
      setBusy("");
      focusSoon(resultIds(id("result")).unfinished(u), false, pressed);
    }
  };

  /** Saves again the import history of each account whose snapshot was saved without it. */
  const retryHistory = async () => {
    if (!result) return;
    const pressed = document.activeElement;
    setBusy("import");
    const fixed = new Set<HistoryFailure>();
    for (const h of result.saved.history.filter((h) => !h.done)) {
      try {
        await h.retry();
        fixed.add(h);
      } catch (e) {
        api.logger.error(`Couldn't save the import history of ${realAccountName(h.accountId)} again: ${String(e)}`);
      }
    }
    setResult((r) => r && { ...r, saved: { ...r.saved, history: r.saved.history.map((h) => (fixed.has(h) ? { ...h, done: true } : h)) } });
    announce(fixed.size === result.saved.history.filter((h) => !h.done).length ? "The import history was saved." : "The import history still couldn't be saved.");
    setBusy("");
    focusSoon(resultIds(id("result")).history, false, pressed);
  };

  /** Try again beside an account the save left: creates it if needed, and saves its snapshot. */
  const retryAccount = (key: string) => {
    const pending = result?.pending;
    const plan = pending?.plans.find((p) => p.accountId === key);
    if (pending && plan) start(api.logger, runSave({ key, batch: { ...pending, plans: [plan] } }));
  };

  const review = (accountId: string) => {
    api.navigation.navigate(`/accounts/${accountId}`).catch(() => api.toast.error("Couldn't open the account."));
  };

  const kind = "cas_type" in statement ? `${KINDS[statement.file_type] ?? statement.file_type} summary statement` : `${KINDS[statement.file_type] ?? statement.file_type} statement`;
  const investorName = statement.investor_info.name?.trim() || statement.investor_info.email?.trim() || "This investor";
  const itemsShown = items.filter((item) => snapshotKeys.has(item.key) || holdings.sources.some((s) => (s.zero ?? []).some((h) => holdingKey(h) === item.key)));
  const editWhat = editor ? (editor.kind === "cost" ? `your purchase-cost edit for ${editor.name}` : `your change to ${editor.name}`) : "";
  const missingCosts = rows.filter((r) => !r.cost && r.accountId);
  /** The bar's disclosure of an account's whole snapshot after saving, shown above the bar. */
  const see = (plan: AccountPlan) => (
    <p key={`see:${plan.accountId}`}>
      <LinkButton
        alone
        type="button"
        aria-expanded={!!open[`snapshot:${plan.accountId}`]}
        aria-controls={id(`snapshot-${plan.accountId}`)}
        onClick={() => setOpen(`snapshot:${plan.accountId}`, !open[`snapshot:${plan.accountId}`])}
      >
        See the holdings in {accountName(plan.accountId)} on {date} after saving
      </LinkButton>
    </p>
  );
  const nextQuestion = () => {
    const first = firstOpen();
    if (first) first.go(true);
    else focusSoon(ids.questions, true);
  };

  const header = (
    <ReviewHeader
      ids={{ heading: ids.heading, another: ids.another, keep: ids.keep, discard: id("discard") }}
      title={`Holdings on ${date}`}
      lines={[`${kind} · ${investorName} · ${fileName}`, `Saves what you held on ${date}, not your purchases and sales.`]}
      changes={result ? 0 : changes}
      unfinished={!!result && (!!result.pending || result.saved.unfinished.some((u) => !u.done) || result.saved.history.some((h) => !h.done))}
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
    <p id={id("status")} role="status" className="sr-only" style={{ overflowWrap: "anywhere" }}>
      {busy === "import" ? "Saving…" : said}
    </p>
  );

  if (result) {
    return (
      <div className="grid grid-cols-1 gap-6">
        {header}
        {status}
        {stopped && (
          <div id={ids.stopped} tabIndex={-1}>
            <Alert variant="destructive">
              <AlertTitle>{PLAN_BUG}</AlertTitle>
            </Alert>
          </div>
        )}
        {(result.saved.accounts.length > 0 || !result.kept.length) && (
          <HoldingsResult
            result={result.saved}
            base={id("result")}
            onRetryAccount={retryAccount}
            onRetryUnfinished={(u) => start(api.logger, retryUnfinished(u))}
            onRetryHistory={() => start(api.logger, retryHistory())}
          />
        )}
        {result.kept.map((line) => <p key={line} className="text-sm" style={{ overflowWrap: "anywhere" }}>{line}</p>)}
        {result.doubles.map((line) => <p key={line} className="text-warning text-sm" style={{ overflowWrap: "anywhere" }}>{line}</p>)}
        {result.conflicts.map((c, i) => <p key={i} className="text-warning text-sm">{accountName(c.accountId)}, {c.name}: {c.warning}</p>)}
        {result.tracked && (
          <p className="text-sm">
            {plural(result.tracked.count, "fund")} already tracked in {result.tracked.accounts} {result.tracked.count === 1 ? "wasn't" : "weren't"} saved
            here too
            {result.tracked.differ ? (
              <>
                ; {result.tracked.differ.name} differs by {result.tracked.differ.by} units there.{" "}
                {result.tracked.differ.accounts.map((account) => (
                  <span key={account.id}>
                    <LinkButton type="button" onClick={() => review(account.id)}>
                      Review its transactions in {account.name}
                    </LinkButton>{" "}
                  </span>
                ))}
              </>
            ) : (
              "."
            )}
          </p>
        )}
      </div>
    );
  }

  const amfiFunds = openKeys.filter((key) => {
    const item = itemOf.get(key)!;
    const auto = searches.get(key).auto;
    return item.noun === "fund" && item.isin && auto?.status === "done" && !auto.amfi;
  }).length;
  const answeredKeys = items.filter((item) => fromQuestion.has(item.key) && answers[item.key] && snapshotKeys.has(item.key) && sourcesOf(item.key).some(savingSource)).map((i) => i.key);
  const anyQuestions = questionKeys.length > 0 || answeredKeys.length > 0 || asks.length > 0;
  const openCount = openKeys.length + openAsks.length;
  const answeredCount = answeredKeys.length + asks.length - openAsks.length;
  /** A rare question: its card while it's open, then its answered line. */
  const askView = (ask: Ask) => {
    if (ask.answer !== undefined) {
      return (
        <ul key={ask.id} className="grid">
          <AskAnswered text={ask.words.receipt(ask.answer)} name={answerNameOf.get(ask.id)} buttonId={ids.askAnswer(ask.id)} onChange={() => reopenAsk(ask)} />
        </ul>
      );
    }
    const name = (label: string) => `${label}: ${ask.target}`;
    return (
      <AskCard
        key={ask.id}
        headingId={ids.ask(ask.id)}
        title={ask.words.title}
        target={ask.target}
        main={{ label: ask.words.main, name: name(ask.words.main), onClick: () => answerAsk(ask, true) }}
        other={{ label: ask.words.other, name: name(ask.words.other), onClick: () => answerAsk(ask, false) }}
        note={ask.words.note}
        caution={ask.words.caution}
        why={ask.words.why ? { text: ask.words.why, open: !!open[`why:${ask.id}`], onOpenChange: (yes) => setOpen(`why:${ask.id}`, yes) } : undefined}
        disabled={busy !== "" || !current}
      >
        <p>{ask.words.line}</p>
        {ask.changes && (
          <ul className="list-disc ps-4">
            {ask.changes.map((change) => (
              <li key={change}>{change}</li>
            ))}
          </ul>
        )}
      </AskCard>
    );
  };
  /** The statement's holdings that would have gone to an account whose saved holdings are kept. */
  const keptHoldings = (plan: AccountPlan) =>
    holdings.sources.filter((s) => accountOf(s) === plan.accountId).flatMap((s) => s.holdings.map((h) => {
      const item = itemOf.get(holdingKey(h))!;
      return { key: `${s.id}|${item.key}`, name: shownName(item, fundOf(item.key)), units: unitWords(item, h.units) };
    }));
  /** Keeps the sources a double-count warning names in the account whose saved holdings are kept. */
  const keepInKept = (d: (typeof doubles)[number]) => {
    afterKept.current = `${d.sources.length === 1 ? `${d.sources[0].title ?? d.sources[0].label} now goes` : `${plural(d.sources.length, "statement section")} now go`} to ${d.account}, whose holdings for ${date} are kept.`;
    chooseAccounts(Object.fromEntries(d.sources.map((s) => [sourceKey(s), d.accountId])));
  };
  const laterPlans = toSave.filter((plan) => plan.existing.later.length > 0);
  const later = (plan: AccountPlan) =>
    `This saves holdings history for ${date}. The current holdings in ${accountName(plan.accountId)} still come from its snapshot of ${longDate(plan.existing.later[plan.existing.later.length - 1])}.`;

  return (
    <div className="space-y-6">
      {header}
      {status}
      <SearchDown down={searches.down} />
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{plural(itemsShown.length, "holding")}</Badge>
        {lookingUp.length > 0 ? (
          <Badge variant="outline">
            <Spinner /> Looking up {lookingUp.length}…
          </Badge>
        ) : (
          <>
            {keptPlans.map((plan) => (
              <Badge key={plan.accountId} variant="outline" className="max-w-full whitespace-normal" style={{ overflowWrap: "anywhere" }}>
                {accountName(plan.accountId)} kept as saved
              </Badge>
            ))}
            {(readyKeys.size > 0 || !keptPlans.length) && <Badge variant="outline">{readyKeys.size} ready</Badge>}
            {notIncludedKeys.size > 0 && <Badge variant="outline">{notIncludedKeys.size} not included</Badge>}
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
            statement: isDepository(statement) ? undefined : statement,
            nameOf: (key) => (itemOf.has(key) ? shownName(itemOf.get(key)!, fundOf(key)) : undefined),
            checksAccounts: isDepository(statement),
          }),
          ...(holdings.gaps ?? []).map(gapLine),
        ]}
        before="saving"
      />
      <SaveTo
        investorName={investorName}
        investorKey={investor}
        sources={holdings.sources}
        targets={targets}
        labels={labels}
        proposed={(key) => created.current.has(proposedId(key)) ? undefined : proposed(key)}
        newLine={newLine}
        values={Object.fromEntries([investor, ...holdings.sources.map(sourceKey)].map((key) => [key, valueOf(key)]))}
        ignored={Object.fromEntries(Object.entries(ignored).filter(([key]) => !(key in picks)))}
        named={namedElsewhere}
        remembered={!!usable[investor] && !(investor in picks)}
        open={!!open.part}
        onOpen={(yes) => setOpen("part", yes)}
        onChange={chooseAccount}
        partId={id("save-to")}
      />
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
                    <WrapButton type="button" onClick={() => { amfiFocus.current = document.activeElement; void amfi.check(); }}>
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
              <Spinner /> Looking up {plural(lookingUp.length, "holding")}…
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
                  {sameAsks.map((ask) => (
                    <AskAnswered key={ask.id} text={ask.words.receipt(ask.answer!)} name={answerNameOf.get(ask.id)} buttonId={ids.askAnswer(ask.id)} onChange={() => reopenAsk(ask)} />
                  ))}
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
                  {holdingAsks.map((ask) => (
                    <AskAnswered key={ask.id} text={ask.words.receipt(ask.answer!)} name={answerNameOf.get(ask.id)} buttonId={ids.askAnswer(ask.id)} onChange={() => reopenAsk(ask)} />
                  ))}
                </ul>
              </Disclosure>
            </div>
          ) : (
            <div className="grid gap-3">
              {sameAsks.map(askView)}
              {items
                .filter((item) => openKeys.includes(item.key) || answeredKeys.includes(item.key))
                .map((item) =>
                  openKeys.includes(item.key) ? (
                    <QuestionCard
                      key={item.key}
                      item={item}
                      label={labelOf.get(item.key)!}
                      action="save"
                      {...onStatement(item)}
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
              {holdingAsks.map(askView)}
            </div>
          )}
        </section>
      )}
      {keptPlans.map((plan) => (
        <section key={plan.accountId} aria-labelledby={id(`kept-${plan.accountId}`)} className="grid grid-cols-1 gap-2" style={{ overflowWrap: "anywhere" }}>
          <h3 id={id(`kept-${plan.accountId}`)} tabIndex={-1} className="text-muted-foreground text-sm font-semibold uppercase tracking-wide">
            {accountName(plan.accountId)}: nothing will be saved
          </h3>
          <p className="text-success text-sm">Its existing holdings will be kept for {date}.</p>
          <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <Disclosure
              alone
              label="Show this statement's holdings"
              ariaLabel={`Show this statement's holdings for ${accountName(plan.accountId)}`}
              open={!!open[`kept:${plan.accountId}`]}
              onOpenChange={(yes) => setOpen(`kept:${plan.accountId}`, yes)}
            >
              <ul className="mt-2 grid grid-cols-1 gap-1">
                {keptHoldings(plan).map((h) => (
                  <li key={h.key}>
                    {h.name} <span className="text-muted-foreground">· {h.units}</span>
                  </li>
                ))}
              </ul>
            </Disclosure>
          </div>
        </section>
      ))}
      {rows.length > 0 && (
        <section aria-labelledby={ids.ready} className="grid gap-3">
          <h3 id={ids.ready} tabIndex={-1} className="text-muted-foreground text-sm font-semibold uppercase tracking-wide">
            Ready to save ({rows.length})
          </h3>
          {autoCount > 0 && (
            <p className="text-muted-foreground text-sm">
              {plural(autoCount, "fund")} found automatically on AMFI. Change any that look wrong.
            </p>
          )}
          {laterPlans.map((plan) => (
            <p key={plan.accountId} className="text-warning text-sm">
              {later(plan)}
            </p>
          ))}
          {doubles.map((d) => (
            <div key={d.accountId} className="grid grid-cols-1 gap-2" style={{ overflowWrap: "anywhere" }}>
              <p className="text-warning text-sm">{d.text}</p>
              <div className="flex flex-wrap gap-2">
                <WrapButton type="button" variant="outline" disabled={busy !== ""} onClick={() => keepInKept(d)}>
                  {d.button}
                </WrapButton>
              </div>
            </div>
          ))}
          <ReadyTable
            ctx={ctx}
            rows={rows}
            date={holdings.date}
            wide={wide}
            showAll={showAll}
            onShowAll={() => {
              setShowAll(true);
              focusSoon(ids.ready, false, document.activeElement);
            }}
            showAllId={ids.showAll}
            handlers={handlers}
          />
        </section>
      )}
      {keptAsIs.length > 0 && (
        <section aria-labelledby={id("kept-as-is")} className="grid gap-2">
          <h3 id={id("kept-as-is")} tabIndex={-1} className="text-muted-foreground text-sm font-semibold uppercase tracking-wide">
            Kept as they are ({keptAsIs.length})
          </h3>
          <ul className="grid gap-2 text-sm">
            {keptAsIs.map(({ plan, position }) => (
              <li key={`${plan.accountId}|${position.key}`} className="grid grid-cols-1 gap-1">
                <span>
                  <span className="font-medium">{position.name}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    · {quantity(countedIn(position), position.existing!.units)} in {accountName(plan.accountId)}
                  </span>
                </span>
                {position.notes.map((note, i) => (
                  <span key={i} className="text-muted-foreground">
                    {note}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </section>
      )}
      <NotIncluded
        tracked={tracked}
        counted={counted}
        skipped={skipped.map((item) => ({ key: item.key, name: labelOf.get(item.key)! }))}
        unsaved={unsaved.map((item) => labelOf.get(item.key)!)}
        defaulted={defaulted.map(({ plan, position }) => {
          // A row left out can be changed to another asset, as a ready row can.
          const row = toRow(plan, position, choicesFor(plan.accountId, plan));
          const answered = position.ask?.kind === "replace"
            ? [`${accountName(plan.accountId)} keeps ${assetNames(plan.positions.filter((p) => position.replaces?.includes(p.key)))} for now, by your answer above.`]
            : [];
          return {
            key: row.id,
            name: `${row.name}${keptPlans.length || plans.length > 1 ? ` (${accountName(plan.accountId)})` : ""}`,
            notes: [...answered, ...position.notes.filter((note) => !note.endsWith(OVERLAP_NOTE))],
            change: (
              <>
                <LinkButton
                  id={ids.row(row).change}
                  type="button"
                  aria-expanded={handlers.changing === row.id && handlers.changingItem === row.item.key}
                  aria-label={`Change: ${row.label} in ${accountName(plan.accountId)}`}
                  onClick={() => handlers.onChange(row)}
                >
                  Change
                </LinkButton>
                <OtherChanges row={row} handlers={handlers} />
              </>
            ),
            panel: handlers.changing === row.id ? handlers.changePanel(row) : undefined,
          };
        })}
        lines={leftOutLines}
        open={open}
        setOpen={setOpen}
        onSaveBoth={(key) => {
          setAlsoSave((all) => new Set(all).add(key));
          focusSoon(ids.ready, false, document.activeElement);
          announce(`${shownName(itemOf.get(key)!, fundOf(key))} will be saved in both accounts.`);
        }}
        onDontSave={(key) => {
          const combined = new Set(plans.flatMap((plan) => plan.positions.filter((p) => p.heldBy &&
            p.lines.some((l) => holdingKey(l.holding) === key)).flatMap((p) => p.lines.map((l) => holdingKey(l.holding)))));
          setAlsoSave((all) => new Set([...all].filter((k) => !combined.has(k))));
          clearPositionWrites((_plan, p) => !!p.heldBy && p.lines.some((l) => holdingKey(l.holding) === key));
          focusSoon(id("not-included-heading"), false, document.activeElement);
        }}
        onReview={(accountId) => review(accountId)}
        onReopen={reopen}
        partId={id("not-included")}
      />
      {(missingNow.length > 0 || stopped) && (
        <div id={ids.notCreated} tabIndex={-1} className="grid gap-2">
          <NotCreatedAlert accounts={missingNow} nothing="saved" />
          {stopped && (
            <Alert variant="destructive">
              <AlertTitle>{PLAN_BUG}</AlertTitle>
              <AlertDescription>The review is as you left it.</AlertDescription>
            </Alert>
          )}
          <WrapButton type="button" variant="outline" className="justify-self-start" aria-label="Try again saving holdings" onClick={() => start(api.logger, runSave())} disabled={!canSave}>
            Try again
          </WrapButton>
        </div>
      )}
      {previewPlans.filter((plan) => open[`snapshot:${plan.accountId}`]).map((plan) => (
        // Its heading says whose holdings it shows, as two can be open at once.
        <section key={plan.accountId} id={id(`snapshot-${plan.accountId}`)} aria-labelledby={id(`snapshot-heading-${plan.accountId}`)} className="grid grid-cols-1 gap-2" style={{ overflowWrap: "anywhere" }}>
          <h3 id={id(`snapshot-heading-${plan.accountId}`)} className="text-muted-foreground text-sm font-semibold uppercase tracking-wide">
            Holdings in {accountName(plan.accountId)} on {date} after saving
          </h3>
          <SnapshotTable plan={plan} choices={choicesFor(plan.accountId, plan)} account={accountName(plan.accountId)} />
        </section>
      ))}
      <Footer
        summaryId={ids.summary}
        {...((): { lines: ReactNode[]; narrow?: Narrow } => {
          if (busy === "import") {
            return {
              lines: toSave.map((plan) => {
                const name = <span className="font-semibold">{accountName(plan.accountId)}</span>;
                const state = saving[plan.accountId];
                return (
                  <p key={plan.accountId}>
                    {state === "saved" ? (
                      <>
                        <Mark ok /> Saved {name}.
                      </>
                    ) : state === "failed" ? (
                      <>
                        <Mark ok={false} /> {name} wasn't saved.
                      </>
                    ) : isProposed(plan.accountId) && !created.current.has(plan.accountId) ? (
                      <>Creating {name} and saving…</>
                    ) : (
                      <>Saving to {name}…</>
                    )}
                  </p>
                );
              }),
            };
          }
          if (renaming) return { lines: [<p key="r" className="text-warning">Save or cancel the new account name first.</p>] };
          if (prepareError && !nothing) {
            return {
              lines: [
                <p key="x" className="text-destructive">{CANT_PLAN}</p>,
                ...(prepareError.why ? [<p key="why">{prepareError.why}</p>] : []),
              ],
            };
          }
          if (editor) return { lines: [<p key="e" className="text-warning">Save or cancel {editWhat} first.</p>] };
          if (lookingUp.length) return { lines: [<p key="l">Looking up {plural(lookingUp.length, "holding")}…</p>] };
          // A later snapshot's warning, which Ready to save shows too.
          const laterLine = (plan: AccountPlan) =>
            plan.existing.later.length ? [<p key={`later:${plan.accountId}`} className="text-warning">{later(plan)}</p>] : [];
          if (questionCount) {
            // Only the rare questions left: the snapshots they decide can be seen already.
            const left = <p key="q">{questionsWords("left")} before saving.</p>;
            const more = answeredAll && current ? previewPlans.flatMap((plan) => [...laterLine(plan), see(plan)]) : [];
            return { lines: [left, ...more], narrow: { brief: left, more, warnings: more.length ? previewPlans.filter((plan) => plan.existing.later.length).length : 0 } };
          }
          if (nothing) return { lines: [<p key="n">{nothingLine()}</p>] };
          if (!current) return { lines: [<p key="w" className="text-muted-foreground">Working out what will be saved…</p>] };
          const count = (plan: AccountPlan) => rows.filter((r) => r.accountId === plan.accountId).length;
          const parts = toSave.map((plan) => {
            const n = count(plan);
            const name = <span className="font-semibold">{accountName(plan.accountId)}</span>;
            // What the answers about its holdings do.
            const done = holdingAsks.filter((a) => a.accountId === plan.accountId && a.answer !== undefined).map((a) => a.words.done(a.answer!));
            const main = (
              <p key={`main:${plan.accountId}`}>
                {isProposed(plan.accountId) ? (
                  <>
                    Create the Wealthfolio account {name} and save {plural(n, "holding")} on {date}.
                  </>
                ) : plan.existing.date ? (
                  <>
                    Update {name} to {date} with {plural(n, "holding")} from this statement. Its other holdings and cash stay.
                  </>
                ) : (
                  <>
                    Save {plural(n, "holding")} in {name} on {date}.
                  </>
                )}
              </p>
            );
            const extra = [
              ...(done.length ? [<p key={`done:${plan.accountId}`} className="text-muted-foreground">{capital(done.join("; "))}.</p>] : []),
              ...laterLine(plan),
              see(plan),
            ];
            return { main, extra, block: <div key={plan.accountId} className="grid grid-cols-1 gap-1">{main}{extra}</div> };
          });
          const rest = [
            ...keptPlans.map((plan) => (
              <p key={`kept:${plan.accountId}`} className="text-muted-foreground">
                {accountName(plan.accountId)}: existing holdings kept for {date}.
              </p>
            )),
            // Accounts where saving would change nothing: none is created, and nothing is saved there.
            ...plans.filter((plan) => !toSave.includes(plan)).map((plan) => (
              <p key={`none:${plan.accountId}`} className="text-muted-foreground">
                {isProposed(plan.accountId)
                  ? `The new account ${accountName(plan.accountId)} won't be created: nothing ready to save goes into it.`
                  : `Nothing will be saved in ${accountName(plan.accountId)}.`}
              </p>
            )),
            ...doubles.map((d) => (
              <p key={`double:${d.accountId}`} className="text-warning">
                {d.text}
              </p>
            )),
            ...(missingCosts.length
              ? [
                  <p key="c" className="text-warning">
                    Purchase cost missing for {missingCosts.length} ·{" "}
                    <LinkButton type="button" onClick={() => focusSoon(ids.row(missingCosts[0]).cost, false, document.activeElement)}>
                      Add costs
                    </LinkButton>
                  </p>,
                ]
              : []),
          ];
          const lines = [...parts.map((part) => part.block), ...rest];
          if (!parts.length) return { lines };
          const warnings = laterPlans.length + doubles.length + (missingCosts.length ? 1 : 0);
          if (parts.length === 1) return { lines, narrow: { brief: parts[0].main, more: [...parts[0].extra, ...rest], warnings } };
          // Several accounts: one line for all of them, each account's own lines folded.
          const total = plural(toSave.reduce((n, plan) => n + count(plan), 0), "holding");
          const accountsCount = plural(toSave.length, "account");
          const creating = toSave.filter((plan) => isProposed(plan.accountId)).length;
          const brief = (
            <p key="brief">
              {creating
                ? `Create ${plural(creating, "new account")} and save ${total} in ${accountsCount} on ${date}.`
                : toSave.every((plan) => plan.existing.date)
                  ? `Update ${accountsCount} to ${date} with ${total} from this statement.`
                  : `Save ${total} in ${accountsCount} on ${date}.`}
            </p>
          );
          return { lines, narrow: { brief, more: lines, warnings } };
        })()}
        action={
          questionCount || lookingUp.length
            ? { label: toSave.every((p) => p.existing.date) && toSave.length ? "Update holdings" : "Save holdings", disabled: true }
            : nothing
              ? {
                  label: "Finish",
                  disabled: !!editor || !!renaming,
                  onClick: () => {
                    remember();
                    onAnother(`Finished: nothing from ${fileName} was saved.${keptPlans.length ? ` ${keptPlans.map(keptWords).join(". ")}.` : ""}`);
                  },
                }
              : {
                  label: busy === "import" ? "Saving…" : toSave.every((p) => p.existing.date) && toSave.length ? "Update holdings" : "Save holdings",
                  disabled: !canSave,
                  busy: busy === "import",
                  onClick: () => start(api.logger, runSave()),
                }
        }
        go={
          renaming
            ? { label: "Go to it", onClick: () => goToRename(renaming.key) }
            : (prepareError || (retrying && !editor)) && !nothing
            ? {
                label: "Try again",
                busy: retrying,
                onClick: () => {
                  // With an edit open, the button becomes its Go to it and keeps the focus.
                  retryFrom.current = editor || renaming ? null : document.activeElement;
                  setRetrying(true);
                  // Reads Wealthfolio afresh: the user may have fixed what stopped the plan there. The
                  // answers stay unless their evidence changed; opening the page again asks them anew.
                  cache.current = { reads: new Map(), profileOf: profiles(api) };
                  setAttempt((n) => n + 1);
                },
              }
            : editor
              ? { label: "Go to it", onClick: () => focusSoon(editorTarget(editor), true) }
              : questionCount && !lookingUp.length
                ? { label: questionCount === 1 ? "Go to the question" : "Go to the next question", onClick: nextQuestion }
                : undefined
        }
      />
    </div>
  );
}

/** What a save left to do, with what it was worked out from: Try again saves it. */
interface Pending {
  plans: AccountPlan[];
  choices: ReadonlyMap<string, Choices>;
  listed: ReadonlyMap<string, string>;
  quotes: ReadonlyMap<string, Quote>;
  /** Each plan's rows' warnings, shown once its snapshot is saved. */
  warnings: { accountId: string; name: string; warning: string }[];
  tracked?: TrackedSummary;
  /** Accounts whose holdings saved for the date were kept, and what that still counts twice. */
  kept: string[];
  doubles: string[];
  /** Every plan the review approved for saving. */
  selected: readonly AccountPlan[];
  /** The plans the user answered Replace for, by account ID in the review: their date has holdings saved already. */
  replacing: ReadonlySet<string>;
  /** Where the user kept the holdings saved for the date, as `snapshotPlace`. */
  keptPlaces: ReadonlySet<string>;
}

interface SaveResult {
  saved: SavedSnapshots;
  /** The plans saved, by their account ID in the review: a new account's proposed ID. */
  savedPlans: ReadonlySet<string>;
  /** Where they were saved, as `snapshotPlace`. */
  savedPlaces: ReadonlySet<string>;
  tracked?: TrackedSummary;
  conflicts: { accountId: string; name: string; warning: string }[];
  /** What some accounts didn't get, which each one's Try again saves. */
  pending?: Pending;
  kept: string[];
  doubles: string[];
}

interface TrackedSummary {
  count: number;
  accounts: string;
  differ?: { name: string; by: string; accounts: { id: string; name: string }[] };
}
