import type { ActivityDetails, MonetaryValue, SnapshotHoldingInput, SymbolSearchResult } from "@wealthfolio/addon-sdk";
import { Explained } from "../lib/explained.ts";
import { mayBeCut, readableName } from "../lib/fund-name.ts";
import { FIELD_WORDS, type ParseWarning, readWarning, type WarningLine } from "../lib/parse-warnings.ts";
import { type Counted, counts, exchangeOf, figure, grouped, longDate, quantity, rupees } from "../lib/review-format.ts";
import { abs, add, boundedDecimal, cmp, dec, type Dec, div, format, isZero, mul, step, sub } from "./decimal.ts";
import type { FundAsset } from "./mapping.ts";
import { countUnits, fundRef, localDay, sameUnits, statementDay } from "./plan.ts";
import { type CasData, type CasScheme, type DematAccount, type DepositoryData, isDepository, type Statement } from "./types.ts";

// A summary or NSDL/CDSL statement's holdings → the snapshots saved to Wealthfolio accounts that
// track holdings. Wealthfolio's snapshot is the account's whole state on its date, so each one
// starts from the account's latest snapshot: the statement's holdings replace their own, and
// the account's other holdings and cash carry over unless an earlier import of the same folio,
// demat account or PRAN put them there. Pure: the user's choices come in, snapshots come out.

const CURRENCY = "INR";
/** Decimals of the average cost sent to Wealthfolio, which multiplies it back by the units. */
const COST_PLACES = 20;

export type HoldingKind = "fund" | "share" | "bond" | "nps";

/** A fund in a folio, a fund, share or bond in a demat account, or an NPS scheme under a PRAN. */
export interface StatementHolding {
  kind: HoldingKind;
  isin: string | null;
  /** The registrar and its scheme code, for a summary statement's fund without an ISIN. */
  rta: string | null;
  rtaCode: string | null;
  /** An NPS scheme's symbol (`npsSymbol`), its identity without an ISIN. */
  code?: string;
  name: string;
  /**
   * A CDSL statement's fund in its CDSL demat account, printed about as long as a long name that CDSL
   * cuts short (`mayBeCut`), so its name can end partway through a word.
   */
  cut?: boolean;
  units: string;
  /** The price of one unit, share or bond. */
  price: string;
  value: string;
  /** Printed total cost. A printed zero is taken as unknown. */
  cost: string | null;
  /**
   * What the statement prints about the holding, as printed, to keep on its asset: a bond's or NPS
   * scheme's details, and a fund's or share's name and identifiers.
   */
  details?: Record<string, string>;
}

/** A folio, a demat account or a PRAN. The statement lists every holding in it, so each goes to one account. */
export interface Source {
  /** Stable across statements; hashed before it's stored. */
  id: string;
  /** Issuer-scoped folio links; [] severs old links, undefined retains learned ones. */
  aliases?: string[];
  kind: "folio" | "demat" | "nps";
  label: string;
  /**
   * What the Review screen calls it, in words for people who don't know the terms: "Fictiva Mutual
   * Fund account (folio 7712045)", "Fictiva Securities demat account". The label where there's none.
   */
  title?: string;
  holdings: StatementHolding[];
  /** Holdings printed with zero units: checked against transactions, never put in a snapshot. */
  zero?: StatementHolding[];
  /**
   * Summary statement lines that may have been misread: kept to reconcile their identifiers, never
   * put in a snapshot. Their asset's holding stays as it is.
   */
  misread?: StatementHolding[];
}

export interface LeftOutLine {
  source: string;
  name: string;
  reason: string;
}

/**
 * An NSDL or CDSL statement's account whose holdings, as read, don't add up to the value its summary
 * prints for it: a holding may be missing or misread, or be of a kind casparser doesn't read.
 */
export interface AccountGap {
  /** The account as the Review screen names it: "FICTIVA SECURITIES LIMITED demat account", "Mutual fund folios". */
  account: string;
  /** The account's value on the statement's summary. */
  printed: string;
  /** What the holdings read from it add up to, before any is left out. */
  read: string;
  /** No holding was read from it. */
  empty: boolean;
}

export interface Holdings {
  /** The statement's date, `2025-03-31`. */
  date: string;
  /** Whose statement it is: the first holder's PAN, or the summary statement's email or name. */
  investor: string;
  sources: Source[];
  leftOut: LeftOutLine[];
  /** A depository statement's accounts whose holdings don't add up to their printed values. */
  gaps?: AccountGap[];
}

const positive = (value: string | null | undefined) => value != null && value !== "" && dec(value).n > 0n;
const nonzero = (value: string | null | undefined) => value != null && value !== "" && !isZero(dec(value));
const zero = (value: string | null | undefined) => value != null && value !== "" && isZero(dec(value));
const printedCost = (value: string | null | undefined) => (positive(value) ? format(dec(value!)) : null);

/** Whether the holding has units. One without is left out; a printed zero still gets checked. */
function withUnits(leftOut: LeftOutLine[], label: string, source: Source, h: StatementHolding) {
  if (positive(h.units)) return true;
  leftOut.push({ source: label, name: h.name, reason: "No units on the statement." });
  if (zero(h.units)) (source.zero ??= []).push(h);
  return false;
}

const PAISA = dec("0.01");
const HALF = dec("0.5");

/**
 * Why a summary statement's line may have been misread, or undefined when its units × NAV give its
 * value to the paisa plus the units' and NAV's rounding, or it has neither units nor value. casparser
 * can read an unreadable units, NAV or value cell as 0 without a warning.
 */
function misread(h: StatementHolding) {
  if (!positive(h.units)) return positive(h.value) ? `It has no units but a value of ${rupees(h.value)}` : undefined;
  if (!positive(h.price)) return `It has ${quantity("unit", h.units)} but no NAV`;
  const units = dec(h.units);
  const nav = dec(h.price);
  const halfUnit = mul(HALF, step(units.scale));
  const halfNav = mul(HALF, step(nav.scale));
  const tolerance = add(add(mul(nav, halfUnit), mul(add(units, halfUnit), halfNav)), PAISA);
  if (cmp(abs(sub(mul(units, nav), dec(h.value || "0"))), tolerance) <= 0) return undefined;
  return `Its value of ${rupees(h.value || "0")} differs from ${quantity("unit", h.units)} × NAV ${h.price} by more than the units' and NAV's rounding`;
}

type Joined = Extract<ParseWarning, { kind: "joined" }>;

/** Why a summary figure that cas_parse.py warned about may have been misread. */
function joinedFigure(h: StatementHolding, rawCost: string | null, folio: string, joined: readonly Joined[]) {
  for (const warning of joined) {
    if (warning.folio !== folio || (warning.isin && warning.isin !== h.isin) || (warning.code && warning.code !== h.rtaCode)) continue;
    const amount = warning.amount.replace(/,/g, "").replace(/^\./, "0.").replace(/\.$/, "");
    const comparable = boundedDecimal(amount) ? dec(amount) : null;
    const matches = (value: string | null) => comparable && boundedDecimal(value) && cmp(dec(value), comparable) === 0;
    if (warning.prefix) {
      const figure = { Cost: rawCost, MarketValue: h.value, NAV: h.price, Balance: h.units }[warning.field];
      if (!comparable || matches(figure)) return `Its ${FIELD_WORDS[warning.field]}, ${warning.amount}, may be missing leading digits`;
      continue;
    }
    if (!warning.parts.length) {
      // Use the parsed cost before the holding turns a printed zero into unknown cost.
      if (rawCost !== null && /^[0-9]+$/.test(rawCost) && (!comparable || matches(rawCost))) {
        return `Its cost, ${warning.amount}, was drawn in the same text as the fund's name and may be the end of the name`;
      }
      continue;
    }
    // Any matching figure still holds the line. The warning names the column the digits came from.
    if (!comparable || [h.cost, h.value, h.price, h.units].some(matches)) {
      return `Its ${FIELD_WORDS[warning.field]}, ${warning.amount}, was read from numbers printed separately, ${warning.parts.join(" and ")}, which may be two numbers`;
    }
  }
  return undefined;
}

function accountAmount(value: string): Dec {
  if (!boundedDecimal(value)) throw new Error("Invalid account amount");
  return dec(value);
}

/**
 * How the holdings read from a depository statement's account compare with the value its summary
 * prints for it. The summary may add up values from before the rows were rounded, so allow half
 * the last place of each amount, with a minimum of half a paisa. Bare zero gets half a paisa
 * because casparser uses it for missing or unreadable values. Allow the sum of those rounding
 * errors. Skip the check if any parsed amount is invalid or out of range.
 */
function accountGap(account: DematAccount, name: string): AccountGap | undefined {
  try {
    const printed = accountAmount(account.balance);
    const amounts = [...account.equities, ...account.mutual_funds, ...account.bonds].map((h) => accountAmount(h.value));
    const read = amounts.reduce(add, dec("0"));
    const tolerance = [printed, ...amounts].reduce((sum, a) => {
      const places = isZero(a) && a.scale === 0 ? 2 : Math.min(a.scale, 2);
      return add(sum, mul(HALF, step(places)));
    }, dec("0"));
    if (cmp(abs(sub(printed, read)), tolerance) <= 0) return undefined;
    return { account: name, printed: format(printed), read: format(read), empty: !amounts.length };
  } catch {
    return undefined;
  }
}

/** An account's gap in the Review screen's words, with what to do. */
export function gapLine(gap: AccountGap): WarningLine {
  const short = sub(dec(gap.printed), dec(gap.read));
  const amount = (value: string) => /\.\d{3}/.test(value) ? `₹${grouped(value)}` : rupees(value);
  const difference = `${amount(format(abs(short)))} ${short.n > 0n ? "less" : "more"}`;
  const found = gap.empty
    ? `no holdings were found (${amount(gap.read)}, ${difference})`
    : `the holdings found add up to ${amount(gap.read)}, ${difference}`;
  return {
    text: `${gap.account}: the statement's summary value was read as ${amount(gap.printed)}, but ${found}. Check the PDF for missing or misread holdings, including types this add-on can't read.`,
  };
}

/** Keep both identities: a later summary can omit an ISIN that was printed before. */
export const security = (h: StatementHolding) => [
  ...(h.isin ? [h.isin] : []),
  ...(h.rta && h.rtaCode ? [`${h.rta}|${h.rtaCode}`] : []),
  ...(h.code ? [`nps|${h.code}`] : []),
];

// Words that every pension fund manager's or scheme's name repeats. "NPS TRUST" and "A/C" go
// as phrases, since A and C on their own are asset classes.
const NPS_FILLER = new Set(["PENSION", "FUND", "FUNDS", "MANAGEMENT", "PRIVATE", "PVT", "LIMITED", "LTD", "COMPANY", "SCHEME"]);
const TIERS: Record<string, string> = { "1": "I", "2": "II" };

/**
 * An NPS scheme's symbol in Wealthfolio, from its printed name: the statement prints no scheme
 * code. "NPS TRUST- A/C SBI PENSION FUNDS PRIVATE LIMITED SCHEME E - TIER I" → "NPS-SBI-E-TIER-I".
 */
export function npsSymbol(scheme: string) {
  const words = scheme.toUpperCase().replace(/\bNPS\s+TRUST\b/g, " ").replace(/\bA\s*\/\s*C\b/g, " ").split(/[^A-Z0-9]+/).filter(Boolean);
  const kept = words.map((w, i) => (words[i - 1] === "TIER" && TIERS[w]) || w).filter((w) => !NPS_FILLER.has(w));
  return ["NPS", ...kept].join("-");
}

/**
 * The symbol of a summary statement's fund without an ISIN, priced from statements: its registrar
 * and scheme code, "KFINTECH" and "TONDG" → "MF-KFINTECH-TONDG". Undefined without both.
 */
