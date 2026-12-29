// Runs inside the sandboxed iframe that tests/browser/sandbox.ts builds. The page posts the
// packaged files as Blobs; this stands in for ctx.assets and drives the real CasParser, then
// mounts the import page on a fake host: accounts tracking transactions or holdings, some of them
// hidden or archived, accounts created as Wealthfolio creates them, in-memory storage, secrets and
// snapshots, a fund search, market data providers, recorded navigation and error toasts, and
// an import that stores rows the way Wealthfolio returns them. Snapshot saves write a manual
// asset's average cost as its quote for the day, and profile updates store every field as sent,
// both as Wealthfolio does. Activity imports, created transfers and links are checked against the
// rules the add-on's writes keep as they land. The parser's Workers can be made to stall or stop.
// Wealthfolio's own checks are left to the end-to-end run in the pull request. On the stubbed page
// (#388), the page starts at once, with Workers that answer with parsed statements and never start Pyodide.
// On the parser fuzz's page (#402), it starts only the parser, for tests/browser/parser-fuzz.ts's reads.
import type {
  Account,
  ActivityCreate,
  ActivityDetails,
  ActivityImport,
  ActivityUpdate,
  AddonAssets,
  AddonContext,
  CashActivitySearchRequest,
  Quote,
  SnapshotHoldingInput,
  SpendCategoryKind,
  SymbolSearchResult,
} from "@wealthfolio/addon-sdk";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { CasError, type CasErrorKind, CasParser } from "../../src/cas/parser";
import { isStatement, readablePeriod } from "../../src/cas/validate";
import { ImportPage } from "../../src/pages/import-page";
import type { CasData, CasScheme, DematAccount, Statement, TransactionType } from "../../src/cas/types";
// The sandbox can't fetch, so the bundle carries it.
import segregatedStatement from "../fixtures/made-up-cas-segregated.json";

interface HostAsset {
  symbol: string;
  instrumentSymbol?: string | null;
  exchangeMic: string | null;
  instrumentType?: string;
  name?: string | null;
  notes?: string | null;
  displayCode?: string | null;
  kind?: string;
  quoteCcy?: string;
  providerConfig?: unknown;
  metadata?: (Record<string, unknown> & { casStatement?: Record<string, unknown>; bond?: Record<string, unknown> }) | null;
  /**
   * The provider it was saved from, such as AMFI for a fund with AMFI selected, even if automatic
   * updates are off: its preferred provider unless `providerConfig` says otherwise. With neither, as
   * Wealthfolio 3.13.1 saves a Yahoo listing whose ticker needs no override, Wealthfolio picks the
   * provider itself: "Auto (default)" in its asset editor.
   */
  providerId?: string;
  /** Symbols its market data settings map providers to, such as AMFI to the fund's ISIN: a search for one finds it exactly. */
  aliases?: string[];
}

type WorkerFault = "" | "no-ready" | "no-reply" | "stop" | "fatal";

type HostActivity = Omit<ActivityDetails, "createdAt" | "updatedAt" | "accountName" | "accountCurrency" | "needsReview" | "metadata" | "comment" | "date">
  & Pick<ActivityImport, "charges" | "isExternal" | "sourceGroupId" | "symbol"> & {
    date: string;
    needsReview?: boolean;
    comment?: string | null;
    metadata?: Record<string, unknown> & {
      addons?: { "cas-importer"?: { folio?: string; casparserType?: TransactionType; description?: string } };
    };
  };

type HostAccount = Pick<Account, "id" | "name" | "currency" | "isActive" | "isArchived" | "provider" | "providerAccountId" | "accountNumber"> & { trackingMode: string };
const account = (id: string, name: string, trackingMode: string): HostAccount => ({ id, name, currency: "INR", isActive: true, isArchived: false, trackingMode });

const host = {
  // Wealthfolio's accounts. The add-on sees a change on its next read.
  accounts: [
    account("account-1", "Mutual funds", "TRANSACTIONS"),
    account("bank-1", "Savings", "TRANSACTIONS"),
    account("unset-1", "Not set", "NOT_SET"),
    account("holdings-1", "Demat", "HOLDINGS"),
    account("holdings-2", "Fund folios", "HOLDINGS"),
    { ...account("archived-1", "Archived funds", "HOLDINGS"), isActive: false },
    { ...account("hidden-1", "Hidden funds", "TRANSACTIONS"), isActive: false },
    { ...account("archived-2", "Old funds", "TRANSACTIONS"), isArchived: true },
    { ...account("hidden-2", "Hidden demat", "HOLDINGS"), isActive: false },
    { ...account("archived-3", "Old demat", "HOLDINGS"), isActive: false, isArchived: true },
  ],
  failAccounts: false,
  // What `accounts.create` was asked for, and the names it refuses.
  creates: [] as Record<string, unknown>[],
  failCreate: [] as string[],
  // The step of using a bank entry that fails: adding the fund account's transfer, changing the
  // entry into a transfer, linking the two, or returning the successful link's answer.
  failLinkStep: "" as "" | "create" | "update" | "link" | "answer",
  storage: new Map<string, string>(),
  // Storage refuses to set keys that start with this, before changing anything. Each key it refused,
  // with how many snapshot saves had been sent by then.
  failSetPrefix: "",
  failedSets: [] as { key: string; saves: number }[],
  secrets: new Map<string, string>(),
  activities: [] as HostActivity[],
  searches: [] as string[],
  // The searches the add-on is still waiting on, which a test that times out prints.
  unansweredSearches: [] as string[],
  pause: "password",
  pending: undefined as Promise<void> | undefined,
  resume: undefined as (() => void) | undefined,
  failHistory: false,
  failDelete: false,
  // Forgetting the saved password fails, as an unavailable secret store would.
  failForget: false,
  failImport: false,
  // Give the first two outgoing rows one line number on the next check of this account alone (#386).
  repeatLine: "",
  // Each call that writes to the portfolio, by name: to accounts, activities, snapshots, quotes, asset
  // profiles or Spending's categories, though not to the add-on's storage or secrets.
  writes: [] as string[],
  rejectLine: undefined as number | undefined,
  skipLine: undefined as number | undefined,
  // An invented second folio holding the fund with this ISIN, added to what the parser reads.
  sharedIsin: "",
  // A detailed statement's folio printed without a PAN.
  noPanFolio: "",
  // A family statement: this folio belongs to another investor, with a PAN of their own.
  otherInvestorFolio: "",
  // An invented fund house merger in the first folio, added to what the parser reads.
  merger: false,
  // Invented gifts: one received in the first folio, and one between two new folios of the same fund house.
  gifts: false,
  // The made-up statement's segregated portfolio and its main fund, in a folio of their own; "later"
  // as a statement starting after the credit would list them.
  segregated: false as boolean | "later",
  // Holdings dropped from a depository statement as if they had been sold.
  soldIsins: [] as string[],
  parseWarnings: [] as string[],
  // The statement has only an NPS account, with these schemes.
  onlyNps: undefined as { scheme: string; units: string }[] | undefined,
  npsPran: "XXXXXXXX9001",
  statementDate: "",
  depositoryAccounts: undefined as DematAccount[] | undefined,
  ambiguousSummary: false,
  // Summary statements print no ISIN for the funds with these.
  summaryWithoutIsin: [] as string[],
  // Summary statements print these funds' units as "N.A.", which the parser reads as 0.
  summaryMisread: [] as string[],
  reopen: () => {},
  // Asset pricing mode belongs to the asset, independently of any account or snapshot.
  pricingModes: {} as Record<string, string>,
  // Assets a save created or a profile update changed, by ID: what `snapshots.getByDate` and
  // `assets.getProfile` return. Others are funds on XBOM.
  assets: {} as Record<string, HostAsset>,
  // Forced opaque IDs verify that the add-on finds IDs returned by the host after saving.
  assetIds: {} as Record<string, string>,
  // Each asset's quotes, one per day and source.
  quotes: {} as Record<string, Quote[]>,
  failQuoteIds: [] as string[],
  failSearchQueries: [] as string[],
  emptySearchQueries: [] as string[],
  // Skip the default synthetic results for queries without a fixture or a saved asset.
  noDefaultSearchResults: false,
  // AMFI added in Wealthfolio's Settings → Market data. Off until a test adds it, as in a new profile.
  amfi: false,
  // How the market data providers are listed: as Wealthfolio 3.13.0 does, with AMFI's `enabled`
  // flag, or without AMFI, without the flag, or not at all.
  providers: "" as "" | "no-amfi" | "no-flag" | "fail",
  providerChecks: 0,
  // Routes the add-on opened in Wealthfolio.
  navigations: [] as string[],
  // Shows the same mounted page again, as Wealthfolio does when the page is opened again: the add-on's
  // frame stays loaded while another page is shown, and the page gets its route's location again.
  revisit: () => {},
  // What the search answers for these queries instead, made with `make`.
  answers: {} as Record<string, (SymbolSearchResult & { exactMatch?: boolean })[]>,
  // A provider's listing for a query, and AMFI's scheme for an ISIN, as the search lists them.
  make: {
    listing: (_query: string) => ({}) as SymbolSearchResult,
    scheme: (_isin: string) => ({}) as SymbolSearchResult,
  },
  failGetProfileIds: [] as string[],
  // How many getProfile calls failed for `failGetProfileIds`, so a test can tell a new read's failure
  // from an earlier one that left the same words on the page (#346).
  getProfileFailures: 0,
  failProfileIds: [] as string[],
  failSnapshotAccounts: [] as string[],
  // Each account's snapshots by date, as saved.
  snapshots: {} as Record<string, Record<string, { holdings: SnapshotHoldingInput[]; cash: Record<string, string>; source?: string }>>,
  saves: [] as { accountId: string; date: string }[],
  // What accounts that track transactions hold, by symbol on XBOM.
  held: {} as Record<string, string[]>,
  // Instead of `held`, an account without a snapshot holds what its trades and transfers add up to, as in Wealthfolio.
  holdingsFromActivities: false,
  parsed: 0,
  // The password each read was given, in order.
  passwords: [] as string[],
  // Workers started, one per parser. While a fault is set, each Worker never gets Python's files,
  // never gets a PDF, stops when given one, or answers it with a fatal Python error.
  workers: 0,
  workerFault: "" as WorkerFault,
  // Sets the fault, with limits short enough for a test on the waits that never end.
  breakWorkers: (_fault: WorkerFault) => {},
  toasts: [] as string[],
  // Transfers already in a pair, and the pairs the add-on linked.
  linked: [] as string[],
  links: [] as [string, string][],
  // The activity updates the add-on sent.
  updates: [] as ActivityUpdate[],
  // Wealthfolio's Spending: whether it's on, the accounts in it, each activity's splits and
  // categories by ID, and the categories the add-on removed. Its calls cover only accounts in it.
  spending: {
    enabled: false,
    accountIds: [] as string[],
    splits: {} as Record<string, { taxonomyId: string; categoryId: string }[]>,
    assignments: {} as Record<string, { taxonomyId: string; categoryId: string; source?: string }[]>,
    unassigned: [] as [string, SpendCategoryKind][],
    failContext: false,
    failSearch: false,
    // Activities whose categories can't be removed.
    failUnassign: [] as string[],
    // Results a page when the request sets none: 50, as in Wealthfolio.
    pageSize: 50,
    searches: [] as CashActivitySearchRequest[],
  },
  // Wealthfolio's timezone setting. Rows the add-on imports are stored at UTC midnight, on their day there too.
  timezone: "Asia/Kolkata",
  failSettings: false,
  // The part of the browser run under way, which sandbox.ts names here as each part starts.
  scenario: "",
  // Writes that broke a rule checked as they land (#389), with the part they landed in. sandbox.ts
  // fails the run with them. Kept apart from the host's answers, so its simulated errors still work.
  writeFailures: [] as { scenario: string; rule: string; detail: string }[],
  // What the browser test prints when a step fails (#252), kept apart from the records above: the
  // last 80 timestamped entries for host calls that returned a promise or threw, the calls not
  // answered yet, and each snapshot save's account, date, and when it was sent and answered,
  // or its error.
  diagnostics: {
    calls: [] as string[],
    inflight: new Set<string>(),
    saves: [] as { account: string; date: string; sentAt: string; doneAt?: string; error?: string }[],
  },
  // Parsed statements by the text of the "PDF" that stands for them, for the stubbed page.
  stubbed: {} as Record<string, unknown>,
};
declare global {
  interface Window {
    host: typeof host;
    fuzz?: (pdf: string, password: string) => Promise<FuzzOutcome>;
    result?: HarnessResult;
  }
}

interface HarnessResult {
  data?: Statement;
  wrongPassword?: string;
  error?: string;
  startMs?: number;
  parseMs?: number;
  maxFrameGapMs?: number;
  stubbed?: true;
  fuzz?: "ready" | "failed";
}
window.host = host;

window.Worker = class extends Worker {
  constructor(...args: ConstructorParameters<typeof Worker>) {
    super(...args);
    host.workers++;
  }

  override postMessage(message: { type: string; id?: number }, options?: StructuredSerializeOptions | Transferable[]) {
    const fault = host.workerFault;
    if ((fault === "no-ready" && message.type === "boot") || (fault === "no-reply" && message.type === "parse")) return;
    // The parser terminates the Worker itself; WebKit drops a terminated Worker's listeners.
    if (fault === "stop" && message.type === "parse") {
      setTimeout(() => this.dispatchEvent(new ErrorEvent("error", { message: "Stopped by the test", cancelable: true })));
      return;
    }
    if (fault === "fatal" && message.type === "parse") {
      setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: { id: message.id, fatal: true } })));
      return;
    }
    super.postMessage(message, options as StructuredSerializeOptions);
  }
};
const limits = { start: CasParser.startTimeoutMs, parse: CasParser.parseTimeoutMs };
host.breakWorkers = (fault) => {
  host.workerFault = fault;
  CasParser.startTimeoutMs = fault === "no-ready" ? 500 : limits.start;
  CasParser.parseTimeoutMs = fault === "no-reply" ? 500 : limits.parse;
};

const wait = async (operation: string) => {
  if (host.pause !== operation) return;
  host.pending ??= new Promise<void>((resolve) => {
    host.resume = () => {
      host.pause = "";
      host.pending = undefined;
      host.resume = undefined;
      resolve();
    };
  });
  await host.pending;
};
// Returns the search's own promise so the add-on awaits it directly; the side reaction removes
// its entry from `host.unansweredSearches` before the add-on resumes.
const unanswered = <T>(query: string, answer: () => Promise<T>) => {
  const answered = answer();
  host.unansweredSearches.push(query);
  const done = () => { host.unansweredSearches.splice(host.unansweredSearches.indexOf(query), 1); };
  answered.then(done, done);
  return answered;
};

const fund = (query: string): SymbolSearchResult & { quoteMode?: string } => ({
  symbol: `${query}.BO`,
  canonicalSymbol: query,
  canonicalExchangeMic: "XBOM",
  exchangeMic: "XBOM",
  exchange: "BSE",
  currency: "INR",
  quoteType: "MUTUALFUND",
  shortName: query,
  longName: `Fund ${query}`,
  providerId: "FAKE",
  providerSymbol: `${query}.BO`,
  index: "",
  score: 1,
  typeDisplay: "",
  quoteMode: host.pricingModes[query],
});

// Made-up results for the plan and option badges, for searches the tests type. Beside the Flexi Cap
// fund, printed as "Direct Plan - Growth": a match spelled another way, a mismatch in both, and names
// without an option, without either, or without a plan. Beside the Small Cap fund, printed with
// either field missing: a result with both, and one with another plan and option.
const planResults = new Map([
  ["Fictiva Flexi Cap", [
    "Fictiva Flexi Cap Fund DIRECT PLAN GROWTH",
    "Fictiva Flexi Cap Fund Reg IDCW",
    "Fictiva Flexi Cap Fund Dir",
    "Fictiva Flexi Cap Fund",
    "Fictiva Flexi Cap Fund Gr",
  ]],
  ["Pretend Small Cap", ["Pretend Small Cap Fund Dir Gr", "Pretend Small Cap Fund - Regular Plan - IDCW Payout"]],
  // Beside the CDSL demat fund whose name is cut short in "- DIRECT GROW": a match, and a mismatch in both.
  ["Fictiva Testbridge Global", [
    "FICTIVA TESTBRIDGE GLOBAL PLACEHOLDERS SAMPLES FUND - DIRECT PLAN - GROWTH",
    "Fictiva Testbridge Global Placeholders Samples Fd Reg IDCW-P",
  ]],
]);