export function registrarSymbol(rta: string | null, code: string | null) {
  const parts = [rta, code].map((part) => (part ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, ""));
  return parts.every(Boolean) ? ["MF", ...parts].join("-") : undefined;
}

// Wealthfolio stores funds as EQUITY too; MUTUALFUND is what its search calls them.
const TYPES: Record<HoldingKind, string> = { fund: "MUTUALFUND", share: "EQUITY", bond: "BOND", nps: "EQUITY" };

/**
 * The INR asset priced by hand from statements, offered when no search result fits: a fund, share
 * or bond by its ISIN, a summary statement's fund without one by its registrar and scheme code,
 * and an NPS scheme by its symbol.
 */
export function statementAsset(h: StatementHolding): ChosenAsset | undefined {
  const symbol = h.kind === "nps" ? h.code : (h.isin ?? (h.kind === "fund" ? registrarSymbol(h.rta, h.rtaCode) : undefined));
  if (!symbol) return undefined;
  return { symbol, quoteCcy: CURRENCY, instrumentType: TYPES[h.kind], name: h.name, manual: true, statementPrices: true };
}

/** The symbol `statementAsset` gives a holding of a detailed statement's fund. */
export const statementSymbol = (scheme: Pick<CasScheme, "isin" | "rta" | "rta_code">) =>
  scheme.isin ?? registrarSymbol(scheme.rta, scheme.rta_code);

/**
 * Whether a search result is the asset priced by hand under `symbol` that `statementAsset` creates
 * and holdings imports find again: one Wealthfolio has, priced by hand, with no exchange.
 */
export function isStatementAsset(result: SymbolSearchResult, symbol: string) {
  const mode = result as SymbolSearchResult & { pricingMode?: string | null; quoteMode?: string | null };
  return !!result.existingAssetId && (mode.pricingMode ?? mode.quoteMode) === "MANUAL" &&
    fundRef(result.canonicalSymbol || result.symbol, result.canonicalExchangeMic || result.exchangeMic) === fundRef(symbol);
}

/** Printed details, without the ones the statement leaves blank. */
const printed = (details: Record<string, string | null | undefined>) =>
  Object.fromEntries(Object.entries(details).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim() !== ""));

/**
 * casparser keeps the printed scheme code. It allows hyphens inside the code when spaces mark
 * the separator before the scheme name, as in "FMCDG-1 - Fictiva Midcap Fund".
 */
const withoutSchemeCode = (name: string) => name.replace(/^\s*(?:[A-Z0-9]+(?:-[A-Z0-9]+)*\s+-\s+|[A-Z0-9]+\s*-\s*)/, "") || name;

/** A fund house's short name ending in "MF", and the separator after it: U+0002 or "-", with any spaces around it. */
const SHORT_NAME = /^\s*[^\s#\x02-][^#\x02-]*?MF\s*[\x02-]\s*/;

/**
 * A CDSL statement prints a fund in one of its own demat accounts after its fund house's company
 * name and "#", with or without spaces around it, and real ones then print the fund house's short
 * name ending in "MF" and a separator. "FICTIVA ASSET MGMT PVT LTD#FICTIVA MF<U+0002> FICTIVA FLEXI
 * CAP FUND-DIRECT PLAN-GROWTH" → "FICTIVA FLEXI CAP FUND-DIRECT PLAN-GROWTH", and "FICTIVA ASSET
 * MANAGEMENT PVT LTD # FICTIVA BALANCED ADVANTAGE FUND - DIRECT PLAN GROWTH" → " FICTIVA BALANCED
 * ADVANTAGE FUND - DIRECT PLAN GROWTH". Only the first "#" counts. A name with no company name
 * before it, or with nothing readable after the cut, stays as printed.
 */
function withoutFundHouse(name: string) {
  const at = name.indexOf("#");
  if (at < 0 || !readableName(name.slice(0, at))) return name;
  const scheme = name.slice(at + 1).replace(SHORT_NAME, "");
  return readableName(scheme) ? scheme : name;
}

/** The name shown, searched and saved: `readableName`, or the ISIN when nothing's readable, as for a holding printed without one. */
const named = (printed: string | null, isin: string) => readableName(printed ?? "") || isin;

/** The same folio prints as `91234567 / 12` on CAMS statements and `91234567/12` on NSDL ones. */
export const folioNumber = (folio: string) => folio.replace(/\s+/g, "");

// Indian mutual-fund ISINs identify the issuer in their first seven characters.
const issuerOf = (isin: string | null) => isin?.startsWith("INF") ? isin.slice(0, 7) : undefined;

/**
 * casparser keeps no fund house for a depository statement's folios, so two fund houses' folios
 * with the same number, or both without one, would read the same. Each of those gets the first
 * fund printed under it and how many others it has: "Folio 91234567/12 (Fictiva Flexi Cap Fund -
 * Direct Plan - Growth and 1 other fund)". Their first funds' ISINs differ, so the ISIN tells them
 * apart when the names, or the completed labels, don't.
 */
function tellApart(folios: { source: Source; funds: StatementHolding[] }[]) {
  const byLabel = new Map<string, typeof folios>();
  for (const folio of folios) byLabel.set(folio.source.label, [...(byLabel.get(folio.source.label) ?? []), folio]);
  for (const same of byLabel.values()) {
    if (same.length < 2) continue;
    const named = same.map(({ funds: [first] }) => first.name.replace(/\s+/g, " ").trim());
    same.forEach(({ source, funds }, i) => {
      const [first] = funds;
      const fund = named[i] && named.indexOf(named[i]) === named.lastIndexOf(named[i]) ? named[i] : [named[i], first.isin].filter(Boolean).join(", ");
      const others = new Set(funds.map((h) => h.isin)).size - 1;
      source.label += ` (${fund}${others ? ` and ${others} other ${others === 1 ? "fund" : "funds"}` : ""})`;
    });
    const labels = same.map(({ source }) => source.label);
    same.forEach(({ source, funds: [first] }, i) => {
      // Outside the parentheses, the ISIN can't match another fund's name and count.
      if (labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i])) source.label += `, ${first.isin}`;
    });
  }
}

export function readHoldings(statement: Statement): Holdings {
  return isDepository(statement) ? readDepository(statement) : readSummary(statement);
}

function readSummary(data: CasData): Holdings {
  const leftOut: LeftOutLine[] = [];
  const joined = data.parse_warnings.map(readWarning).filter((w): w is Joined => w.kind === "joined");
  const sources = new Map<string, Source>();
  for (const folio of data.folios) {
    const label = `${folio.amc}, folio ${folio.folio}`;
    const number = folioNumber(folio.folio);
    const id = `folio|${number}|amc:${folio.amc}`;
    const source: Source = sources.get(id) ?? { id, kind: "folio", label, title: `${folio.amc} account (folio ${folio.folio})`, holdings: [] };
    // casparser keys summary folios by number alone, so funds from several issuers may be two
    // AMCs' folios merged into one. Such a folio isn't linked to depository folios.
    const issuers = new Set([...source.holdings, ...folio.schemes].map((s) => issuerOf(s.isin)).filter(Boolean));
    source.aliases = issuers.size === 1 ? [`folio|${number}|${[...issuers][0]}`] : issuers.size > 1 ? [] : undefined;
    sources.set(id, source);
    for (const scheme of folio.schemes) {
      const holding: StatementHolding = {
        kind: "fund",
        isin: scheme.isin,
        rta: scheme.rta,
        rtaCode: scheme.rta_code,
        name: readableName(scheme.scheme) || scheme.isin || scheme.rta_code || "",
        units: scheme.close,
        price: scheme.valuation.nav,
        value: scheme.valuation.value,
        cost: printedCost(scheme.valuation.cost),
        details: printed({ name: scheme.scheme, isin: scheme.isin, registrar: scheme.rta, schemeCode: scheme.rta_code }),
      };
      const why = misread(holding) ?? joinedFigure(holding, scheme.valuation.cost, folio.folio, joined);
      if (why) {
        leftOut.push({ source: label, name: holding.name, reason: `${why}, so the line may have been misread. Check it against the PDF.` });
        (source.misread ??= []).push(holding);
      } else if (withUnits(leftOut, label, source, holding)) source.holdings.push(holding);
    }
  }
  return {
    date: statementDay(data.statement_period.to),
    investor: (data.investor_info.email || data.investor_info.name).trim().toLowerCase(),
    sources: [...sources.values()],
    leftOut,
  };
}

function readDepository(data: DepositoryData): Holdings {
  const leftOut: LeftOutLine[] = [];
  const sources: Source[] = [];
  const fund = (f: DepositoryData["accounts"][number]["mutual_funds"][number]): StatementHolding => ({
    kind: "fund",
    isin: f.isin,
    rta: null,
    rtaCode: null,
    name: named(f.name, f.isin),
    units: f.balance,
    price: f.nav,
    value: f.value,
    cost: printedCost(f.total_cost) ?? (positive(f.avg_cost) ? format(mul(dec(f.avg_cost!), dec(f.balance))) : null),
    details: printed({ name: f.name, isin: f.isin }),
  });
  let dematNumber = 0;
  // Each account and the source that names it on the Review screen: none for the folios, which split up.
  const accounts: [DematAccount, Source?][] = [];

  for (const account of data.accounts) {
    if (account.type === "Mutual Fund Folios") {
      accounts.push([account]);
      const folios = new Map<string, { source: Source; funds: StatementHolding[] }>();
      const lines: [Source, StatementHolding][] = [];
      for (const f of account.mutual_funds) {
        const number = folioNumber(f.folio ?? "");
        const holding = fund(f);
        // The search and a new asset go by the scheme name; the printed details keep the code.
        if (data.file_type === "CDSL" && f.name) holding.name = named(withoutSchemeCode(f.name), f.isin);
        const id = `folio|${number}|${issuerOf(f.isin) ?? `isin:${f.isin}`}`;
        const folio = folios.get(id) ?? { source: { id, kind: "folio", label: number ? `Folio ${number}` : "Mutual fund folios", holdings: [] }, funds: [] };
        folio.funds.push(holding);
        folios.set(id, folio);
        lines.push([folio.source, holding]);
      }
      tellApart([...folios.values()]);
      for (const { source } of folios.values()) source.title = source.label.replace(/^Folio /, "Mutual fund folio ");
      for (const [source, holding] of lines) if (withUnits(leftOut, source.label, source, holding)) source.holdings.push(holding);
      sources.push(...[...folios.values()].map((f) => f.source));
      continue;
    }
    const label = `${account.type} ${++dematNumber}, ${account.name}`.replace(/\s+/g, " ");
    const source: Source = {
      id: `demat|${account.dp_id ?? ""}|${account.client_id ?? ""}`, kind: "demat", label, holdings: [],
      title: readableName(account.name ?? "") ? `${readableName(account.name)} demat account` : label,
    };
    accounts.push([account, source]);
    // Only a CDSL statement's own demat accounts are known to print the fund house first, and to cut
    // a long name short.
    const cdsl = data.file_type === "CDSL" && account.type === "CDSL Demat Account";
    source.holdings = [
      ...account.equities.map(
        (e): StatementHolding => ({
          kind: "share",
          isin: e.isin,
          rta: null,
          rtaCode: null,
          name: named(e.name, e.isin),
          units: e.num_shares,
          price: e.price,
          value: e.value,
          cost: null,
          details: printed({ name: e.name, isin: e.isin }),
        }),
      ),
      ...account.mutual_funds.map((f) => {
        const holding = fund(f);
        // The search and a new asset go by the scheme name; the printed details keep the fund house.
        if (cdsl && f.name) holding.name = named(withoutFundHouse(f.name), f.isin);
        // Whether it may be cut short goes by the printed name's length, fund house included.
        if (cdsl && f.name && mayBeCut(f.name)) holding.cut = true;
        return holding;
      }),
      ...account.bonds.map(
        (b): StatementHolding => ({
          kind: "bond",
          isin: b.isin,
          rta: null,
          rtaCode: null,
          name: named(b.name, b.isin),
          units: b.num_bonds,
          // NSDL demat accounts print each bond's value but not its price.
          price: b.market_price ?? (positive(b.num_bonds) ? format(div(dec(b.value), dec(b.num_bonds), 6)) : "0"),
          value: b.value,
          cost: null,
          details: printed({
            name: b.name, isin: b.isin, couponRate: b.coupon_rate, couponFrequency: b.coupon_frequency,
            maturityDate: b.maturity_date, faceValue: b.face_value,
          }),
        }),
      ),
    ].filter((h) => withUnits(leftOut, label, source, h));
    sources.push(source);
  }
  // Two demat accounts with one broker are told apart by their labels.
  const demats = sources.filter((s) => s.kind === "demat");
  for (const source of demats) {
    if (demats.filter((other) => other.title === source.title).length > 1) source.title = `${source.title} (${source.label})`;
  }
  const gaps = accounts.flatMap(([account, source]) => accountGap(account, source?.title ?? "Mutual fund folios") ?? []);
  const owner = data.accounts.flatMap((a) => a.owners)[0];
  const investor = (owner?.PAN || data.investor_info.name).trim().toUpperCase();
  if (data.nps) {
    // The PRAN is printed masked, but it's what the statement has to tell PRANs apart. Without
    // one, the investor's: a person has one PRAN.
    const pran = data.nps.pran?.trim();
    const label = pran ? `NPS, PRAN ${pran}` : "National Pension System";
    const source: Source = {
      id: pran ? `nps|${pran}` : `nps|investor:${investor}`, kind: "nps", label, holdings: [],
      title: pran ? `NPS account (PRAN ${pran})` : "NPS account",
    };
    source.holdings = data.nps.schemes.map(
      (s): StatementHolding => ({
        kind: "nps",
        isin: null,
        rta: null,
        rtaCode: null,
        code: npsSymbol(s.scheme),
        name: readableName(s.scheme) || npsSymbol(s.scheme),
        units: s.units,
        price: s.nav,
        value: s.value,
        cost: null,
        details: printed({ scheme: s.scheme, fundManager: s.fund_manager, tier: s.tier, assetClass: s.asset_class }),
      }),
    ).filter((h) => withUnits(leftOut, label, source, h));
    sources.push(source);
  }
  return {
    date: statementDay(data.statement_period.to),
    investor,
    sources,
    leftOut,
    gaps,
  };
}

/** The holding's asset: what the user confirmed from `market.searchTicker`, or one priced from statements. */
export interface ChosenAsset extends FundAsset {
  assetId?: string;
  name: string;
  manual?: boolean;
  /** Priced by hand from each statement's prices, when no search result fits. */
  statementPrices?: boolean;
}

/** A position in the snapshot an import starts from. */
export interface ExistingPosition {
  assetId: string;
  symbol: string;
  /** `fundRef` of the asset's symbol and exchange. */
  ref: string;
  name: string;
  units: string;
  /** Total cost; null when Wealthfolio has none. */
  cost: string | null;
  currency: string;
  /** Priced by hand: saving a nonzero average cost writes it as the asset's price on the snapshot's date. */
  manual?: boolean;
  /** The asset's instrument type in Wealthfolio: EQUITY for shares and funds alike, BOND, CRYPTO… */
  instrumentType?: string | null;
  /** For a manual-priced asset, its latest quote on or before the statement's date. */
  price?: { close: string; currency: string };
  /** A split was recorded since the snapshot, so its units and cost predate it. */
  split?: boolean;
}

/** `ExistingPosition.cost` of a holding `snapshots.getByDate` returns: none, null or 0 means no cost. */
export const existingCost = (costBasis: MonetaryValue | null | undefined) => {
  const local = costBasis?.local;
  return local != null && Number(local) !== 0 ? String(local) : null;
};

export interface ExistingSnapshot {
  /** The latest snapshot on or before the statement's date; null when there's none. */
  date: string | null;
  positions: ExistingPosition[];
  cash: Record<string, string>;
  /** Snapshots after the statement's date. */
  later: string[];
}

/**
 * Assets of an older snapshot whose units and cost may predate a recorded split.
 * A split counts on its `localDay` in `timeZone`, from `engineTimeZone`; one with an unreadable date
 * is flagged. Splits in archived accounts are hidden from add-ons, so they go unnoticed.
 */
export function splitSince(existing: ExistingSnapshot, date: string, activities: ActivityDetails[], timeZone: string) {
  const split = new Set<string>();
  if (!existing.date || existing.date >= date) return split;
  const ids = new Set(existing.positions.map((p) => p.assetId));
  for (const a of activities) {
    if (!a.assetId || !ids.has(a.assetId) || (a.status !== undefined && a.status !== "POSTED")) continue;
    if (a.activityType !== "SPLIT" && !("activityTypeOverride" in a && a.activityTypeOverride === "SPLIT")) continue;
    const time = a.date == null ? NaN : new Date(a.date).getTime();
    const bare = typeof a.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.date);
    // An impossible bare date or a timestamp without an offset has no known day.
    const readable = Number.isFinite(time) && (typeof a.date !== "string" ||
      (bare ? new Date(time).toISOString().slice(0, 10) === a.date : /(?:Z|[+-]\d{2}:?\d{2})$/i.test(a.date)));
    const day = readable ? localDay(a.date, timeZone) : undefined;
    if (day === undefined || (day >= existing.date && day <= date)) split.add(a.assetId);
  }
  return split;
}

export interface OtherAccount {
  name: string;
  /** False for an account that tracks holdings. */
  tracksTransactions: boolean;
}

export interface PlanInput {
  /** The account a source goes to; undefined leaves it out. */
  account(source: Source): string | undefined;
  /** Undefined leaves the holding out. */
  asset(holding: StatementHolding): ChosenAsset | undefined;
  existing(accountId: string): ExistingSnapshot;
  /**
   * What an earlier import put into the baseline snapshot: `fundRef` → security identities. Asked
   * for the folios, demat accounts and PRANs this import leaves out or puts in another account too.
   */
  remembered(source: Source, accountId: string): ReadonlyMap<string, string[]>;
  /** The asset IDs and set-aside holdings of `remembered`'s record, as `reconcileRecord` gives them, to save with it. */
  recorded?(source: Source, accountId: string): Recorded;
  /** Other accounts that hold this asset now. */
  heldElsewhere(ref: string, accountId: string): OtherAccount[];
  /** The account's name, for notes about a folio, demat account or PRAN that goes there. */
  accountName(accountId: string): string;
  /**
   * What earlier imports of the investor's statements put into the account's baseline snapshot from
   * folios, demat accounts and PRANs this statement doesn't list, as far as the add-on indexed them.
   */
  unlisted?(accountId: string): Unlisted[];
}

/** An earlier import's record of the holdings a folio, demat account or PRAN added to an account. */
export interface ImportRecord extends Recorded {
  /** `fundRef` → security identities. */
  remembered: ReadonlyMap<string, string[]>;
}

/** What an import record has besides its holdings by `fundRef`. */
export interface Recorded {
  /** `fundRef` → asset ID, for the holdings of `remembered` and `aside` whose asset an import knew. */
  ids?: ReadonlyMap<string, string>;
  /**
   * Holdings of assets the account's snapshot doesn't hold, recorded under a `fundRef` that another
   * asset now has: never matched to that asset. Left-out and unlisted records keep them on cleanup
   * saves; an included source keeps only those sharing a held-back misread line's identifiers.
   * An entry for the current asset under that `fundRef` takes their place.
   */
  aside?: ReadonlyMap<string, string[]>;
}

/**
 * An earlier import's record of a folio, demat account or PRAN that the statement doesn't list:
 * only hashed storage keys identify the linked records.
 */
export interface Unlisted extends ImportRecord {
  keys: string[];
}

/** A holding as a folio, demat account or PRAN lists it. */
export interface Line {
  source: Source;
  holding: StatementHolding;
}

/** A bond's face value times the number of bonds stands in for its unprinted cost. */
export type CostSource = "statement" | "wealthfolio" | "face";

export interface PlannedPosition {
  /** The preview row, separate from the asset when overlapping folio units need their own toggle. */
  key: string;
  /** `fundRef` of the asset. */
  ref: string;
  name: string;
  /** Set when the account's snapshot has the asset. */
  existing?: ExistingPosition;
  /** The statement's lines for the asset; empty when only the account has it. */
  lines: Line[];
  /**
   * The statement's lines that may have been misread and may be this asset. With any, the account's
   * position stays as it is, without the statement's lines, and the user can't change that.
   */
  misread?: Line[];
  asset?: ChosenAsset;
  /** The statement's units, summed over its lines. */
  units?: string;
  value?: string;
  /** Total cost for the statement's units. Undefined when it's unknown. */
  cost?: { total: string; from: CostSource };
  /** Statement lines: whether they replace the account's units. Others: whether the account keeps them. */
  include: boolean;
  /**
   * Statement lines that an earlier import of their source added under other assets: the keys of
   * those positions. Importing these lines replaces them, so they stay unless these are imported.
   */
  replaces?: string[];
  /** The key of the statement's position whose import replaces this one. */
  replacedBy?: string;
  /** Accounts that track transactions and hold it, so its folio lines are left out by default. */
  heldBy?: OtherAccount[];
  /**
   * The folios, demat accounts or PRANs whose earlier import added the account's units of it, set
   * when only the user can tell whether to keep them (`ask` says why). Saving waits for their choice to
   * keep them, or to remove them, as all of them came from these sources.
   */
  removable?: Source[];
  /** What the user is asked about it before saving; set with `removable`, or on a statement row with `replaces`. */
  ask?: Ask;
  notes: string[];
  /** Where the statement first lists it. */
  order: number;
}

/**
 * A question about the account's holding that only the user can answer, asked on the Review screen:
 *
 * - `missing`: an earlier import of `removable` added it, and they no longer list it. Keep it, or set
 *   it to zero. Never removed by default: a statement can leave out a fund that's still held.
 * - `moved`: an earlier import of `removable` added it, and `moved` now go to other accounts. Keep it
 *   here, or remove it.
 * - `overlap`: an earlier import of `removable` added units of a fund that `tracked`, accounts that
 *   track transactions, hold. `row` is the statement row the units were added for, left out for the
 *   overlap: the position itself, or another asset's. Keep them, or remove them.
 * - `replace`: a statement row (`replaces`) that an earlier import of `recorded` added as another
 *   asset. Keep that one and leave this row out, or replace it with this row.
 */
export type Ask =
  | { kind: "missing" }
  | { kind: "moved"; moved: { source: Source; account: string }[] }
  | { kind: "overlap"; tracked: OtherAccount[]; row: string }
  | { kind: "replace"; recorded: Source[] };

export interface AccountPlan {
  accountId: string;
  date: string;
  existing: ExistingSnapshot;
  /** The statement's folios and demat accounts that go to this account. */
  sources: Source[];
  remembered: Map<string, ReadonlyMap<string, string[]>>;
  /** What `recorded` gives for each of `sources`, by source ID. */
  recorded: Map<string, Recorded>;
  /** The statement's folios, demat accounts and PRANs this import leaves out, with what their earlier imports into this account recorded. */
  unread: ({ source: Source } & ImportRecord)[];
  /**
   * The statement's folios, demat accounts and PRANs that go to another account (`to`), with what
   * their earlier imports into this account recorded.
   */
  reassigned: ({ source: Source; to: string } & ImportRecord)[];
  /** The records of folios, demat accounts and PRANs the statement doesn't list. */
  unlisted: Unlisted[];
  positions: PlannedPosition[];
}