// AMFI's scheme for a fund's ISIN or scheme code, the way Wealthfolio 3.12.0 lists it: no exchange,
// the scheme code as its symbol.
// shortcut: synthetic codes cover these fixtures; use an explicit map if a fixture collides.
const amfiCode = (isin: string) => String(100000 + (parseInt(isin.slice(3), 36) % 900000));
const amfiScheme = (code: string): SymbolSearchResult & { quoteMode?: string } => ({
  ...fund(code),
  symbol: code,
  canonicalSymbol: code,
  canonicalExchangeMic: undefined,
  exchangeMic: undefined,
  exchange: "AMFI",
  providerId: "AMFI",
  providerSymbol: code,
  dataSource: "AMFI",
  score: 0,
  longName: `Scheme ${code}`,
});

host.make = { listing: fund, scheme: (isin) => amfiScheme(amfiCode(isin)) };

// Adds the invented folio to every read while the test sets host.sharedIsin.
const parse = CasParser.prototype.parse;
CasParser.prototype.parse = async function (this: CasParser, pdf: ArrayBuffer, password: string) {
  host.passwords.push(password);
  const data = await parse.call(this, pdf, password);
  data.parse_warnings.push(...host.parseWarnings);
  host.parsed++;
  if (!("folios" in data)) {
    if (host.statementDate) data.statement_period.to = host.statementDate;
    if (host.onlyNps || host.depositoryAccounts) return {
      ...data,
      accounts: host.depositoryAccounts ?? [],
      nps: host.onlyNps ? {
        pran: host.npsPran, nps_sp: "TCRA", value: "100",
        schemes: host.onlyNps.map(({ scheme, units }) => ({
          scheme, fund_manager: "TEST PENSION FUND LIMITED", tier: "I", asset_class: "E", units, nav: "25.5", value: String(Number(units) * 25.5),
        })),
      } : null,
    };
    const sold = (h: { isin: string }) => !host.soldIsins.includes(h.isin);
    const accounts = data.accounts.map((a) => ({ ...a, equities: a.equities.filter(sold), mutual_funds: a.mutual_funds.filter(sold), bonds: a.bonds.filter(sold) }));
    return { ...data, accounts };
  }
  if (data.cas_type === "SUMMARY" && host.summaryWithoutIsin.length) {
    data.folios = data.folios.map((f) => ({
      ...f, schemes: f.schemes.map((s) => (s.isin && host.summaryWithoutIsin.includes(s.isin) ? { ...s, isin: null } : s)),
    }));
  }
  if (data.cas_type === "SUMMARY" && host.summaryMisread.length) {
    data.folios = data.folios.map((f) => ({
      ...f, schemes: f.schemes.map((s) => (s.isin && host.summaryMisread.includes(s.isin) ? { ...s, close: "0" } : s)),
    }));
  }
  if (host.ambiguousSummary && data.cas_type === "SUMMARY") {
    const [first, second, third, ...rest] = data.folios;
    return { ...data, folios: [{ ...first, schemes: [...first.schemes, ...third.schemes] }, second, ...rest] };
  }
  if (host.noPanFolio) data.folios = data.folios.map((f) => (f.folio === host.noPanFolio ? { ...f, PAN: null } : f));
  if (host.merger) data.folios[0].schemes.push(...mergedSchemes());
  if (host.gifts) {
    const [first] = data.folios;
    const [received, given, taken] = giftedSchemes();
    data.folios = [
      { ...first, schemes: [...first.schemes, received] },
      ...data.folios.slice(1),
      { ...first, folio: "92345678", schemes: [given] },
      { ...first, folio: "93456789", schemes: [taken] },
    ];
  }
  // After the gifts, so a gift's receiving folio can belong to the other investor.
  if (host.otherInvestorFolio) {
    data.folios = data.folios.map((f) => (f.folio === host.otherInvestorFolio ? { ...f, PAN: "FGHIJ5678K", name: "BHAVYA R TESTWALA" } : f));
  }
  if (host.segregated) {
    const [folio] = structuredClone(segregatedStatement as CasData).folios;
    if (host.segregated === "later") {
      const segregated = folio.schemes[1];
      segregated.transactions = segregated.transactions.filter((row) => row.type !== "SEGREGATION");
      segregated.open = "3067.481";
    }
    data.folios = [...data.folios, folio];
  }
  const [folio] = data.folios;
  const scheme = folio.schemes.find((s) => s.isin === host.sharedIsin);
  return scheme ? { ...data, folios: [...data.folios, { ...folio, folio: "91234568 / 34", schemes: [scheme] }] } : data;
};

/** A fund bought once and merged into another, in casparser's form. */
function mergedSchemes() {
  const row = (date: string, type: string, amount: string | null, units: string | null, nav: string | null, balance: string | null) =>
    ({ date, description: type, amount, units, nav, balance, type, dividend_rate: null, gift_folio: null }) as const;
  const scheme = (code: string, name: string, isin: string, close: string, transactions: ReturnType<typeof row>[]) => ({
    scheme: name, advisor: "DIRECT", rta_code: code, rta: "CAMS", type: "EQUITY", isin, amfi: null, nominees: [],
    open: "0", close, close_calculated: close, valuation: { date: "2025-03-31", nav: "21", cost: null, value: "0" }, transactions,
  });
  return [
    scheme("FOFDG", "Fictiva Old Fund - Direct Plan - Growth", "INFZ90K01OF7", "0.000", [
      row("2024-05-10", "PURCHASE", "1000.00", "99.995", "10.0000", "99.995"),
      row("2024-05-10", "STAMP_DUTY_TAX", "0.05", null, null, null),
      row("2024-08-01", "SWITCH_OUT_MERGER", "-1399.93", "-99.995", "14.0000", "0.000"),
    ]),
    scheme("FNFDG", "Fictiva New Fund - Direct Plan - Growth", "INFZ90K01NF5", "69.996", [
      row("2024-08-01", "SWITCH_IN_MERGER", "1399.93", "69.996", "20.0000", "69.996"),
    ]),
  ] as unknown as CasScheme[];
}

/** Gifts in casparser's form: one from a folio the statement doesn't include, and both sides of another. */
function giftedSchemes() {
  const row = (date: string, type: string, amount: string, units: string, nav: string, balance: string, description = type, gift_folio: string | null = null) =>
    ({ date, description, amount, units, nav, balance, type, dividend_rate: null, gift_folio }) as const;
  const scheme = (code: string, name: string, isin: string, close: string, transactions: ReturnType<typeof row>[]) => ({
    scheme: name, advisor: "DIRECT", rta_code: code, rta: "CAMS", type: "EQUITY", isin, amfi: null, nominees: [],
    open: "0", close, close_calculated: close, valuation: { date: "2025-03-31", nav: "26", cost: null, value: "0" }, transactions,
  });
  return [
    scheme("FGFDG", "Fictiva Gifted Fund - Direct Plan - Growth", "INFZ90K01GF3", "10.000", [
      row("2024-06-04", "GIFT_IN", "250.00", "10.000", "25.0000", "10.000", "Gifting of units - From Folio No.70000001", "70000001"),
    ]),
    scheme("FSFDG", "Fictiva Shared Fund - Direct Plan - Growth", "INFZ90K01SF6", "30.000", [
      row("2024-05-10", "PURCHASE", "1000.00", "50.000", "20.0000", "50.000"),
      row("2024-06-03", "GIFT_OUT", "-500.00", "-20.000", "25.0000", "30.000", "Gifting of units-TO Folio No: 93456789", "93456789"),
    ]),
    scheme("FSFDG", "Fictiva Shared Fund - Direct Plan - Growth", "INFZ90K01SF6", "20.000", [
      row("2024-06-03", "GIFT_IN", "500.00", "20.000", "25.0000", "20.000", "Gifting of units - From Folio No.92345678", "92345678"),
    ]),
  ] as unknown as CasScheme[];
}

const stored = (row: ActivityImport, i: number) =>
  ({
    ...row,
    id: `activity-${host.activities.length + i}`,
    date: `${row.date}T00:00:00+00:00`,
    // Wealthfolio 3.13.0 keeps an add-on's row ID behind the add-on's id, and its metadata under it.
    sourceRecordId: row.sourceRecordId ? `addon:cas-importer:${row.sourceRecordId}` : undefined,
    metadata: row.metadata ? { addons: { "cas-importer": row.metadata } } : undefined,
    // Wealthfolio finds or creates the row's asset by its symbol and exchange.
    assetId: row.symbol ? assetId({ symbol: row.symbol, exchangeMic: row.exchangeMic, instrumentType: row.instrumentType } as SnapshotHoldingInput) : "",
    assetSymbol: row.symbol ?? "",
    status: "POSTED",
    fee: row.fee == null ? null : String(row.fee),
    comment: undefined,
  }) as unknown as HostActivity;

// The rules each activity write keeps (#389), checked as it lands, before a test's next fixture edit
// can hide it. A broken rule goes to `host.writeFailures`; the write itself goes ahead.
const broken = (rule: string, detail: string) => void host.writeFailures.push({ scenario: host.scenario, rule, detail });
const described = (a: HostActivity) => `${a.id} (${a.activityType} in ${a.accountId} on ${String(a.date).slice(0, 10)})`;
const RECORD_PREFIX = "addon:cas-importer:";
const BANK_KEY_PREFIX = "cas-importer-bank:";
// What `indexActivities` in src/cas/plan.ts matches the add-on's imported rows by: account and row ID.
const recordKey = (a: HostActivity) => JSON.stringify([a.accountId, a.sourceRecordId]);

/**
 * Each row an import saves has a row ID behind the add-on's prefix, saved once per account in the
 * batch; only Import anyway repeats one Wealthfolio has. Rows without the add-on's ID, such as those
 * a test enters by hand, don't count.
 */
function checkImported(added: (HostActivity & { forceImport?: boolean })[]) {
  const had = new Set(host.activities.filter((a) => typeof a.sourceRecordId === "string").map(recordKey));
  const batch = new Set<string>();
  for (const a of added) {
    const id = a.sourceRecordId ?? "";
    if (!id.startsWith(RECORD_PREFIX) || id === RECORD_PREFIX) {
      broken("an imported row has the add-on's row ID", `${described(a)} has ${JSON.stringify(a.sourceRecordId)}`);
      continue;
    }
    const key = recordKey(a);
    if (batch.has(key)) broken("an import saves each row ID once per account", `${described(a)} repeats ${id}`);
    else if (had.has(key) && a.forceImport !== true) broken("only Import anyway repeats a row ID Wealthfolio has", `${described(a)} repeats ${id}`);
    batch.add(key);
  }
}

// Check keys among created legs still in activities, even when fixture edits reuse activity IDs.
const createdLegs = new WeakSet<HostActivity>();
function checkCreated(leg: HostActivity) {
  const key = leg.idempotencyKey;
  if (typeof key !== "string" || !key.startsWith(BANK_KEY_PREFIX) || key === BANK_KEY_PREFIX) {
    broken("a cash leg's key names a bank entry", `${described(leg)} has ${JSON.stringify(key)}`);
  } else if (host.activities.some((a) => createdLegs.has(a) && a.idempotencyKey === key)) {
    broken("each bank entry's key is on one cash leg", `${described(leg)} repeats ${key}`);
  }
}

// `linkBankRow` sends the bank entry first. The two legs can differ in date and amount.
function checkLink(bankId: string, fundId: string) {
  const pair = `${bankId} and ${fundId}`;
  const [bank, fund] = [bankId, fundId].map((id) => {
    const rows = host.activities.filter((a) => a.id === id);
    if (rows.length !== 1) broken("each linked ID is one activity", `${id} is ${rows.length} activities`);
    return rows.length === 1 ? rows[0] : undefined;
  });
  for (const id of [bankId, fundId]) {
    if (host.linked.includes(id) || host.links.some((pair) => pair.includes(id))) {
      broken("a linked activity had no link", `${id} is already linked`);
    }
  }
  if (!bank || !fund) return;
  for (const a of [bank, fund]) {
    if (!/^TRANSFER_(IN|OUT)$/.test(a.activityType) || a.assetId || a.assetSymbol?.trim()) {
      broken("linked activities are cash transfers", `${described(a)}, asset ID ${JSON.stringify(a.assetId)}, symbol ${JSON.stringify(a.assetSymbol)}`);
    }
  }
  if (bank.accountId === fund.accountId) broken("linked activities are in different accounts", `${pair} are both in ${bank.accountId}`);
  if (fund.idempotencyKey !== `${BANK_KEY_PREFIX}${bank.id}`) broken("the fund leg's key names the bank entry", `${described(fund)} has ${JSON.stringify(fund.idempotencyKey)}`);
  const record = fund.sourceRecordId;
  const tradeId = typeof record === "string" && record.endsWith(":cash") ? record.slice(0, -":cash".length) : "";
  const trades = tradeId
    ? host.activities.filter((a) => a.accountId === fund.accountId && a.sourceRecordId === tradeId && /^(BUY|SELL|DIVIDEND)$/.test(a.activityType))
    : [];
  if (!trades.length) {
    broken("the fund leg's record names a trade in its account", `${described(fund)} has ${JSON.stringify(record)}. Expected a trade's ID plus :cash.`);
    return;
  }
  const movesCash = trades.some((trade) => {
    const into = trade.activityType === "BUY";
    return fund.activityType === (into ? "TRANSFER_IN" : "TRANSFER_OUT") && bank.activityType === (into ? "TRANSFER_OUT" : "TRANSFER_IN");
  });
  if (!movesCash) broken("the legs move the trade's cash in the right direction", `${described(fund)} paired with ${described(bank)} for ${tradeId}`);
}

// Archived funds once a test archives it, when it tracks transactions: no holdings, and only its
// calculated snapshots count.
const archivedOther = (accountId: string) => accountId === "archived-1" && host.accounts.some((a) => a.id === accountId && a.isArchived);

// A saved snapshot the way `snapshots.getByDate` returns it.
const snapshotHoldings = (accountId: string, date: string) => {
  const { holdings, cash } = host.snapshots[accountId][date];
  return [
    ...holdings.map((h) => {
      const a = assetOf(assetId(h));
      const symbol = a.displayCode ?? h.symbol.toUpperCase();
      const quantity = Number(h.quantity);
      return {
        id: `${accountId}-${symbol}`,
        holdingType: "security",
        accountId,
        instrument: {
          id: assetId(h), symbol, name: a.name ?? h.name ?? `Fund ${symbol}`, currency: a.quoteCcy ?? "INR",
          exchangeMic: a.exchangeMic, pricingMode: host.pricingModes[a.symbol] ?? "MARKET",
        },
        quantity,
        localCurrency: h.currency,
        costBasis: { local: h.averageCost ? quantity * Number(h.averageCost) : 0, base: 0 },
      };
    }),
    ...Object.entries(cash).map(([currency, amount]) => ({ id: `CASH-${currency}`, holdingType: "cash", accountId, quantity: Number(amount), localCurrency: currency })),
  ];
};
const latest = (accountId: string) => Object.keys(host.snapshots[accountId] ?? {}).sort().pop();

// Wealthfolio stores provider equity labels, including MUTUALFUND and ETF, as EQUITY.
const instrumentType = (type: string | undefined) => /^(EQUITY|STOCK|ETF|MUTUALFUND|MUTUAL FUND|INDEX|ECNQUOTE)$/.test(type ?? "") ? "EQUITY" : type;
const assetId = (h: SnapshotHoldingInput) => h.assetId ?? Object.entries(host.assets).find(([, a]) =>
  a.symbol === h.symbol.toUpperCase() && a.exchangeMic === (h.exchangeMic ?? null) && (!h.instrumentType || instrumentType(a.instrumentType) === instrumentType(h.instrumentType)),
)?.[0] ?? host.assetIds[h.symbol.toUpperCase()] ?? `asset-${h.symbol.toUpperCase()}`;
// The provider an asset's market data settings prefer, as its profile and search result give it.
const providerConfigOf = (a: HostAsset) =>
  a.providerConfig !== undefined ? a.providerConfig : a.providerId ? { preferred_provider: a.providerId } : undefined;
const preferredOf = (a: HostAsset) => {
  const preferred = (providerConfigOf(a) as { preferred_provider?: unknown } | null | undefined)?.preferred_provider;
  return typeof preferred === "string" && preferred.trim() ? preferred.trim() : undefined;
};

const assetOf = (id: string): HostAsset => host.assets[id] ?? { symbol: id.replace(/^asset-/, "").toUpperCase(), exchangeMic: "XBOM", instrumentType: "EQUITY" };