/**
 * Why an account's snapshot can't be planned: `positions`, more than one, share a symbol and
 * exchange, so the import can't tell which one a holding is. Named as Wealthfolio names them.
 */
function sameIdentity(account: string, positions: ExistingPosition[]) {
  const ref = positions[0].ref;
  const at = ref.lastIndexOf("@");
  const mic = ref.slice(at + 1);
  const where = mic ? `on ${exchangeOf(mic)?.short ?? mic}` : "and no exchange";
  const count = positions.length === 2 ? "two" : String(positions.length);
  const names = [...new Set(positions.map((p) => p.name))];
  const last = names.pop()!;
  const which = names.length ? `: ${names.join(", ")} and ${last}.` : `, ${positions.length === 2 ? "both" : "all"} named ${last}.`;
  return `${account} has ${count} assets with the symbol ${ref.slice(0, at)} ${where}${which} Resolve their identity in Wealthfolio or choose another account.`;
}

/** Each account's snapshot, before the user's changes in the preview. */
export function planSnapshots(holdings: Holdings, input: PlanInput): AccountPlan[] {
  const plans = new Map<string, AccountPlan & { byRef: Map<string, PlannedPosition>; misread: Line[] }>();
  // The folios, demat accounts and PRANs left out: the units their earlier imports added stay.
  const unread: Source[] = [];
  let order = 0;
  for (const source of holdings.sources) {
    const accountId = input.account(source);
    if (!accountId) {
      unread.push(source);
      continue;
    }
    let plan = plans.get(accountId);
    if (!plan) {
      const existing = input.existing(accountId);
      const duplicate = existing.positions.find((p, i) => existing.positions.findIndex((other) => other.ref === p.ref) !== i);
      if (duplicate) throw new Explained(sameIdentity(input.accountName(accountId), existing.positions.filter((p) => p.ref === duplicate.ref)));
      const byRef = new Map(
        existing.positions.map((p): [string, PlannedPosition] => [
          p.ref,
          { key: p.ref, ref: p.ref, name: p.name, existing: p, lines: [], include: true, notes: [], order: Infinity },
        ]),
      );
      plan = {
        accountId, date: holdings.date, existing, sources: [], remembered: new Map(), recorded: new Map(), unread: [], reassigned: [],
        unlisted: input.unlisted?.(accountId) ?? [], positions: [], byRef, misread: [],
      };
      plans.set(accountId, plan);
    }
    plan.sources.push(source);
    plan.remembered.set(source.id, input.remembered(source, accountId));
    plan.recorded.set(source.id, input.recorded?.(source, accountId) ?? {});
    plan.misread.push(...(source.misread ?? []).map((holding) => ({ source, holding })));
    for (const holding of source.holdings) {
      const chosen = input.asset(holding);
      if (!chosen) continue;
      // A remembered statement-price choice can predate a corrected statement name.
      const asset = chosen.statementPrices ? { ...chosen, name: holding.name } : chosen;
      const ref = fundRef(asset.symbol, asset.exchangeMic);
      // A resolved asset ID wins over the symbol and exchange.
      const existing = plan.existing.positions.find((p) => asset.assetId ? p.assetId === asset.assetId : p.ref === ref);
      if (existing && existing.ref !== ref && !plan.byRef.get(existing.ref)?.lines.length) plan.byRef.delete(existing.ref);
      const overlap = source.kind === "folio" && input.heldElsewhere(ref, accountId).some((o) => o.tracksTransactions);
      const key = overlap ? `${ref}|overlap` : ref;
      const position = plan.byRef.get(key) ?? {
        key, ref, name: asset.name || holding.name, existing,
        lines: [], include: true, notes: [], order,
      };
      position.order = Math.min(position.order, order++);
      position.asset ??= asset;
      position.lines.push({ source, holding });
      plan.byRef.set(key, position);
    }
  }

  return [...plans.values()].map(({ byRef, misread, ...plan }) => {
    for (const [key, position] of byRef) {
      if (!position.lines.length && [...byRef.values()].some((p) => p.ref === position.ref && p.lines.length)) byRef.delete(key);
    }
    const positions = [...byRef.values()];
    holdBack(positions, misread, plan.remembered, input);
    // The folios, demat accounts and PRANs that go to another account: what they added here may be counted there again.
    const reassigned = holdings.sources.flatMap((source) => {
      const to = input.account(source);
      return to && to !== plan.accountId
        ? [{ source, to, remembered: input.remembered(source, plan.accountId), ...input.recorded?.(source, plan.accountId) }]
        : [];
    });
    const elsewhere = (position: PlannedPosition): Elsewhere => ({
      unread: unreadOf(position, unread, plan.accountId, input),
      unlisted: inRecords(position, plan.unlisted.map((u) => u.remembered)),
      reassigned: reassignedOf(position, reassigned, input),
    });
    for (const position of positions) {
      if (position.misread) settleHeldBack(position);
      else if (position.lines.length) settleStatement(position, plan.accountId, input, unreadOf(position, unread, plan.accountId, input));
    }
    for (const position of positions) {
      if (position.heldBy && position.existing) settleOverlap(position, positions, plan.sources, plan.accountId, input, elsewhere);
    }
    // The account's others last: an earlier import may have added one for a line the statement's now take.
    settleOthers(positions, plan.sources, plan.accountId, input, elsewhere);
    // The statement's holdings in its order, then the account's others in theirs.
    positions.sort((a, b) => a.order - b.order);
    const records = unread.map((source) => ({ source, remembered: input.remembered(source, plan.accountId), ...input.recorded?.(source, plan.accountId) }));
    return { ...plan, unread: records, reassigned, positions };
  });
}

const sum = (values: string[]) => values.reduce((total, v) => add(total, dec(v)), dec("0"));

/**
 * Gives each misread line to the positions that may be its asset: the one the user confirmed for
 * it, any whose lines print one of its identifiers, and any an earlier import recorded under one.
 * Their lines would add up to only part of the account's units, so none of them changes.
 */
function holdBack(positions: PlannedPosition[], misread: Line[], remembered: AccountPlan["remembered"], input: PlanInput) {
  for (const line of misread) {
    const ids = new Set(security(line.holding));
    const shares = (list: readonly string[] | undefined) => !!list?.some((id) => ids.has(id));
    const chosen = input.asset(line.holding);
    const chosenRef = chosen && fundRef(chosen.symbol, chosen.exchangeMic);
    const refs = new Set(positions.filter((p) =>
      p.ref === chosenRef ||
      (chosen?.assetId !== undefined && p.existing?.assetId === chosen.assetId) ||
      p.lines.some((l) => shares(security(l.holding))) ||
      (p.existing && [...remembered.values()].some((r) => shares(r.get(p.ref)) || shares(r.get(p.existing!.ref)))),
    ).map((p) => p.ref));
    for (const p of positions) if (refs.has(p.ref)) (p.misread ??= []).push(line);
  }
}

const misreadIn = (lines: Line[]) =>
  `Its ${lines.length > 1 ? "lines" : "line"} in ${titles(lines.map((l) => l.source))} may have been misread`;
const checkPdf = (lines: Line[]) => `Check ${lines.length > 1 ? "them" : "it"} against the PDF.`;

/** A position a misread line may be: the account keeps it as it is, or doesn't get it. */
function settleHeldBack(position: PlannedPosition) {
  // Statement lines aren't imported; the account's position is kept.
  position.include = !position.lines.length;
  const misread = position.misread!;
  position.notes.push(
    position.existing
      ? `${misreadIn(misread)}, so this import leaves it as it is: its units, cost and price stay. ${checkPdf(misread)}`
      : `${misreadIn(misread)}, so it isn't imported. ${checkPdf(misread)}`,
  );
  if (position.existing?.split) {
    position.notes.push("A split was recorded since the account's snapshot, so these units predate it. Correct its units in Wealthfolio after saving.");
  }
  if (keepsAverageCost(position.existing) && position.existing!.price === undefined) {
    position.notes.push("It's priced by hand and has no price on or before this date. If you save this account's snapshot and no included holding supplies the statement's price, Wealthfolio takes its average cost as its price on this date.");
  }
}

/** The end of the note on a hand-priced row whose statement prints its price: it says what saving does, with nothing to check. */
export const SAVES_PRICE = "also saves the statement's price as its price on this date.";

function settleStatement(position: PlannedPosition, accountId: string, input: PlanInput, unread: Source[]) {
  const holdings = position.lines.map((l) => l.holding);
  const units = sum(holdings.map((h) => h.units));
  position.units = format(units);
  position.value = format(sum(holdings.map((h) => h.value)));
  const printed = holdings.map((h) => h.cost);
  const before = position.existing;
  if (printed.every((c) => c !== null)) {
    position.cost = { total: format(sum(printed as string[])), from: "statement" };
  } else if (before?.split) {
    position.notes.push("A split was recorded since the account's snapshot, so its cost there doesn't fit these units. Enter the total cost, or leave it unknown.");
  } else if (before?.cost && nonzero(before.units)) {
    if (before.currency === CURRENCY) {
      const average = div(dec(before.cost), dec(before.units), COST_PLACES);
      position.cost = { total: format(mul(average, units)), from: "wealthfolio" };
    } else {
      position.notes.push(`The account's existing cost is in ${before.currency}. Enter a total cost in INR, or leave it unknown.`);
    }
  }
  const faces = holdings.map((h) => (h.kind === "bond" && positive(h.details?.faceValue) ? mul(dec(h.details!.faceValue), dec(h.units)) : null));
  if (!position.cost && faces.every((f) => f !== null)) {
    position.cost = { total: format(faces.reduce((total, f) => add(total, f!), dec("0"))), from: "face" };
  }
  if (printed.some((c) => c !== null) && printed.some((c) => c === null)) {
    position.notes.push("The statement prints a cost for only some of its lines for this holding.");
  }

  const others = input.heldElsewhere(position.ref, accountId);
  const tracked = others.filter((o) => o.tracksTransactions);
  // A folio's fund that an account tracking transactions holds most likely came from a detailed statement.
  const overlap = tracked.length > 0 && position.lines.some((l) => l.source.kind === "folio");
  const leftOut = overlap || unread.length > 0;
  if (pricedByHand(position)) {
    position.notes.push(statementPrice(position) !== undefined
      ? `Priced by hand: ${leftOut ? "importing this row" : "saving"} ${SAVES_PRICE}`
      : `Priced by hand, but the statement prints no price for it. ${leftOut ? "If you keep or import it, enter" : "Enter"} its price for this date on its asset page after saving.`);
  }

  if (overlap) {
    position.include = false;
    position.heldBy = tracked;
    position.notes.push(
      `${alreadyHold(tracked)} this fund, from its transactions. Including it here counts it twice.`,
    );
  } else if (others.length) {
    position.notes.push(`${names(others)} also ${others.length === 1 ? "holds" : "hold"} it.`);
  }
  settleUnread(position, unread);
}

/** Whether one of the records lists the account's position, under its asset or the account's symbol. */
const inRecords = (position: PlannedPosition, records: ReadonlyMap<string, string[]>[]) => {
  const existing = position.existing;
  return !!existing && records.some((record) => record.has(position.ref) || record.has(existing.ref));
};

/**
 * The folios, demat accounts or PRANs this import leaves out whose earlier import recorded adding the
 * account's units of the position: some of those units may be theirs, which none of its lines count.
 */
const unreadOf = (position: PlannedPosition, unread: Source[], accountId: string, input: PlanInput) =>
  unread.filter((s) => inRecords(position, [input.remembered(s, accountId)]));

/**
 * A folio, demat account or PRAN that the import puts in another account, whose earlier import into
 * this one recorded adding the account's units of a holding: those units may be counted there again.
 */
interface Reassigned {
  source: Source;
  /** The name of the account it goes to. */
  account: string;
  /** Whether it still lists the holding; undefined when a holding it lists can't be compared with its record. */
  lists: boolean | undefined;
}

const reassignedOf = (position: PlannedPosition, records: AccountPlan["reassigned"], input: PlanInput): Reassigned[] =>
  records.flatMap(({ source, to, remembered }) => {
    const earlier = remembered.get(position.ref) ?? (position.existing && remembered.get(position.existing.ref));
    if (!position.existing || !earlier) return [];
    const lists = listedIn(source).some((h) => security(h).some((id) => earlier.includes(id))) || (incomparable(source, earlier) ? undefined : false);
    return [{ source, account: input.accountName(to), lists }];
  });

/** Imports that may have added some of the account's units of a position that its lines don't count. */
interface Elsewhere {
  /** The folios, demat accounts or PRANs this import leaves out, as `unreadOf` finds them. */
  unread: Source[];
  /** Whether a folio, demat account or PRAN the statement doesn't list recorded adding it. */
  unlisted: boolean;
  /** The folios, demat accounts or PRANs this import puts in another account, as `reassignedOf` finds them. */
  reassigned: Reassigned[];
}

/** Whether `titles` names more than one. */
const several = (sources: Iterable<Source>) => new Set([...sources].map(titleOf)).size > 1;
const holds = (sources: Source[]) => `${titles(sources)} ${several(sources) ? "hold" : "holds"}`;
const leavesOut = (sources: Source[]) => `An earlier import of ${titles(sources)}, which this import leaves out,`;
const UNLISTED = "a folio, demat account or PRAN that this statement doesn't list";
/** `one` for a single folio, demat account or PRAN, else `many`. */
const verb = (sources: Iterable<Source>, one: string, many: string) => (several(sources) ? many : one);

/**
 * Who recorded adding the account's units of a holding: `recorded`, of which `from` no longer list it,
 * and `reassigned`, with the account each goes to now and whether it still lists the holding.
 */
function reassignedNote(reassigned: Reassigned[], recorded: Source[] = [], from: Source[] = []) {
  const groups = new Map<string, Reassigned[]>();
  for (const r of reassigned) groups.set(`${r.lists}|${r.account}`, [...(groups.get(`${r.lists}|${r.account}`) ?? []), r]);
  return [
    `An earlier import of ${titles([...recorded, ...reassigned.map((r) => r.source)])} recorded adding this holding here.`,
    ...(from.length ? [`${titles(from)} no longer ${verb(from, "lists", "list")} it.`] : []),
    ...[...groups.values()].map((group) => {
      const sources = group.map((r) => r.source);
      const { account, lists } = group[0];
      const goes = `${titles(sources)} now ${verb(sources, "goes", "go")} to ${account}`;
      return lists === undefined
        ? `${goes}, but a holding ${verb(sources, "it lists", "they list")} lacks a comparable identifier, so ${verb(sources, "it", "they")} may still list this one.`
        : `${goes} and ${lists ? "still" : "no longer"} ${verb(sources, "lists", "list")} it.`;
    }),
  ].join(" ");
}

/** The accounts that reassigned folios, demat accounts or PRANs go to, each once. */
const accountsOf = (reassigned: Reassigned[]) => [...new Set(reassigned.map((r) => r.account))].join(" and ");

/** Why to correct kept units that a reassigned folio, demat account or PRAN's earlier import may have added. */
const correctUnits = (reassigned: Reassigned[]) => {
  const listing = reassigned.filter((r) => r.lists !== false);
  return listing.length
    ? `those that came from ${titles(listing.map((r) => r.source))} may be counted in ${accountsOf(listing)} too`
    : `they may include some that came from ${titles(reassigned.map((r) => r.source))}`;
};

/**
 * A statement row whose lines would replace units that a left-out source's earlier import added: it's
 * left out, so the account keeps them, as it keeps that source's other holdings.
 */
function settleUnread(position: PlannedPosition, unread: Source[]) {
  if (!unread.length) return;
  const counted = countedIn(position);
  const held = position.existing!.units;
  const word = counts(counted, held);
  const verb = counts(counted, position.units!) === counted ? "doesn't" : "don't";
  const replaces = `Importing this row would replace the ${quantity(counted, held)} this account holds with the statement's ${figure(counted, position.units!)}, which ${verb} count any that ${holds(unread)}`;
  position.notes.push(`${leavesOut(unread)} recorded adding this holding. ${replaces}${position.include
    ? `, so it's left out and the account keeps its ${word}. To update ${word === counted ? "it" : "them"}, save ${titles(unread)} too.`
    : "."}`);
  position.include = false;
  if (keepsAverageCost(position.existing) && position.existing!.price === undefined) {
    position.notes.push("It's priced by hand and has no price on or before this date. If you save this account's snapshot and no included holding supplies the statement's price, Wealthfolio takes its average cost as its price on this date.");
  }
}

/** A source's listed holdings, possibly misread ones included. */
const listedIn = (s: Source) => [...s.holdings, ...(s.misread ?? [])];
/** Missing ISINs across formats can leave no common identity to compare. */
const incomparable = (s: Source, earlier: string[]) =>
  listedIn(s).some((h) => !security(h).some((id) => earlier.some((old) => old.includes("|") === id.includes("|"))));
const UNCOMPARABLE = "A listed holding lacks a comparable identifier, so this earlier imported holding is kept. Check it in Wealthfolio after saving.";

/**
 * A folio's holding left out because an account that tracks transactions holds it, when this
 * account's snapshot has its asset too. Leaving the row out keeps the account's units, which counts
 * them in both accounts. The user may remove them only when an earlier import of the row's own
 * folios added them for its own lines and nothing else, and must then choose; otherwise they stay,
 * with a note to check them.
 */
function settleOverlap(
  position: PlannedPosition,
  positions: PlannedPosition[],
  sources: Source[],
  accountId: string,
  input: PlanInput,
  elsewhere: (position: PlannedPosition) => Elsewhere,
) {
  const existing = position.existing!;
  // Another statement row for the asset replaces the account's units when it's imported.
  if (positions.some((p) => p !== position && p.lines.length && (p.ref === position.ref || p.existing?.assetId === existing.assetId))) return;
  const own = new Set(position.lines.map((l) => l.source));
  const listed = new Set(sources.flatMap((s) => listedIn(s).flatMap(security)));
  const from: Source[] = [];
  // A left-out, unlisted or reassigned source's earlier import may have added some of them too.
  const { unread, unlisted, reassigned } = elsewhere(position);
  let mixed = unread.length > 0 || unlisted || reassigned.length > 0;
  for (const s of sources) {
    const record = input.remembered(s, accountId);
    const earlier = record.get(position.ref) ?? record.get(existing.ref);
    if (!earlier) continue;
    from.push(s);
    // Added for this row's lines alone, as far as the identifiers tell.
    const ids = new Set(position.lines.filter((l) => l.source === s).flatMap((l) => security(l.holding)));
    if (!earlier.some((id) => ids.has(id)) || earlier.some((id) => listed.has(id) && !ids.has(id)) || incomparable(s, earlier)) mixed = true;
  }
  if (from.length && !mixed) {
    position.removable = from;
    position.ask = { kind: "overlap", tracked: position.heldBy!, row: position.key };
    return;
  }
  const why = from.length
    ? `An earlier import of ${titles(from)} recorded adding this holding, but its units may also include others.`
    : `No earlier import of ${titles(own)} recorded adding this holding.`;
  position.notes.push(`Leaving this row out keeps this account's ${quantity(countedIn(position), existing.units)} of it, so ${names(position.heldBy!)} may count them too. ${why} Check them in Wealthfolio.`);
  if (reassigned.length) position.notes.push(reassignedNote(reassigned));
}

/** A position's name, with its symbol and exchange to tell apart two assets of one holding. */
export const assetName = (position: PlannedPosition) => {
  const symbol = position.existing?.symbol ?? position.asset?.symbol;
  const ref = position.existing?.ref ?? position.ref;
  const exchange = ref.slice(ref.lastIndexOf("@") + 1);
  const identity = [symbol, exchange].filter(Boolean).join(" · ");
  return identity && identity !== position.name ? `${position.name} (${identity})` : position.name;
};

/** What the Review screen calls a folio, demat account or PRAN, as **Save to** does. */
export const titleOf = (source: Source) => source.title ?? source.label;
/** The folios, demat accounts and PRANs, each named once by `titleOf`: "A and B". */
export const titles = (sources: Iterable<Source>) => [...new Set([...sources].map(titleOf))].join(" and ");

/** A mutual fund's symbol: its ISIN (INF…), an AMFI scheme code, a Yahoo fund listing (0P…) or the statement's price. */
export const FUND_SYMBOL = /^(INF[A-Z0-9]{9}$|\d+$|0P|MF-)/i;

/** What a statement holding's units count. */
export const countedAs = (kind: HoldingKind): Counted => (kind === "share" || kind === "bond" ? kind : "unit");

/**
 * What a position's quantity counts: shares or bonds when every statement line, or else every line
 * that may have been misread, holds them, else units. For a holding only the account has, its
 * asset's: Wealthfolio stores funds as EQUITY too, so an EQUITY asset counts shares unless its symbol
 * is a fund's or an NPS scheme's, and anything it can't tell counts units.
 */
export function countedIn(position: PlannedPosition): Counted {
  const lines = position.lines.length ? position.lines : position.misread ?? [];
  if (lines.length) {
    const kinds = new Set(lines.map((l) => countedAs(l.holding.kind)));
    return kinds.size === 1 ? [...kinds][0] : "unit";
  }
  const existing = position.existing;
  // A folio's or PRAN's earlier import added a fund's or NPS scheme's units.
  if (!existing || position.removable?.every((s) => s.kind !== "demat")) return "unit";
  if (existing.instrumentType === "BOND") return "bond";
  const symbol = existing.ref.slice(0, existing.ref.lastIndexOf("@"));
  return existing.instrumentType === "EQUITY" && !FUND_SYMBOL.test(symbol) && !symbol.startsWith("NPS-") ? "share" : "unit";
}
export const assetNames = (positions: Iterable<PlannedPosition>) => [...new Set([...positions].map(assetName))].join(" and ");

/** A position an earlier import added for lines the statement now puts under another asset. */
interface Moved {
  old: PlannedPosition;
  /** Sources whose lines it was added for. */
  sources: Source[];
  /** Every source that recorded adding it. */
  recorded: Source[];
}

/**
 * The account's holdings the statement doesn't list under their asset. One an earlier import added
 * for lines the statement now puts under another asset would count them twice: it's kept, and those
 * lines left out, until the user replaces it with them. Import records hold identifiers, not units,
 * so a holding that may also have other units is only kept, with a note.
 */
function settleOthers(
  positions: PlannedPosition[],
  sources: Source[],
  accountId: string,
  input: PlanInput,
  elsewhere: (position: PlannedPosition) => Elsewhere,
) {
  const importable = new Set(positions.filter((p) => p.lines.length && p.include && !p.misread));
  const under = new Map(positions.flatMap((p) => p.lines.map((l) => [l.holding, p] as const)));
  const replacing = new Map<PlannedPosition, { whole: Moved[]; part: Moved[] }>();
  for (const position of positions) {
    // A statement row's lines replace its own units; a held-back one keeps them.
    if (!position.existing || (position.lines.length && !position.misread)) continue;
    const moved = settleOther(position, under, importable, sources, accountId, input, elsewhere(position));
    if (!moved) continue;
    for (const target of moved.targets) {
      const entry = replacing.get(target) ?? { whole: [], part: [] };
      (moved.whole ? entry.whole : entry.part).push(moved);
      replacing.set(target, entry);
    }
  }
  for (const [target, { whole, part }] of replacing) {
    if (whole.length) {
      // Asked: replacing the old asset with it, or keeping the old one and leaving it out.
      target.include = false;
      target.replaces = whole.map((m) => m.old.key);
      target.ask = { kind: "replace", recorded: [...new Set(whole.flatMap((m) => m.recorded))] };
    }
    if (part.length) {
      const old = assetNames(part.map((m) => m.old));
      const added = `An earlier import of ${titles(part.flatMap((m) => m.sources))} added this holding as ${old}`;
      if (importable.has(target)) {
        target.include = false;
        target.notes.push(`${added}, which may also hold other units, so this row is left out and the account keeps ${old} as it is, so that its units aren't counted twice.`);
      } else {
        target.notes.push(`${added}.`);
      }
    }
  }
}