// Wealthfolio keeps assets after their last holding is removed; materialize implicit fixture assets.
const knownAssets = () => {
  for (const symbol of Object.values(host.held).flat()) {
    const id = `asset-${symbol}`;
    host.assets[id] ??= { symbol, exchangeMic: "XBOM", instrumentType: "EQUITY", name: `Fund ${symbol}` };
  }
  for (const h of Object.values(host.snapshots).flatMap((dates) => Object.values(dates).flatMap((s) => s.holdings))) {
    const id = assetId(h);
    host.assets[id] ??= { symbol: h.symbol.toUpperCase(), exchangeMic: h.exchangeMic ?? "XBOM", instrumentType: instrumentType(h.instrumentType) ?? "EQUITY", name: h.name ?? `Fund ${h.symbol.toUpperCase()}`, quoteCcy: h.quoteCcy };
  }
  return new Map(Object.entries(host.assets));
};
// Wealthfolio's `quote_id`. The snapshot save's own ID goes through `update_quote`, which replaces it with this one.
const manualId = (id: string, day: string) => `${id}_${day}_MANUAL`;

// One quote per asset, day and source, as Wealthfolio's quote store keeps them.
function saveQuote(quote: Quote) {
  const day = quote.timestamp.slice(0, 10);
  const before = (host.quotes[quote.assetId] ?? []).find((q) => q.timestamp.slice(0, 10) === day && q.dataSource === quote.dataSource);
  const quotes = (host.quotes[quote.assetId] ??= []).filter((q) => q.timestamp.slice(0, 10) !== day || q.dataSource !== quote.dataSource);
  host.quotes[quote.assetId] = [...quotes, { ...quote, id: before?.id ?? quote.id }];
}