function settleOther(
  position: PlannedPosition,
  under: ReadonlyMap<StatementHolding, PlannedPosition>,
  importable: ReadonlySet<PlannedPosition>,
  sources: Source[],
  accountId: string,
  input: PlanInput,
  { unread, unlisted, reassigned }: Elsewhere,
) {
  // A holding the statement still lists, but that this import leaves out, wasn't sold.
  const listed = new Set(sources.flatMap((s) => listedIn(s).flatMap(security)));
  let uncertain = false;
  // It may also hold units that no listed holding under another asset replaces, such as a left-out or unlisted source's.
  let mixed = !!position.misread || unread.length > 0 || unlisted;
  const moved: { source: Source; to: PlannedPosition }[] = [];
  const recorded: Source[] = [];
  const from = sources.filter((s) => {
    const earlier = input.remembered(s, accountId).get(position.ref) ?? input.remembered(s, accountId).get(position.existing!.ref);
    if (!earlier) return false;
    recorded.push(s);
    // The source's own listed holdings it was added for: each is now left out, or under another asset.
    const own = s.holdings.filter((h) => security(h).some((id) => earlier.includes(id)));
    for (const holding of own) {
      const to = under.get(holding);
      if (to && to.ref !== position.ref && to.existing?.assetId !== position.existing!.assetId) moved.push({ source: s, to });
      else mixed = true;
    }
    const unsure = incomparable(s, earlier);
    if (unsure) mixed = true;
    if (own.length) {
      if (earlier.some((id) => listed.has(id) && !own.some((h) => security(h).includes(id)))) mixed = true;
      return false;
    }
    if (earlier.some((id) => listed.has(id))) {
      mixed = true;
      return false;
    }
    uncertain ||= unsure;
    return !unsure;
  });
  if (!moved.length && position.misread) {
    // Held back as it is, so the units a reassigned source added stay too.
    if (reassigned.length) position.notes.push(`${reassignedNote(reassigned)} Correct its units in Wealthfolio after saving: ${correctUnits(reassigned)}.`);
    return;
  }
  let replaced: (Moved & { targets: PlannedPosition[]; whole: boolean }) | undefined;
  if (moved.length) {
    const targets = [...new Set(moved.map((m) => m.to))];
    // Units that a reassigned source added may be in it too.
    const shared = mixed || reassigned.length > 0;
    const whole = !shared && targets.length === 1 && importable.has(targets[0]);
    replaced = { old: position, sources: moved.map((m) => m.source), recorded, targets, whole };
    const them = moved.length > 1;
    const added = `An earlier import of ${titles(replaced.sources)} added it for ${them ? "holdings" : "a holding"} that this import lists under ${assetNames(targets)}.`;
    if (whole) {
      // Asked on the statement row that would replace it.
      position.replacedBy = targets[0].key;
    } else if (!shared && targets.length === 1 && targets[0].heldBy) {
      // Left out because an account that tracks transactions holds it: keeping this one counts its units twice.
      position.removable = recorded;
      position.ask = { kind: "overlap", tracked: targets[0].heldBy, row: targets[0].key };
    } else {
      const left = targets.filter((t) => importable.has(t));
      position.notes.push(left.length
        ? `${added} The add-on can't tell how many of its units ${them ? "those holdings account" : "that holding accounts"} for, so it's kept and ${assetNames(left)} ${left.length > 1 ? "are" : "is"} left out, so that they aren't counted twice.`
        : added);
      const overlapping = targets.filter((t) => t.heldBy);
      const heldBy = [...new Map(overlapping.flatMap((t) => t.heldBy!).map((a) => [a.name, a])).values()];
      if (heldBy.length) {
        position.notes.push(`${alreadyHold(heldBy)} ${assetNames(overlapping)}, so this holding's units may be counted there too. Check them in Wealthfolio.`);
      }
    }
    if (unread.length) position.notes.push(`${leavesOut(unread)} added it too.`);
    if (unlisted) position.notes.push(`An earlier import of ${UNLISTED} added it too.`);
    if (reassigned.length) position.notes.push(reassignedNote(reassigned));
  } else if (reassigned.length) {
    // Never removed by default: the source that now goes to another account may still list it there.
    if (!mixed && reassigned.every((r) => r.lists !== undefined)) {
      // Every source that recorded it no longer lists it, or now goes to another account: asked.
      position.removable = [...from, ...reassigned.map((r) => r.source)];
      position.ask = { kind: "moved", moved: reassigned.map(({ source, account }) => ({ source, account })) };
    } else {
      position.notes.push([
        reassignedNote(reassigned, recorded, from),
        ...(unread.length ? [`${leavesOut(unread)} added it too.`] : []),
        ...(unlisted ? [`An earlier import of ${UNLISTED} added it too.`] : []),
        `${mixed ? "Its units may also include others, so" : "So"} it's kept. Correct its units in Wealthfolio after saving: ${correctUnits(reassigned)}.`,
      ].join(" "));
      if (uncertain) position.notes.push(UNCOMPARABLE);
    }
  } else if (from.length && unread.length) {
    // Removing it would take the left-out source's units too.
    position.notes.push(
      `An earlier import of ${titles(from)} added it, and ${titles(from)} no longer ${several(from) ? "list" : "lists"} it. ${leavesOut(unread)} added it too, so it's kept. ` +
      `Correct its units in Wealthfolio after saving: they may include some that came from ${titles(from)}, and none are left if ${titles(unread)} no longer ${several(unread) ? "hold" : "holds"} any.`,
    );
    if (unlisted) position.notes.push(`An earlier import of ${UNLISTED} added it too.`);
  } else if (from.length && unlisted) {
    // The statement may leave that one out for another reason than its units having gone.
    position.notes.push(
      `An earlier import of ${titles(from)} added it, and ${titles(from)} no longer ${several(from) ? "list" : "lists"} it. An earlier import of ${UNLISTED} added it too, so it's kept. ` +
      `Check whether it was redeemed, sold or moved from there too, and correct its units in Wealthfolio after saving: they may include some that came from ${titles(from)}.`,
    );
  } else if (from.length && mixed) {
    // The statement may still list it elsewhere, or its identifiers may not compare.
    position.notes.push(
      `An earlier import of ${titles(from)} added it, and ${titles(from)} no longer ${several(from) ? "list" : "lists"} it, but its units may also include others, so it's kept. ` +
      `Correct its units in Wealthfolio after saving: they may include some that came from ${titles(from)}.`,
    );
    if (uncertain) position.notes.push(UNCOMPARABLE);
  } else if (from.length) {
    // Asked: a statement can leave out a fund that's still held.
    position.removable = from;
    position.ask = { kind: "missing" };
  } else {
    if (unlisted) {
      position.notes.push(`An earlier import added it from ${UNLISTED}, so it's kept. Check whether it was redeemed, sold or moved, and if so, correct its units in Wealthfolio after saving.`);
      if (unread.length) position.notes.push(`${leavesOut(unread)} added it too.`);
    }
    if (uncertain) position.notes.push(UNCOMPARABLE);
  }
  if (position.misread) return replaced;
  if (position.existing?.split) {
    position.notes.push("A split was recorded since the account's snapshot, so these units predate it. If you keep it, correct its units in Wealthfolio after saving.");
  }
  if (keepsAverageCost(position.existing) && position.existing!.price === undefined) {
    position.notes.push("It's priced by hand and has no price on or before this date. If you save this account's snapshot and no included holding supplies the statement's price, Wealthfolio takes its average cost as its price on this date if you keep it.");
  }
  return replaced;
}

/**
 * Whether saving gives its asset the statement's details: a bond's or NPS scheme's always, a fund's
 * or share's when it's priced from statements.
 */
export const keepsDetails = (position: PlannedPosition) =>
  position.lines.some(({ holding }) => holding.details && (holding.kind === "bond" || holding.kind === "nps" || position.asset?.statementPrices));

/** The account's pricing mode for the asset, else the confirmed asset's. */
const pricedByHand = (p: PlannedPosition) => p.existing?.manual ?? p.asset?.manual;

/**
 * Saving it writes its average cost as its price on the snapshot's date: a manual price with a known
 * cost (wealthfolio/wealthfolio#2331).
 */
const keepsAverageCost = (p: ExistingPosition | undefined) => !!p?.manual && nonzero(p.units) && nonzero(p.cost);

const names = (accounts: { name: string }[]) => accounts.map((a) => a.name).join(", ");
const alreadyHold = (accounts: { name: string }[]) =>
  `${names(accounts)} already ${accounts.length === 1 ? "holds" : "hold"}`;

/** The first positive price the statement's lines print for the position. */
const statementPrice = (position: PlannedPosition) => position.lines.map((l) => l.holding.price).find((price) => positive(price));

/** The total cost a position goes in with, after the user's typing; undefined when unknown. */
export function costOf(position: PlannedPosition, typed: string | undefined) {
  if (position.cost?.from === "statement") return position.cost.total;
  if (typed !== undefined) return typed.trim() === "" ? undefined : typed.trim();
  return position.cost?.total;
}

export interface Choices {
  /** Statement rows the user chose to include though they're left out by default, by `key`. */
  flipped: ReadonlySet<string>;
  /** Typed total costs by `key`. */
  costs: ReadonlyMap<string, string>;
  /** For `removable` rows, by `key`: true keeps the account's units, false removes them. Undecided until set. */
  keep?: ReadonlyMap<string, boolean>;
  /** For statement rows that `replace` another asset, by `key`: true replaces it, false keeps it. Undecided until set. */
  replace?: ReadonlyMap<string, boolean>;
}

/** Whether the default of the row with this key is turned around: flipped, or a replacement chosen. */
const turned = (key: string, choices: Choices) => choices.flipped.has(key) || choices.replace?.get(key) === true;

/**
 * Whether the statement's lines replace the account's units, or for others whether the account keeps
 * them. One that a statement position replaces is kept unless that position is imported.
 */
export const included = (position: PlannedPosition, choices: Choices) =>
  position.misread ? position.include
  : position.removable && !position.lines.length ? choices.keep?.get(position.key) !== false
  : position.include !== turned(position.replacedBy ?? position.key, choices);

/** Whether the position's question still needs the user's answer: saving waits for it. */
export const undecided = (position: PlannedPosition, choices: Choices) =>
  position.ask?.kind === "replace"
    ? !choices.replace?.has(position.key)
    : !!position.removable && !choices.keep?.has(position.key) && !(position.lines.length && included(position, choices));

/**
 * The positions whose question the Review screen shows, answered or not: a statement row that's
 * saved anyway (in both accounts) isn't asked about the account's units of it.
 */
export const asked = (plan: AccountPlan, choices: Choices) =>
  plan.positions.filter((p) => !p.misread && p.ask && (p.ask.kind === "replace" || !(p.lines.length && included(p, choices))));

/** Whether saving removes the account's units of a statement row that isn't imported: the user chose to. */
const removed = (position: PlannedPosition, choices: Choices) =>
  !!position.removable && position.lines.length > 0 && !included(position, choices) && choices.keep?.get(position.key) === false;