const api = {
  accounts: {
    // Copies, so a later change doesn't reach what the add-on read.
    getAll: async (includeArchived = false) => {
      if (host.failAccounts) throw new Error("Accounts unavailable");
      return host.accounts.filter((a) => includeArchived || !a.isArchived).map((a) => ({ ...a }));
    },
    // Like Wealthfolio 3.13.0: `isDefault` and `isActive` have no default, a name and a currency
    // can't be empty, and the tracking mode is Not set unless given. The new account is listed from then on.
    create: async (payload: Record<string, unknown>) => {
      await wait("create");
      host.creates.push(payload);
      for (const field of ["isDefault", "isActive"]) {
        if (typeof payload[field] !== "boolean") throw new Error(`missing field \`${field}\``);
      }
      if (!String(payload.name ?? "").trim()) throw new Error("Account name cannot be empty");
      if (!String(payload.currency ?? "").trim()) throw new Error("Currency cannot be empty");
      if (host.failCreate.includes(String(payload.name))) throw new Error("Accounts can't be created right now");
      const created = {
        ...account(`created-${host.creates.length}`, String(payload.name), String(payload.trackingMode ?? "NOT_SET")),
        ...payload, isArchived: false,
      } as (typeof host.accounts)[number];
      host.accounts.push(created);
      return { ...created };
    },
  },
  portfolio: {
    getHoldings: async (accountId: string) => {
      await wait("holdings");
      if (archivedOther(accountId)) return [];
      const date = latest(accountId);
      if (date) return snapshotHoldings(accountId, date);
      if (host.holdingsFromActivities) {
        const units = new Map<string, { symbol: string; quantity: number }>();
        for (const a of host.activities) {
          const sign = { BUY: 1, TRANSFER_IN: 1, SELL: -1, TRANSFER_OUT: -1 }[a.activityType as string];
          if (a.accountId !== accountId || !a.assetId || !sign) continue;
          const held = units.get(a.assetId) ?? { symbol: a.assetSymbol, quantity: 0 };
          units.set(a.assetId, { ...held, quantity: held.quantity + sign * Number(a.quantity) });
        }
        return [...units].filter(([, h]) => h.quantity !== 0).map(([id, { symbol, quantity }]) => ({
          holdingType: "security",
          instrument: { id, symbol, exchangeMic: assetOf(id).exchangeMic, quoteMode: host.pricingModes[symbol] ?? "MARKET" },
          quantity,
        }));
      }
      return (host.held[accountId] ?? []).map((symbol) => ({
        holdingType: "security",
        instrument: { id: `asset-${symbol}`, symbol: host.assets[`asset-${symbol}`]?.displayCode ?? symbol, exchangeMic: "XBOM", quoteMode: host.pricingModes[symbol] ?? "MARKET" },
        quantity: 10,
      }));
    },
  },
  snapshots: {
    getAll: async (accountId: string) =>
      [
        ...Object.entries(host.snapshots[accountId] ?? {}).map(([date, snapshot]) => ({ id: `${accountId}-${date}`, snapshotDate: date, source: snapshot.source ?? "MANUAL_ENTRY" })),
        ...["2025-03-15", "2099-12-31"].map((date) => ({
          id: `${accountId}-${date}`, snapshotDate: date,
          source: archivedOther(accountId) ? "MANUAL_ENTRY" : "CALCULATED",
        })),
      ],
    getByDate: async (accountId: string, date: string) => {
      const holdings = !archivedOther(accountId);
      const snapshot = host.snapshots[accountId]?.[date];
      const source = snapshot?.source ?? (snapshot || !holdings ? "MANUAL_ENTRY" : "CALCULATED");
      if (!snapshot || holdings === (source === "CALCULATED")) return [];
      return snapshotHoldings(accountId, date);
    },
    save: async (accountId: string, holdings: SnapshotHoldingInput[], cash: Record<string, string>, date: string) => {
      await wait("snapshot");
      host.saves.push({ accountId, date });
      for (const h of holdings) {
        const id = assetId(h);
        const symbol = h.symbol.toUpperCase();
        if (!h.assetId && !host.assets[id]) {
          host.assets[id] = { symbol, exchangeMic: h.exchangeMic ?? null, instrumentType: instrumentType(h.instrumentType), name: h.name, displayCode: symbol, kind: "INVESTMENT", quoteCcy: h.quoteCcy ?? "INR", providerId: h.providerId };
        }
        if (h.dataSource === "MANUAL") host.pricingModes[symbol] = "MANUAL";
        if (host.pricingModes[symbol] === "MANUAL" && h.averageCost && Number(h.averageCost) !== 0) {
          const price = Number(h.averageCost);
          saveQuote({
            id: manualId(id, date), assetId: id, timestamp: `${date}T12:00:00Z`, createdAt: "",
            open: price, high: price, low: price, close: price, adjclose: price, volume: 0, currency: h.currency, dataSource: "MANUAL",
          });
        }
      }
      if (host.failSnapshotAccounts.includes(accountId)) throw new Error("Snapshot storage unavailable after writing quotes");
      (host.snapshots[accountId] ??= {})[date] = { holdings, cash };
    },
  },
  quotes: {
    update: async (id: string, quote: Quote) => {
      if (host.failQuoteIds.includes(id)) throw new Error("Quotes unavailable");
      const canonicalId = quote.dataSource === "MANUAL" ? manualId(id, quote.timestamp.slice(0, 10)) : quote.id;
      // Wealthfolio deletes the supplied ID before changing it to the canonical MANUAL ID.
      if (quote.id !== canonicalId) {
        for (const assetId of Object.keys(host.quotes)) host.quotes[assetId] = host.quotes[assetId].filter((q) => q.id !== quote.id);
      }
      saveQuote({ ...quote, id: canonicalId, assetId: id });
    },
    getHistory: async (id: string) => {
      const priority = (q: Quote) => q.dataSource === "MANUAL" ? 1 : q.dataSource === "BROKER" ? 3 : 2;
      const best = new Map<string, Quote>();
      for (const q of host.quotes[id] ?? []) {
        const day = q.timestamp.slice(0, 10);
        const old = best.get(day);
        if (!old || priority(q) < priority(old) || (priority(q) === priority(old) && q.timestamp > old.timestamp)) best.set(day, q);
      }
      return [...best.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    },
  },
  assets: {
    getProfile: async (id: string) => {
      await wait("profile");
      if (host.failGetProfileIds.includes(id)) {
        host.getProfileFailures++;
        throw new Error("Profile unavailable");
      }
      // An activity's asset exists too, whether or not a holding lists it.
      const a = knownAssets().get(id) ?? (host.activities.some((x) => x.assetId === id) ? assetOf(id) : undefined);
      if (!a) throw new Error("Asset not found");
      return {
        id, ...a, instrumentSymbol: a.instrumentSymbol !== undefined ? a.instrumentSymbol : a.symbol, instrumentExchangeMic: a.exchangeMic,
        quoteMode: host.pricingModes[a.symbol] ?? "MARKET", kind: a.kind ?? "INVESTMENT", quoteCcy: a.quoteCcy ?? "INR", providerConfig: providerConfigOf(a),
      };
    },
    // Like Wealthfolio, fields left out are cleared and the pricing mode goes back to market.
    updateProfile: async (payload: { id: string; name?: string | null; displayCode?: string | null; notes: string; kind?: string; quoteMode?: string; quoteCcy?: string; instrumentExchangeMic?: string | null; providerConfig?: unknown; metadata?: HostAsset["metadata"] }) => {
      if (typeof payload.notes !== "string") throw new Error("missing field `notes`");
      if (host.failProfileIds.includes(payload.id)) throw new Error("Profile unavailable");
      const a = assetOf(payload.id);
      // The service refreshes a market equity's currency from its venue when the MIC is omitted.
      const refreshCcy = payload.quoteMode === "MARKET" && !payload.quoteCcy && !payload.instrumentExchangeMic && a.exchangeMic && a.instrumentType === "EQUITY";
      host.assets[payload.id] = {
        ...a, name: payload.name ?? null, displayCode: payload.displayCode ?? null, notes: payload.notes,
        kind: payload.kind ?? a.kind, providerConfig: payload.providerConfig ?? null, metadata: payload.metadata ?? a.metadata,
        quoteCcy: payload.quoteCcy ?? (refreshCcy ? (a.exchangeMic === "XLON" ? "GBP" : "INR") : a.quoteCcy),
      };
      host.pricingModes[a.symbol] = payload.quoteMode ?? "MARKET";
      return host.assets[payload.id];
    },
  },
  activities: {
    getAll: async (accountId?: string) => {
      await wait("history");
      if (host.failHistory) throw new Error("History unavailable");
      // Copies, as Wealthfolio's answers are: a test's later change to a row doesn't reach what the add-on read.
      return host.activities.filter((a) => accountId === undefined || a.accountId === accountId).map((a) => ({ ...a }));
    },
    checkImport: async (rows: ActivityImport[]) => {
      await wait("check");
      if (host.repeatLine && rows.every((row) => row.accountId === host.repeatLine)) {
        const outgoing = rows.filter((row) => row.activityType === "TRANSFER_OUT");
        if (outgoing.length > 1) {
          outgoing[1].lineNumber = outgoing[0].lineNumber;
          host.repeatLine = "";
        }
      }
      // Like Wealthfolio, a trade in a new fund with no exchange needs pricing by hand, unless it's
      // chosen from AMFI, which finds the fund by its scheme code (since Wealthfolio 3.13.0).
      const known = (symbol: string) => [...knownAssets().values()].some((a) => a.symbol === symbol.toUpperCase() && a.exchangeMic === null);
      return rows.map((row) => row.symbol && !row.exchangeMic && row.quoteMode !== "MANUAL" && row.providerId !== "AMFI" && !known(row.symbol)
        ? { ...row, isValid: false, errors: { symbol: [`Could not find '${row.symbol}' in market data. Please search for the correct ticker symbol.`] } }
        : { ...row, isValid: true });
    },
    import: async (rows: ActivityImport[]) => {
      await wait("import");
      if (host.failImport) throw new Error("Import unavailable");
      // Wealthfolio validates the whole batch before saving any row or creating any asset.
      if (rows.some((r) => r.lineNumber === host.rejectLine)) {
        return {
          activities: rows.map((r) => r.lineNumber === host.rejectLine
            ? { ...r, isValid: false, errors: { symbol: ["The fund could not be created."] } }
            : r),
          importRunId: "run",
          summary: { total: rows.length, imported: 0, skipped: 1, duplicates: 0, assetsCreated: 0, success: false },
        };
      }
      const skipped = (r: ActivityImport) => r.lineNumber === host.skipLine && !r.forceImport;
      const accepted = rows.filter((r) => !skipped(r));
      // The import creates a new fund with no exchange as it is.
      for (const r of accepted) {
        if (r.symbol && !r.exchangeMic) {
          host.assets[`asset-${r.symbol.toUpperCase()}`] ??= { symbol: r.symbol.toUpperCase(), exchangeMic: null, instrumentType: instrumentType(r.instrumentType), name: r.symbolName, quoteCcy: r.quoteCcy, providerId: r.providerId };
        }
      }
      const added = accepted.map(stored);
      checkImported(added);
      // Like Wealthfolio's import, link a fund's transfer in with the first unused transfer out of the
      // same day, symbol and value in another account, and group them. Cash transfers' links are `linked`.
      const value = (a: HostActivity) => `${a.date}|${a.currency}|${a.assetSymbol}|${Number(a.quantity) * Number(a.unitPrice)}`;
      const outs = added.filter((a) => a.activityType === "TRANSFER_OUT" && a.assetSymbol);
      for (const into of added.filter((a) => a.activityType === "TRANSFER_IN" && a.assetSymbol)) {
        const out = outs.find((o) => !(o as { sourceGroupId?: string }).sourceGroupId && o.accountId !== into.accountId && value(o) === value(into));
        if (out) for (const leg of [into, out]) Object.assign(leg, { sourceGroupId: `link-${into.id}` });
      }
      host.activities.push(...added);
      const total = rows.length;
      const summary = { total, imported: accepted.length, skipped: total - accepted.length, duplicates: rows.filter(skipped).length, assetsCreated: 0, success: true };
      return {
        activities: rows.map((r) => skipped(r) ? { ...r, duplicateOfId: "earlier-trade" } : r),
        importRunId: "run", summary,
      };
    },
    create: async (activity: ActivityCreate) => {
      if (host.failLinkStep === "create") throw new Error("Transfers can't be added right now");
      const row = {
        ...stored({ ...activity, date: String(activity.activityDate), symbol: "" } as unknown as ActivityImport, 0),
        // create receives stored fields directly, without the import bridge's namespace changes.
        sourceRecordId: (activity as ActivityCreate & { sourceRecordId?: string }).sourceRecordId,
        metadata: activity.metadata,
      } as HostActivity;
      checkCreated(row);
      host.activities.push(row);
      createdLegs.add(row);
      return row;
    },
    // Only what the add-on changes. Like Wealthfolio 3.13.0, a change of type, account or amount
    // deletes the activity's spending splits, and any update marks it as edited by the user.
    update: async (activity: ActivityUpdate) => {
      if (host.failLinkStep === "update") throw new Error("Activities can't be changed right now");
      host.updates.push(activity);
      const row = host.activities.find((a) => a.id === activity.id)!;
      const amount = activity.amount === undefined ? row.amount : String(activity.amount);
      if (row.activityType !== activity.activityType || row.accountId !== activity.accountId || row.amount !== amount) {
        delete host.spending.splits[row.id];
      }
      Object.assign(row, { activityType: activity.activityType, comment: activity.comment ?? undefined, isUserModified: true });
      return row;
    },
    getTransferPair: async (id: string) => {
      const pair = host.links.find((ids) => ids.includes(id));
      if (!pair) return host.linked.includes(id) ? {} : null;
      const rows = pair.map((key) => host.activities.find((a) => a.id === key)!);
      return {
        transferOut: { ...rows.find((a) => a.activityType === "TRANSFER_OUT")! },
        transferIn: { ...rows.find((a) => a.activityType === "TRANSFER_IN")! },
      };
    },
    // Linking marks both legs as edited by the user.
    linkTransfer: async (a: string, b: string) => {
      if (host.failLinkStep === "link") throw new Error("Transfers can't be linked right now");
      // Checked before it's stored, and so before an `answer` failure.
      checkLink(a, b);
      host.links.push([a, b]);
      host.linked.push(a, b);
      for (const row of host.activities) if (row.id === a || row.id === b) row.isUserModified = true;
      if (host.failLinkStep === "answer") throw new Error("The link's answer failed");
      return [];
    },
  },
  spending: {
    getContext: async () => {
      if (host.spending.failContext) throw new Error("Spending unavailable");
      return { enabled: host.spending.enabled, accountIds: [...host.spending.accountIds], excludedCategoryIds: [] };
    },
    // Like Wealthfolio 3.13.0: nothing outside Spending; types, inclusive dates and absolute amounts
    // as asked; newest first; a page at the offset.
    searchCashActivities: async (request: CashActivitySearchRequest) => {
      host.spending.searches.push(request);
      if (host.spending.failSearch) throw new Error("Search unavailable");
      const scope = host.spending.enabled ? host.spending.accountIds : [];
      const time = (date: Date | string) => new Date(date).getTime();
      const types: string[] = request.activityTypes ?? ["DEPOSIT", "WITHDRAWAL", "TRANSFER_IN", "TRANSFER_OUT", "FEE", "TAX", "INTEREST", "CREDIT"];
      const found = host.activities
        .filter((a) => scope.includes(a.accountId) && (request.accountIds ?? scope).includes(a.accountId) && types.includes(a.activityType) &&
          (!request.startDate || time(a.date) >= time(request.startDate)) && (!request.endDate || time(a.date) <= time(request.endDate)) &&
          (request.minAmount === undefined || Math.abs(Number(a.amount)) >= request.minAmount) &&
          (request.maxAmount === undefined || Math.abs(Number(a.amount)) <= request.maxAmount))
        .sort((a, b) => time(b.date) - time(a.date));
      const offset = request.offset ?? 0;
      return {
        items: found.slice(offset, offset + (request.limit ?? host.spending.pageSize)).map((a) => ({
          ...a,
          splits: (host.spending.splits[a.id] ?? []).map((split, i) => ({ id: `${a.id}-split-${i}`, activityId: a.id, amount: "1", sortOrder: i, ...split })),
          assignments: (host.spending.assignments[a.id] ?? []).map((assignment, i) => ({ id: `${a.id}-category-${i}`, activityId: a.id, weight: 1, source: "manual", ...assignment })),
        })),
        totalCount: found.length,
      };
    },
    unassignCategory: async (activityId: string, kind: SpendCategoryKind) => {
      const row = host.activities.find((a) => a.id === activityId);
      if (!host.spending.enabled || !row || !host.spending.accountIds.includes(row.accountId)) {
        throw new Error("Activity account is not opted into spending tracking");
      }
      if (host.spending.failUnassign.includes(activityId)) throw new Error("Category unavailable");
      const taxonomy = { expense: "spending_categories", income: "income_sources", saving: "savings_categories" }[kind];
      host.spending.assignments[activityId] = (host.spending.assignments[activityId] ?? []).filter((a) => a.taxonomyId !== taxonomy);
      host.spending.unassigned.push([activityId, kind]);
    },
  },
  market: { getProviders: async () => {
    host.providerChecks++;
    await wait("providers");
    if (host.providers === "fail") throw new Error("Providers unavailable");
    const amfi = { id: "AMFI", name: "AMFI", logoFilename: "amfi.svg", lastSyncedDate: null, enabled: host.amfi };
    if (host.providers === "no-flag") delete (amfi as Partial<typeof amfi>).enabled;
    return [
      { id: "YAHOO", name: "Yahoo Finance", logoFilename: "yahoo-finance.png", lastSyncedDate: null, enabled: true },
      ...(host.providers === "no-amfi" ? [] : [amfi]),
    ];
  }, searchTicker: (query: string) => unanswered(query, async () => {
    host.searches.push(query);
    await wait("market");
    await wait(query);
    if (query === "FAIL" || host.failSearchQueries.includes(query)) throw new Error("Search unavailable");
    if (host.answers[query]) return host.answers[query];
    const named = planResults.get(query);
    if (named) {
      return named.map((longName, i) => ({ ...fund(`${query.replace(/\W/g, "").toUpperCase()}${i + 1}`), longName }));
    }
    // A made-up bank's ADR in New York, quoted in dollars, then its share in Mumbai, in rupees.
    if (query === "Democorp Bank") {
      return [
        { ...fund("DMCB"), symbol: "DMCB", canonicalExchangeMic: "XNYS", exchangeMic: "XNYS", exchange: "NYSE", currency: "USD", quoteType: "EQUITY", longName: "Democorp Bank ADR", providerSymbol: "DMCB" },
        { ...fund("DEMOCORPBK"), symbol: "DEMOCORPBK.NS", canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", exchange: "NSE", quoteType: "EQUITY", longName: "Democorp Bank Ltd", providerSymbol: "DEMOCORPBK.NS" },
      ];
    }
    // Like Yahoo with some Indian funds: a listing named in Yahoo's short form, and one named only by its ticker.
    if (query === "Fictiva Flexi Cap Yahoo") {
      return [
        { ...fund("0P0000FFC1"), providerId: "YAHOO", longName: "Fictiva Flexi Cap Dir Gr", shortName: "Fictiva Flexi Cap Dir Gr" },
        { ...fund("0P0000FFC2"), providerId: "YAHOO", longName: "", shortName: "0P0000FFC2.BO" },
      ];
    }
    if (query === "Fictiva Flexi Cap exchanges") {
      return [
        { ...fund("FICTIVA"), providerId: "YAHOO", longName: "Fictiva Flexi Cap Dir Gr" },
        { ...fund("FICTIVA"), providerId: "YAHOO", longName: "Fictiva Flexi Cap Dir Gr", canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", providerSymbol: "FICTIVA.NS" },
      ];
    }
    if (query === "Fictiva Flexi Cap unnamed") {
      return [
        { ...fund("FICTIVA"), providerId: "YAHOO", longName: "FICTIVA.BO", providerSymbol: undefined },
        { ...fund("FICTIVA"), providerId: "YAHOO", longName: "FICTIVA.NS", canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", providerSymbol: undefined },
      ];
    }
    if (host.emptySearchQueries.includes(query)) return [];
    // AMFI finds a fund's exact ISIN or scheme code, listed after Yahoo's results.
    const amfi = host.amfi && /^(INF\w{9}|\d{6})$/.test(query) ? [amfiScheme(/^\d/.test(query) ? query : amfiCode(query))] : [];
    // Existing assets are returned even when no account currently holds them. Like Wealthfolio 3.13.0,
    // the search marks `exactMatch` an asset that a provider's result for the query is, or that a
    // provider is mapped to the query for, but not one whose symbol or name merely contains it.
    const exact = (a: HostAsset) =>
      amfi.some((r) => a.symbol === r.symbol && a.exchangeMic === null && instrumentType(a.instrumentType) === "EQUITY") ||
      !!a.aliases?.some((alias) => alias.toUpperCase() === query.toUpperCase());
    const existing = [...knownAssets()].filter(([, a]) =>
      [a.symbol, a.displayCode, a.name].some((s) => s?.toUpperCase().includes(query.toUpperCase())) || exact(a),
    ).map(([id, a]) => ({
      ...fund(a.symbol), symbol: a.displayCode ?? a.symbol, canonicalSymbol: a.symbol,
      canonicalExchangeMic: a.exchangeMic ?? undefined, exchangeMic: a.exchangeMic ?? undefined,
      quoteType: instrumentType(a.instrumentType) ?? "OTHER", currency: a.quoteCcy ?? "INR", longName: a.name ?? a.symbol,
      quoteMode: host.pricingModes[a.symbol] ?? "MARKET", isExisting: true, existingAssetId: id, providerId: preferredOf(a), providerSymbol: undefined,
      ...(exact(a) && { exactMatch: true }),
    }));
    // Replace a provider result with its existing asset, keeping Yahoo's other listing for an ISIN.
    if (existing.length) {
      const schemes = amfi.filter((r) => !existing.some((e) => e.canonicalSymbol === r.symbol && !e.exchangeMic));
      return [...existing, ...(amfi.length && /^INF/.test(query) && existing.some((e) => !e.exchangeMic) ? [fund(query)] : []), ...schemes];
    }
    if (host.noDefaultSearchResults) return [];
    // Like Yahoo, no NPS schemes and few Indian bonds. One bond is listed under its ISIN.
    if (query === "INEZ93A08016") return [{ ...fund(query), canonicalExchangeMic: undefined, exchangeMic: undefined, quoteType: "BOND", longName: "Democorp Infra 7.60% 2033" }];
    if (/^INE\w{4}0[78]\d{3}$/.test(query) || /\b(NCD|BD)\b/.test(query) || query.startsWith("NPS TRUST")) return [];
    // Like Yahoo with some funds, the Corporate Bond fund is listed under neither its ISIN nor its
    // full scheme name.
    if (query === "INFZ91T01CB6" || query.includes(" - ")) return amfi;
    if (query === "Testbridge Corporate Bond") return [fund("0P0000TBCB")];
    // The Overnight fund has no ISIN on the statement.
    if (query === "Testbridge Overnight") return [fund("0P0000TONF")];
    return query === "MULTI" ? [fund("A"), fund("B")] : [fund(query), ...amfi];
  }) },
  storage: {
    get: async (key: string) => {
      await wait("storage");
      return host.storage.get(key) ?? null;
    },
    set: async (key: string, value: string) => {
      await wait("set");
      await wait(`set:${value}`);
      if (host.failSetPrefix && key.startsWith(host.failSetPrefix)) {
        host.failedSets.push({ key, saves: host.saves.length });
        throw new Error("Storage unavailable");
      }
      host.storage.set(key, value);
    },
    delete: async (key: string) => {
      await wait("delete");
      if (host.failDelete) throw new Error("Storage unavailable");
      host.storage.delete(key);
    },
  },
  secrets: {
    get: async (key: string) => {
      await wait("password");
      return host.secrets.get(key) ?? null;
    },
    set: async (key: string, value: string) => void host.secrets.set(key, value),
    delete: async (key: string) => {
      await wait("forget");
      if (host.failForget) throw new Error("Secrets unavailable");
      host.secrets.delete(key);
    },
  },
  toast: { success() {}, error: (message: string) => void host.toasts.push(message), warning() {}, info() {} },
  navigation: { navigate: async (route: string) => void host.navigations.push(route) },
  logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} },
  query: { invalidateQueries() {}, refetchQueries() {} },
  settings: {
    get: async () => {
      if (host.failSettings) throw new Error("Settings unavailable");
      return { timezone: host.timezone };
    },
  },
};

// Logs the add-on's calls to the host in `host.diagnostics`, and its writes to the portfolio in
// `host.writes`. A call that neither returns a promise nor throws, such as one to the logger, isn't
// logged in `host.diagnostics`.
{
  const { calls, inflight, saves } = host.diagnostics;
  const now = () => performance.now().toFixed(0);
  const note = (line: string) => {
    calls.push(`${now()} ${line}`);
    if (calls.length > 80) calls.shift();
  };
  let count = 0;
  const writes = new Set([
    "accounts.create", "snapshots.save", "quotes.update", "assets.updateProfile", "activities.import", "activities.create",
    "activities.update", "activities.linkTransfer", "spending.unassignCategory",
  ]);
  for (const [area, methods] of Object.entries(api as Record<string, Record<string, unknown>>)) {
    for (const [name, method] of Object.entries(methods)) {
      if (typeof method !== "function") continue;
      const label = `${area}.${name}`;
      methods[name] = function (this: unknown, ...args: unknown[]) {
        if (writes.has(label)) host.writes.push(label);
        const call = `${label}#${++count}`;
        const save: (typeof saves)[number] | undefined =
          label === "snapshots.save" ? { account: String(args[0]), date: String(args[3]), sentAt: now() } : undefined;
        if (save) saves.push(save);
        let result: unknown;
        try {
          result = method.apply(this, args);
        } catch (error) {
          note(`${call} threw ${String(error).slice(0, 80)}`);
          if (save) save.error = String(error);
          throw error;
        }
        if (!(result instanceof Promise)) return result;
        inflight.add(call);
        note(`${call} sent`);
        // Keep the promise the add-on awaits, as with unanswered() above.
        void result.then(
          () => {
            inflight.delete(call);
            note(`${call} returned`);
            if (save) save.doneAt = now();
          },
          (error) => {
            inflight.delete(call);
            note(`${call} rejected ${String(error).slice(0, 80)}`);
            if (save) Object.assign(save, { doneAt: now(), error: String(error) });
          },
        );
        return result;
      };
    }
  }
}

// Shows the import page on the fake host, with `assets` as its packaged files.
const mount = (assets: AddonAssets) => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const ctx = { assets, api } as unknown as AddonContext;
  let opens = 0;
  const location = () => ({ pathname: "/addons/cas-importer", search: "", hash: "", params: {} });
  host.reopen = () => flushSync(() => root.render(createElement(ImportPage, { ctx, location: location(), key: ++opens })));
  host.revisit = () => flushSync(() => root.render(createElement(ImportPage, { ctx, location: location(), key: opens })));
  host.reopen();
};

// The parser's Worker on the stubbed page. It starts without Python's files, and answers each PDF,
// whose text names a statement in `host.stubbed`, with that statement as casparser parsed it.
class StubWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  postMessage(message: { type: string; id?: number; pdf?: ArrayBuffer }) {
    const statement = message.pdf && host.stubbed[new TextDecoder().decode(message.pdf)];
    const reply = message.type === "boot"
      ? { type: "ready" }
      : statement ? { id: message.id, json: JSON.stringify(statement) } : { id: message.id, errorType: "CASParseError" };
    setTimeout(() => this.onmessage?.({ data: reply }));
  }

  terminate() {}
}