/** What `snapshots.save` gets for the account. */
export function snapshotOf(plan: AccountPlan, choices: Choices) {
  const { listed, kept } = composition(plan, choices);
  return {
    holdings: [...kept.values()].map((p) => p.holding).concat([...listed.values()].map((p) => p.holding)),
    cash: plan.existing.cash,
  };
}

/**
 * Whether saving the account's snapshot would change nothing there: it saves none of the statement's
 * rows, and keeps each of the account's holdings as it is, as no answer removes one or sets it to
 * zero. Such a snapshot only repeats the account's holdings, or is empty in an account without any.
 */
export function changesNothing(plan: AccountPlan, choices: Choices) {
  const { listed, kept } = composition(plan, choices);
  return listed.size === 0 && plan.existing.positions.every((p) => kept.has(p.assetId));
}

/**
 * The snapshot's holdings: the statement's, by `fundRef`, and the account's that it keeps as they
 * are, by asset ID.
 */
function composition(plan: AccountPlan, choices: Choices) {
  const listed = new Map<string, { holding: SnapshotHoldingInput; total: string | undefined }>();
  const kept = new Map<string, { ref: string; holding: SnapshotHoldingInput }>();
  for (const position of plan.positions) {
    const statement = position.lines.length > 0;
    if (statement && included(position, choices)) {
      let total = costOf(position, choices.costs.get(position.key));
      const asset = position.asset!;
      const before = listed.get(position.ref);
      const quantity = before ? format(add(dec(before.holding.quantity), dec(position.units!))) : position.units!;
      if (before) total = before.total !== undefined && total !== undefined ? format(add(dec(before.total), dec(total))) : undefined;
      const holding: SnapshotHoldingInput = {
        ...(position.existing || asset.assetId
          ? { assetId: position.existing?.assetId ?? asset.assetId }
          : {
              symbol: asset.symbol,
              exchangeMic: asset.exchangeMic,
              quoteCcy: asset.quoteCcy,
              instrumentType: asset.instrumentType,
              providerId: asset.providerId,
              providerSymbol: asset.providerSymbol,
              name: asset.name,
              // A new asset priced from statements. One Wealthfolio prices from market data stays so.
              ...(asset.statementPrices && asset.manual && { dataSource: "MANUAL" }),
            }),
        symbol: asset.symbol,
        quantity,
        currency: CURRENCY,
        ...(total && { averageCost: format(div(dec(total), dec(quantity), COST_PLACES)) }),
      };
      listed.set(position.ref, { holding, total });
    } else if (position.existing && !removed(position, choices) && (statement || included(position, choices))) {
      // Left out of the statement's side, or kept: the account's units stay as they are.
      kept.set(position.existing.assetId, { ref: position.ref, holding: existingHolding(position.existing) });
    }
  }
  // Wealthfolio keeps the last of two holdings of one asset. A kept holding matches none of the
  // statement's only when the asset's symbol was renamed, so the statement's come last and win.
  for (const [assetId, p] of kept) if (listed.has(p.ref)) kept.delete(assetId);
  return { listed, kept };
}

function existingHolding(p: ExistingPosition): SnapshotHoldingInput {
  const units = dec(p.units);
  return {
    assetId: p.assetId,
    symbol: p.symbol,
    quantity: p.units,
    currency: p.currency,
    ...(p.cost && !isZero(units) && { averageCost: format(div(dec(p.cost), units, COST_PLACES)) }),
  };
}

/**
 * A source's import record, with each holding recorded under an earlier `fundRef` of an asset in the
 * account's snapshot moved to the asset's current one, which later imports read it by.
 *
 * A holding's recorded asset ID tells its asset. One whose asset the snapshot doesn't hold stays under
 * its `fundRef`, or is set aside when another asset now has it. A holding recorded without one goes by
 * the remembered choices: a choice gives an asset ID and its own symbol and exchange, and only one
 * whose `fundRef` matches the recorded key tells which asset it was. Such a holding under a `fundRef`
 * the snapshot holds stays with that asset, and one under a `fundRef` that choices give to two assets
 * stays as it is: a record never moves to an asset only because a holding is now confirmed to it.
 */
export function reconcileRecord(
  { remembered, ids = new Map() }: ImportRecord,
  existing: ExistingSnapshot,
  choices: Iterable<Pick<ChosenAsset, "symbol" | "exchangeMic" | "assetId">>,
): Required<ImportRecord> {
  const named = new Map<string, string | null>();
  for (const { symbol, exchangeMic, assetId } of choices) {
    if (!assetId) continue;
    const ref = fundRef(symbol, exchangeMic);
    named.set(ref, named.has(ref) && named.get(ref) !== assetId ? null : assetId);
  }
  const current = new Map(existing.positions.map((p) => [p.assetId, p.ref]));
  const holder = new Map(existing.positions.map((p) => [p.ref, p.assetId]));
  const reconciled = new Map<string, string[]>();
  const known = new Map<string, string>();
  const aside = new Map<string, string[]>();
  for (const [ref, security] of remembered) {
    const id = ids.get(ref);
    let to = ref;
    if (id !== undefined) {
      if (current.has(id)) to = current.get(id)!;
      else if (holder.has(ref)) {
        aside.set(ref, security);
        continue;
      }
    } else {
      const assetId = named.get(ref);
      to = (!holder.has(ref) && assetId && current.get(assetId)) || ref;
    }
    reconciled.set(to, [...new Set([...(reconciled.get(to) ?? []), ...security])]);
    const asset = holder.get(to) ?? id;
    if (asset !== undefined) known.set(to, asset);
  }
  // A record keeps one holding by `fundRef`: one of the asset that has it now.
  for (const ref of aside.keys()) {
    if (reconciled.has(ref)) aside.delete(ref);
    else known.set(ref, ids.get(ref)!);
  }
  return { remembered: reconciled, ids: known, aside };
}

/** The asset a statement row's units go in under: the account's, or the resolved choice's. */
const assetIdOf = (position: PlannedPosition) => position.existing?.assetId ?? position.asset?.assetId;

/**
 * The `fundRef`s of the statement rows the snapshot imports without a known asset: saving it creates
 * or finds their assets by symbol and exchange, so `importedRefs` gets their IDs from the saved snapshot.
 */
export const unidentified = (plan: AccountPlan, choices: Choices) =>
  [...new Set(plan.positions.filter((p) => p.lines.length && included(p, choices) && !assetIdOf(p)).map((p) => p.ref))];

/**
 * What each source put into the account (`fundRef` → `security`, and → asset ID where it's known), to
 * remember after the import. `found` has the IDs of `unidentified` rows' assets (`fundRef` → ID). The
 * record of a source the import leaves out, or puts in another account, comes too when the import
 * replaces or removes the account's units of a holding it recorded: without that holding, since none
 * of those units are its own any more.
 */
export function importedRefs(plan: AccountPlan, choices: Choices, found: ReadonlyMap<string, string> = new Map()) {
  const kept = keptRefs(plan, choices);
  const heldBack = plan.positions.filter((p) => p.misread && p.existing);
  const ids = new Set(heldBack.flatMap((p) => [...p.lines, ...p.misread!].flatMap((l) => security(l.holding))));
  // Held-back positions keep their recorded identifiers even under an earlier symbol.
  const misread = ([, security]: [string, string[]]) => security.some((id) => ids.has(id));
  const refs = new Map(plan.sources.map((source) => {
    const record = { remembered: plan.remembered.get(source.id) ?? new Map(), ...plan.recorded.get(source.id) };
    const saved = underRows([...record.remembered].filter((entry) => kept.has(entry[0]) || misread(entry)), kept, record.ids);
    return [source.id, { source, ...saved }];
  }));
  for (const position of plan.positions) {
    if (!position.lines.length || !included(position, choices)) continue;
    const assetId = assetIdOf(position) ?? found.get(position.ref);
    for (const { source, holding } of position.lines) {
      const saved = refs.get(source.id)!;
      saved.refs[position.ref] = [...new Set([...(saved.refs[position.ref] ?? []), ...security(holding)])];
      if (assetId) saved.ids[position.ref] = assetId;
      else delete saved.ids[position.ref];
    }
  }
  for (const [id, saved] of refs) withAside(saved, plan.recorded.get(id) ?? {}, misread);
  const replaced = replacedRefs(plan, choices);
  const cleared = [...plan.unread, ...plan.reassigned].flatMap(({ source, ...record }) => {
    const left = without(record, replaced, kept);
    return left ? [{ source, ...left }] : [];
  });
  return [...refs.values(), ...cleared];
}

/**
 * Each kept asset's recorded `fundRef` → its row's, which later imports read it by, and its ID: an
 * asset ID can match a row to the snapshot's asset under an earlier one. Held-back assets are kept too.
 */
function keptRefs(plan: AccountPlan, choices: Choices) {
  const updated = new Set(plan.positions.filter((p) => p.lines.length && included(p, choices)).map((p) => p.ref));
  const kept = new Map<string, { ref: string; assetId: string }>();
  for (const p of plan.positions) {
    const keeps = p.existing && !updated.has(p.ref) && !removed(p, choices) && (p.lines.length || included(p, choices));
    if (keeps || (p.misread && p.existing)) for (const ref of [p.existing!.ref, p.ref]) kept.set(ref, { ref: p.ref, assetId: p.existing!.assetId });
  }
  return kept;
}

/** A record to save: `fundRef` → security identities, and → asset ID where it's known. */
interface SavedRecord {
  refs: Record<string, string[]>;
  ids: Record<string, string>;
  /** Set-aside refs, so a linked source's entry for the current asset can take their place on saving. */
  aside?: Set<string>;
}

/** Recorded holdings, a kept asset's under its row's `fundRef` with its ID, others with their recorded ID. */
function underRows(entries: [string, string[]][], kept: ReturnType<typeof keptRefs>, recorded: ReadonlyMap<string, string> = new Map()): SavedRecord {
  const saved: SavedRecord = { refs: {}, ids: {} };
  for (const [ref, security] of entries) {
    const to = kept.get(ref);
    const at = to?.ref ?? ref;
    saved.refs[at] = [...new Set([...(saved.refs[at] ?? []), ...security])];
    const id = to?.assetId ?? recorded.get(ref);
    if (id) saved.ids[at] = id;
  }
  return saved;
}

/** `saved` with the record's set-aside holdings that `keep` accepts, under a `fundRef` it doesn't use. */
function withAside(saved: SavedRecord, { ids, aside = new Map() }: Recorded, keep: (entry: [string, string[]]) => boolean = () => true) {
  for (const entry of aside) {
    const [ref, security] = entry;
    if (Object.keys(saved.refs).includes(ref) || !keep(entry)) continue;
    saved.refs[ref] = security;
    (saved.aside ??= new Set()).add(ref);
    const id = ids?.get(ref);
    if (id) saved.ids[ref] = id;
  }
  return saved;
}

/**
 * A record without the replaced `fundRef`s, a kept asset's under its row's, or undefined when it has
 * none of them. Its set-aside holdings stay.
 */
function without(record: ImportRecord, replaced: ReadonlySet<string>, kept: ReturnType<typeof keptRefs>) {
  const left = [...record.remembered].filter(([ref]) => !replaced.has(ref));
  return left.length < record.remembered.size ? withAside(underRows(left, kept, record.ids), record) : undefined;
}

/**
 * The records of folios, demat accounts and PRANs the statement doesn't list, to save without the
 * holdings whose units the import replaces or removes, like a left-out source's in `importedRefs`.
 * Only those it changes.
 */
export function unlistedRefs(plan: AccountPlan, choices: Choices) {
  const replaced = replacedRefs(plan, choices);
  const kept = keptRefs(plan, choices);
  return plan.unlisted.flatMap(({ keys, ...record }) => {
    const left = without(record, replaced, kept);
    return left ? [{ keys, refs: left.refs, ids: left.ids }] : [];
  });
}