/** How the parser fuzz's page read one PDF (#402). */
type FuzzOutcome =
  | { outcome: "statement"; data: Statement; kind?: never }
  | { outcome: "read error"; kind: CasErrorKind; data?: never }
  | { outcome: "runtime"; message: string }
  | { outcome: "unchecked statement" }
  | { outcome: "thrown"; detail: string };
const readErrors: CasErrorKind[] = ["parse", "unsupported", "password"];

// The parser fuzz's page (#402): one parser with the real Worker and Pyodide, read through the
// unwrapped `CasParser.parse`. `window.fuzz` reads a base64 PDF after Python starts.
const startFuzz = async (assets: AddonAssets) => {
  let result: HarnessResult;
  try {
    const parser = new CasParser(assets);
    // Private, but this check times Python's start apart from the reads.
    await parser["ready"];
    window.fuzz = async (pdf, password) => {
      // A new buffer each time, as `parse` transfers it to the Worker.
      const buffer = Uint8Array.from(atob(pdf), (char) => char.charCodeAt(0)).buffer;
      try {
        const data: unknown = await parse.call(parser, buffer, password);
        return isStatement(data) && readablePeriod(data) ? { outcome: "statement", data } : { outcome: "unchecked statement" };
      } catch (error) {
        if (error instanceof CasError && readErrors.includes(error.kind)) return { outcome: "read error", kind: error.kind };
        if (error instanceof CasError && error.kind === "runtime") return { outcome: "runtime", message: error.message };
        const detail = error instanceof CasError ? `CasError (${error.kind}): ${error.message}`
          : error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        return { outcome: "thrown", detail };
      }
    };
    result = { fuzz: "ready" };
  } catch (error) {
    result = { fuzz: "failed", error: String(error) };
  }
  parent.postMessage({ result }, "http://sandbox.test");
};

async function onMessage({ data }: MessageEvent) {
  // The stubbed page, for checks that read many statements: no parser checks first, no startup
  // pause before the saved password is read, and StubWorker in place of Pyodide.
  if (data.stubbed) {
    host.stubbed = data.stubbed;
    host.pause = "";
    window.Worker = StubWorker as unknown as typeof Worker;
    const runtime = new Blob([JSON.stringify({ files: [], wasmParts: [], wheels: [] })]);
    mount({ getBlob: async (path: string) => {
      if (path === "assets/runtime/files.json") return runtime;
      throw new Error(`Not packaged: ${path}`);
    } } as unknown as AddonAssets);
    parent.postMessage({ result: { stubbed: true } }, "http://sandbox.test");
    return;
  }
  const assets = {
    getBlob: async (path: string) => data.files[path] ?? Promise.reject(new Error(`Not packaged: ${path}`)),
  } as unknown as AddonAssets;
  if (data.fuzz) {
    await startFuzz(assets);
    return;
  }
  const result: HarnessResult = {};
  let maxGap = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    maxGap = Math.max(maxGap, performance.now() - last);
    last = performance.now();
  }, 20);
  const start = performance.now();
  const parser = new CasParser(assets);
  try {
    try {
      await parser.parse(await data.pdf.arrayBuffer(), "WRONGPASS1");
      result.wrongPassword = "parsed";
    } catch (error) {
      result.wrongPassword = error instanceof CasError ? error.kind : String(error);
    }
    result.startMs = Math.round(performance.now() - start);
    const parseStart = performance.now();
    result.data = await parser.parse(await data.pdf.arrayBuffer(), data.password);
    result.parseMs = Math.round(performance.now() - parseStart);
  } catch (error) {
    result.error = String(error);
  }
  clearInterval(timer);
  result.maxFrameGapMs = Math.round(maxGap);
  parser.dispose();
  mount(assets);
  // Only to the test's own pages, all at sandbox.test in sandbox.ts.
  parent.postMessage({ result }, "http://sandbox.test");
}
window.addEventListener("message", (event) => {
  onMessage(event).catch((error) => { window.reportError(error); });
});
parent.postMessage({ ready: true }, "*");