/**
 * The `fundRef`s, as `unreadOf` matches them, of the holdings whose units the snapshot sets to the
 * statement's or removes. Those of a holding it keeps as it is never count.
 */
function replacedRefs(plan: AccountPlan, choices: Choices) {
  const { listed, kept } = composition(plan, choices);
  const listedIds = new Set([...listed.values()].map((l) => l.holding.assetId));
  const replaced = new Set<string>();
  const unchanged = new Set<string>();
  for (const position of plan.positions) {
    const refs = [position.ref, ...(position.existing ? [position.existing.ref] : [])];
    const same = position.existing && kept.has(position.existing.assetId) && !listedIds.has(position.existing.assetId);
    if (same) for (const ref of refs) unchanged.add(ref);
    else if (position.existing || listed.has(position.ref)) for (const ref of refs) replaced.add(ref);
  }
  for (const ref of unchanged) replaced.delete(ref);
  return replaced;
}

/** Whether the snapshot changes anything the account has on the statement's date. */
export const replacesSnapshot = (plan: AccountPlan) => plan.existing.date === plan.date;

/**
 * A price to save on the snapshot's date once it's saved, over the average cost Wealthfolio's save
 * writes there for a manual-priced asset (wealthfolio/wealthfolio#2331).
 */
export interface PriceToSave {
  ref: string;
  /** Undefined for an asset the save creates. */
  assetId?: string;
  name: string;
  price: string;
  currency: string;
  /** The statement's price, or the price a kept holding had. */
  from: "statement" | "earlier";
}

/**
 * The manual-priced holdings in the account's snapshot, and the price each should have on its date.
 * `listed` has the statement's price for each asset any account's import lists (`fundRef` → price):
 * one this account only keeps gets it too, since saving this snapshot writes its average cost over it.
 * A statement's price that isn't positive is never saved; a kept holding then gets the price it had.
 */
export function pricesToSave(plan: AccountPlan, choices: Choices, listed: ReadonlyMap<string, string> = new Map()): PriceToSave[] {
  const prices = new Map<string, PriceToSave>();
  for (const position of plan.positions) {
    if (!position.lines.length || !included(position, choices) || prices.has(position.ref)) continue;
    const price = pricedByHand(position) ? statementPrice(position) : undefined;
    if (price === undefined) continue;
    prices.set(position.ref, {
      ref: position.ref, assetId: position.existing?.assetId ?? position.asset?.assetId, name: position.name, price, currency: CURRENCY, from: "statement",
    });
  }
  for (const position of plan.positions) {
    const p = position.existing;
    if (!p || prices.has(position.ref) || removed(position, choices) || !(position.lines.length || included(position, choices))) continue;
    if (!keepsAverageCost(p)) continue;
    const statement = listed.get(position.ref);
    if (positive(statement)) {
      prices.set(position.ref, { ref: position.ref, assetId: p.assetId, name: position.name, price: statement!, currency: CURRENCY, from: "statement" });
    } else if (p.price) {
      prices.set(position.ref, { ref: position.ref, assetId: p.assetId, name: position.name, price: p.price.close, currency: p.price.currency, from: "earlier" });
    }
  }
  return [...prices.values()];
}

/** An account that tracks transactions, with its units of a holding on the statement's date. */
export interface CheckedAccount {
  id: string;
  name: string;
  /** Undefined when its history needs Wealthfolio's portfolio engine. */
  units: Dec | undefined;
}

/** A holding's units on the statement against those of the accounts that track transactions. */
export interface UnitCheck {
  /** The Wealthfolio asset's ID, or `fundRef` of a choice whose identity couldn't be resolved. */
  ref: string;
  name: string;
  /** The statement's lines for the asset, printed zeros included. */
  lines: Line[];
  /** Lines that may have been misread and may be this asset: its units on the statement are unknown. */
  misread?: Line[];
  /** Summed over its lines, without any misread ones. */
  statement: Dec;
  /** Accounts with posted activities for the asset on or before the statement's date. */
  accounts: CheckedAccount[];
  /** Summed over its accounts; undefined when one can't be counted or there are none. */
  held: Dec | undefined;
  /** Why it needs review, whichever way the user confirms its accounts. */
  problem?: string;
}

export interface CheckInput {
  /** Undefined leaves the holding out. */
  asset(holding: StatementHolding): ChosenAsset | undefined;
  /** Accounts that track transactions, NOT_SET included, whose activities Wealthfolio shows. */
  accounts: { id: string; name: string }[];
  /** Wealthfolio's activities, or why they couldn't be read. */
  activities: ActivityDetails[] | { error: string };
  /**
   * Asset ID → `fundRef` of the asset's symbol and exchange in Wealthfolio, or why its profile
   * couldn't be read, for the assets of `activities`. Needed for choices without an asset ID.
   */
  identities?: ReadonlyMap<string, string | { error: string }>;
  /** Wealthfolio's timezone setting, from `engineTimeZone`: each activity counts on its `localDay` there. */
  timeZone: string;
}

/**
 * Each confirmed holding's units on the statement against what its accounts that track transactions
 * add up to on the statement's date. An asset's lines are summed once however many folios, demat
 * accounts or PRANs list it, and its accounts once however many of those they share. Only reads.
 */
export function checkUnits(holdings: Holdings, input: CheckInput): UnitCheck[] {
  const { activities, identities = new Map(), timeZone } = input;
  const until = (d: string) => d <= holdings.date;
  const accounts = new Set(input.accounts.map((a) => a.id));
  const history = Array.isArray(activities)
    ? activities.filter((a) => a.status === "POSTED" && a.assetId && accounts.has(a.accountId) && until(localDay(a.date, timeZone)))
    : [];
  // Activities show an asset's display code, which the user can change, so a choice without an
  // asset ID goes by the symbol and exchange on the asset's profile.
  const identify = (asset: ChosenAsset): { ref: string; problem?: string } => {
    if (asset.assetId) return { ref: asset.assetId };
    const ref = fundRef(asset.symbol, asset.exchangeMic);
    const ids = new Set<string>();
    for (const a of history) {
      const identity = identities.get(a.assetId);
      if (identity === ref) ids.add(a.assetId);
      else if (typeof identity !== "string") {
        return { ref, problem: `Couldn't read a Wealthfolio asset's profile${identity ? `: ${identity.error}` : "."}` };
      }
    }
    if (ids.size > 1) return { ref, problem: "Several Wealthfolio assets have its symbol and exchange. Choose the existing asset for it under Holdings." };
    return { ref: ids.size ? [...ids][0] : ref };
  };
  const checks = new Map<string, UnitCheck>();
  for (const source of holdings.sources) {
    for (const holding of [...source.holdings, ...(source.zero ?? [])]) {
      const asset = input.asset(holding);
      if (!asset) continue;
      const { ref, problem } = identify(asset);
      const check = checks.get(ref) ?? { ref, name: holding.name, lines: [], statement: dec("0"), accounts: [], held: undefined };
      check.problem ??= problem;
      check.lines.push({ source, holding });
      check.statement = add(check.statement, dec(holding.units));
      checks.set(ref, check);
    }
  }
  // A misread line goes with its asset's check, and with the checks of lines that print one of its identifiers.
  for (const source of holdings.sources) {
    for (const holding of source.misread ?? []) {
      const ids = new Set(security(holding));
      const targets = new Set([...checks.values()].filter((c) => c.lines.some((l) => security(l.holding).some((id) => ids.has(id)))));
      const asset = input.asset(holding);
      if (asset) {
        const { ref, problem } = identify(asset);
        const check = checks.get(ref) ?? { ref, name: holding.name, lines: [], statement: dec("0"), accounts: [], held: undefined };
        check.problem ??= problem;
        checks.set(ref, check);
        targets.add(check);
      }
      for (const check of targets) (check.misread ??= []).push({ source, holding });
    }
  }
  return [...checks.values()].map((check) => {
    if (!Array.isArray(activities)) return { ...check, problem: `Couldn't read Wealthfolio's activities: ${activities.error}` };
    if (check.problem) return check;
    const rows = history.filter((a) => a.assetId === check.ref);
    check.accounts = input.accounts
      .filter((account) => rows.some((a) => a.accountId === account.id))
      .map(({ id, name }) => ({ id, name, units: countUnits(rows.filter((a) => a.accountId === id), until, timeZone) }));
    const unknown = check.accounts.filter((a) => a.units === undefined);
    if (!check.accounts.length) {
      check.problem = `No account that tracks transactions has posted activities for it on or before ${longDate(holdings.date)}.`;
    } else if (unknown.length) {
      check.problem = `A split or option expiry in ${names(unknown)} needs Wealthfolio's portfolio engine to count its units.`;
    } else {
      check.held = check.accounts.reduce((total, a) => add(total, a.units!), dec("0"));
    }
    return check;
  }).map((check) => {
    if (!check.misread) return check;
    const misread = `${misreadIn(check.misread)}, so its units on the statement are unknown. ${checkPdf(check.misread)}`;
    return { ...check, problem: check.problem ? `${misread} ${check.problem}` : misread };
  });
}

export type UnitStatus = "match" | "differ" | "review";

/** Whether the accounts compared hold the statement's units of a holding, or can't be compared (`problem`). */
export const unitStatus = (check: UnitCheck): UnitStatus => (check.problem ? "review" : sameUnits(check) ? "match" : "differ");

// Wealthfolio's `BondSpec` (asset metadata `bond`) knows these coupon frequencies; its pricer
// takes any other as semi-annual, so the rest stay only in the printed details.
const FREQUENCIES: [RegExp, string][] = [
  [/^(half[- ]?yearly|semi[-_ ]?annual(ly)?|bi[- ]?annual(ly)?|twice (a year|per year|yearly))$/i, "SEMI_ANNUAL"],
  [/^(quarterly|once (a|per) quarter)$/i, "QUARTERLY"],
  [/^(once (a|per) year|annual(ly)?|yearly)$/i, "ANNUAL"],
];

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * The asset's metadata with the holding's printed details: as printed under `casStatement`, and
 * for a bond asset, any `bond` fields Wealthfolio doesn't have yet.
 * Undefined when nothing changes.
 */
export function assetDetails(holding: StatementHolding, metadata: unknown, instrumentType: string | null | undefined) {
  if (!holding.details) return undefined;
  const before = record(metadata);
  const next: Record<string, unknown> = { ...before, casStatement: { ...record(before.casStatement), ...holding.details } };
  if (holding.kind === "bond" && instrumentType === "BOND") {
    const d = holding.details;
    const spec: Record<string, unknown> = {};
    if (d.isin) spec.isin = d.isin;
    try {
      if (d.maturityDate) {
        const day = statementDay(d.maturityDate);
        if (new Date(day).toJSON()?.slice(0, 10) === day) spec.maturityDate = day;
      }
    } catch {
      // Left in the printed details only.
    }
    if (d.couponRate && /^\d+(\.\d+)?$/.test(d.couponRate)) spec.couponRate = Number(format(div(dec(d.couponRate), dec("100"), 10)));
    const frequency = FREQUENCIES.find(([pattern]) => pattern.test(d.couponFrequency?.trim() ?? ""));
    if (frequency) spec.couponFrequency = frequency[1];
    if (positive(d.faceValue)) spec.faceValue = Number(d.faceValue);
    // Wealthfolio's or the user's own values win; it writes unknown ones as null.
    const bond = record(before.bond);
    const missing = Object.entries(spec).filter(([key]) => bond[key] == null);
    if (missing.length) next.bond = { ...bond, ...Object.fromEntries(missing) };
  }
  return JSON.stringify(next) === JSON.stringify(before) ? undefined : next;
}
