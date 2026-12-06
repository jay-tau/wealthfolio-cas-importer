import type { AddonContext } from "@wealthfolio/addon-sdk";
import { Badge, Button, type ButtonProps, Collapsible, CollapsibleContent, CollapsibleTrigger } from "@wealthfolio/ui";
import { Fragment, type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { fundRef } from "../../cas/plan";
import type { ChosenFund } from "../../lib/choices";
import { DEFAULT_SOURCE, listingName, priceSource, ticker, unnamed, YAHOO } from "../../lib/fund-label";
import { differs, fundName, type PlanAndOption, planAndOption } from "../../lib/fund-name";
import { instrumentType } from "../../lib/instrument-type";
import { exchangeOf } from "../../lib/review-format";
import { type FundItem, otherCurrency } from "../fund-choices";

/**
 * A button whose label wraps instead of running past a narrow window: Wealthfolio's Button keeps
 * its label on one line at a fixed height.
 */
export function WrapButton({ className = "", style, ...props }: ButtonProps) {
  return (
    <Button
      {...props}
      className={`whitespace-normal text-start py-1.5 ${className}`}
      // Wealthfolio's Button doesn't shrink; this one does, to the width it's given, so its label wraps.
      style={{ height: "auto", minHeight: "var(--control-size)", maxWidth: "100%", flexShrink: 1, ...style }}
    />
  );
}

/**
 * A link-styled button's classes. Below 1,024 px Wealthfolio's Button is at least 44 px tall, which
 * puts a link in a line of text on a tall line of its own once the line wraps. In a line of text it
 * keeps the line's height instead: `cn` lets `max-lg:min-h-0` replace `max-lg:min-h-11` (WCAG 2.5.8
 * sets no minimum size for a target in a sentence, or for one with room around it, as Change answer
 * beside its line has), and `border-0` drops the Button's transparent border, which made the line
 * 2 px taller. It stays 44 px tall on a touch screen, where Wealthfolio's `pointer-coarse:min-h-11`
 * comes later in its CSS and wins. `alone`: not in a line of text, so it keeps Wealthfolio's 44 px
 * wherever Wealthfolio's buttons have them.
 */
const linkClasses = (alone: boolean) => `h-auto p-0 whitespace-normal text-start${alone ? "" : " max-lg:min-h-0 border-0"}`;

/**
 * A link-styled button for Change, Add cost and the like, which can sit in a line of text; `alone`
 * for one on its own or among buttons, such as Use another file.
 */
export function LinkButton({ className = "", alone = false, ...props }: ButtonProps & { alone?: boolean }) {
  return <Button variant="link" size="sm" {...props} className={`${linkClasses(alone)} ${className}`} />;
}

/** Badges for a plan and option, with a space before each; one that differs from the statement's warns. */
export function PlanBadges({ own, statement }: { own: PlanAndOption; statement?: PlanAndOption }) {
  return (["plan", "option"] as const).map((field) => {
    const value = own[field];
    if (!value) return null;
    return (
      <Fragment key={field}>
        {" "}
        <Badge className="min-w-fit" variant={differs(own, statement, field) ? "warning-subtle" : "secondary"}>
          {value}
        </Badge>
      </Fragment>
    );
  });
}

/** A currency badge, with a space before it, for an asset quoted in anything but rupees. */
export function CurrencyBadge({ fund }: { fund: Pick<ChosenFund, "quoteCcy"> }) {
  if (!otherCurrency(fund.quoteCcy)) return null;
  return (
    <>
      {" "}
      <Badge className="min-w-fit" variant="warning-subtle">
        {fund.quoteCcy}
      </Badge>
    </>
  );
}

const words = (p: PlanAndOption) => [p.plan, p.option].filter(Boolean).join(" · ");

/**
 * Whether a result's plan and option match the statement's, in words: "Plan and option match your
 * statement", "Different plan: your statement says Direct". Undefined for a share, bond or NPS
 * scheme, and for a fund whose statement name gives neither.
 */
export function matchWords(fund: ChosenFund, statement: PlanAndOption | undefined) {
  if (!statement || (!statement.plan && !statement.option)) return undefined;
  const name = listingName(fund);
  if (!name) return { warn: true, text: "Plan and option unknown" };
  const own = planAndOption(name);
  const fields = (["plan", "option"] as const).filter((field) => statement[field]);
  const different = fields.filter((field) => differs(own, statement, field));
  if (different.length) {
    return { warn: true, text: different.map((field) => `Different ${field}: your statement says ${statement[field]}`).join(". ") };
  }
  const same = fields.filter((field) => own[field] === statement[field]);
  const missing = fields.filter((field) => !own[field]);
  const noun = (list: readonly string[]) => (list.length === 2 ? "Plan and option" : list[0] === "plan" ? "Plan" : "Option");
  if (!missing.length) return { warn: false, text: `${noun(same)} ${same.length === 2 ? "match" : "matches"} your statement` };
  const unread = `its name gives no ${missing.join(" or ")}`;
  return { warn: false, text: same.length ? `${noun(same)} ${same.length === 2 ? "match" : "matches"} your statement; ${unread}` : `Its name gives no ${missing.join(" or ")}` };
}

/**
 * A row's warning when the chosen fund's plan or option isn't the statement's, a deliberate choice:
 * "Statement: Regular · IDCW. Chosen: Direct · IDCW. Different plan." Undefined when they don't differ.
 */
export function planConflict(fund: ChosenFund, statement: PlanAndOption | undefined) {
  if (!statement || fund.statementPrices) return undefined;
  const name = listingName(fund);
  if (!name) return "Chosen listing's plan and option are unknown.";
  const own = planAndOption(name);
  const different = (["plan", "option"] as const).filter((field) => differs(own, statement, field));
  if (!different.length) return undefined;
  return `Statement: ${words(statement)}. Chosen: ${words(own)}. Different ${different.join(" and ")}.`;
}

/** A share listed on an Indian exchange: its results and rows go by the exchange. */
export const shareExchange = (item: Pick<FundItem, "noun">, fund: Pick<ChosenFund, "exchangeMic">) =>
  item.noun === "share" ? exchangeOf(fund.exchangeMic) : undefined;

/** The provider a fund is priced from, by the name Wealthfolio's settings give it. */
export const providerName = (fund: ChosenFund) => (fund.providerId?.trim() ? priceSource({ providerId: fund.providerId }) : undefined);

/**
 * Where a ready row's prices come from: "Prices from AMFI", "Prices from NSE on Yahoo Finance",
 * "Prices from Wealthfolio's default source", "Prices from the statement". `manual` is the saved
 * asset's pricing mode, when known.
 */
export function pricesFrom(item: Pick<FundItem, "noun">, fund: ChosenFund, manual = fund.manual) {
  if (fund.statementPrices && manual !== false) return "Prices from the statement";
  if (manual) return "Prices entered by hand";
  const provider = fund.defaultSource ? DEFAULT_SOURCE : providerName(fund);
  if (!provider) return "Price source unknown";
  const exchange = shareExchange(item, fund);
  return exchange ? `Prices from ${exchange.short} on ${provider}` : `Prices from ${provider}`;
}

/**
 * Whether a chosen fund's name is the statement's, as `fundName` shortens both, whatever their
 * case: otherwise its row also gives the statement's name.
 */
export const sameName = (chosen: string | undefined, printed: string) =>
  !!chosen && fundName(chosen).toUpperCase() === fundName(printed).toUpperCase();

/** The name a holding goes by on the Review screen: its chosen listing's, else the statement's. */
export function shownName(item: FundItem, fund?: ChosenFund) {
  const listed = fund && !fund.statementPrices ? listingName(fund) : undefined;
  const name = listed ?? item.name;
  return item.noun === "fund" ? fundName(name) || name : name;
}

/** The result's name for a choice: its listing name, or what an unnamed listing is called. */
export const resultName = (fund: ChosenFund) => listingName(fund) ?? unnamed(fund);

/** "Unnamed Yahoo listing" without its ticker, which its line under the name gives. */
const unnamedKind = (fund: ChosenFund) => (fund.providerId === YAHOO ? "Unnamed Yahoo listing" : "Unnamed listing");

/**
 * A search result as a choice: its name, or its exchange for a share, with its plan and option
 * badges and currency; under that its provider and ticker, whether it's a saved asset or a new
 * listing when `saved` says, and whether its plan and option match.
 */
export function ResultLabel({ item, fund, statement, saved }: {
  item: FundItem;
  fund: ChosenFund;
  statement?: PlanAndOption;
  /** Among results that include AMFI's new listing and a saved asset: whether this one is saved, so using it reuses it, or new, so using it adds an asset. */
  saved?: boolean;
}) {
  const exchange = shareExchange(item, fund);
  const name = listingName(fund);
  const currency = otherCurrency(fund.quoteCcy);
  const match = item.noun === "fund" ? matchWords(fund, statement) : undefined;
  const source = fund.statementPrices ? "the statement's prices" : priceSource(fund);
  const detail = [exchange ? (name ?? unnamedKind(fund)) : undefined, source, ticker(fund), !name && item.noun === "fund" ? "plan and option unknown" : undefined]
    .filter(Boolean)
    .join(" · ");
  return (
    <span className="grid gap-0.5">
      <span>
        <span className="font-medium">{exchange ? exchange.long : (name ?? unnamedKind(fund))}</span>
        {!exchange && name && statement && item.noun === "fund" && <PlanBadges own={planAndOption(name)} statement={statement} />}
        <CurrencyBadge fund={fund} />
      </span>
      {/* Spaces keep the lines apart in a radio's name, whatever the CSS. */}{" "}
      <span className="text-muted-foreground text-sm" style={{ overflowWrap: "anywhere" }}>
        {detail}
      </span>{" "}
      {saved !== undefined && (
        <>
          <span className="text-muted-foreground text-sm">
            {saved ? "Saved in Wealthfolio: using it reuses this asset" : "New listing: using it adds an asset"}
          </span>{" "}
        </>
      )}
      {match && match.text !== "Plan and option unknown" && (
        <span className={match.warn ? "text-warning text-sm" : "text-muted-foreground text-sm"}>{match.text}</span>
      )}
      {currency && (
        <>
          {" "}
          <span className="text-warning text-sm">{currency}</span>
        </>
      )}
    </span>
  );
}

/**
 * A disclosure: a link-styled button that shows or hides what it controls, keeping the focus on
 * itself. Controlled, so the Review screen can open it to reveal an edit inside.
 */
export function Disclosure({
  label,
  open,
  onOpenChange,
  children,
  ariaLabel,
  id,
  alone = false,
}: {
  label: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  ariaLabel?: string;
  id?: string;
  /** Not in a line of text, as for LinkButton. */
  alone?: boolean;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="contents">
      <CollapsibleTrigger
        id={id}
        aria-label={ariaLabel}
        render={<Button variant="link" size="sm" className={linkClasses(alone)} />}
      >
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="basis-full">{children}</CollapsibleContent>
    </Collapsible>
  );
}

/** The asset whose settings a choice's price label reads: its own, or the one a units check found for it. */
export const labelAssetId = (fund: ChosenFund | undefined) =>
  fund?.assetId || (fund?.providerId?.trim() === YAHOO && !fund.statementPrices ? fund.priceAssetId : undefined);

/**
 * What a remembered Yahoo Finance choice's row says when no asset confirms where it's priced from:
 * "Yahoo Finance listing", "NSE listing on Yahoo Finance". Wealthfolio can save such a listing priced
 * from its default source, so the row doesn't say Yahoo Finance prices it.
 */
function yahooListing(item: Pick<FundItem, "noun">, fund: ChosenFund) {
  const exchange = shareExchange(item, fund);
  return exchange ? `${exchange.short} listing on Yahoo Finance` : "Yahoo Finance listing";
}

/**
 * Where a confirmed fund's prices come from now: an existing asset keeps its pricing mode and
 * preferred provider, even when it was first chosen to use statement prices. One priced from market
 * data with no preferred provider is priced from Wealthfolio's default source, whatever provider a
 * remembered choice names. A choice made from a new listing goes by the asset a units check found
 * for it, while that asset keeps the choice's symbol, exchange and type. Read again after a Change
 * panel for this asset closes. Undefined until first read. `remembered`: the choice was made before
 * this review, so a Yahoo Finance one whose asset can't be confirmed is only called a listing.
 */
export function usePricesFrom(ctx: AddonContext, item: Pick<FundItem, "noun">, fund: ChosenFund, changingAssetId?: string, remembered = false) {
  // The units check's asset is only for this label: the choice has no asset ID to import with.
  const fromListing = !fund.assetId;
  const id = labelAssetId(fund);
  const changing = !!id && id === changingAssetId;
  const [read, setRead] = useState<{
    id: string;
    source?: Pick<ChosenFund, "manual" | "providerId" | "exchangeMic" | "defaultSource">;
    /** The asset's symbol, exchange and type, as `fundsIn` compares them. */
    listing?: { ref: string; type: string };
  }>();
  useEffect(() => {
    if (!id || changing) return;
    let current = true;
    ctx.api.assets.getProfile(id).then(
      (asset) => {
        const mode = (asset as typeof asset & { pricingMode?: string | null }).pricingMode ?? asset.quoteMode;
        const preferred = asset.providerConfig?.preferred_provider;
        const manual = mode === "MANUAL" ? true : mode === "MARKET" ? false : undefined;
        const providerId = typeof preferred === "string" && preferred.trim() ? preferred.trim() : undefined;
        if (current) setRead({ id, source: {
          manual,
          providerId,
          defaultSource: providerId ? false : manual === false ? true : undefined,
          exchangeMic: asset.instrumentExchangeMic ?? undefined,
        }, listing: {
          ref: fundRef(asset.instrumentSymbol ?? "", asset.instrumentExchangeMic),
          type: asset.instrumentType ? instrumentType(asset.instrumentType) : "",
        } });
      },
      () => {
        if (current) setRead({ id });
      },
    );
    return () => {
      current = false;
    };
  }, [id, changing]);
  const unconfirmed = () =>
    remembered && fromListing && fund.providerId?.trim() === YAHOO && !fund.statementPrices ? yahooListing(item, fund) : pricesFrom(item, fund);
  if (!id) return unconfirmed();
  if (read?.id !== id) return undefined;
  if (fromListing) {
    const { source, listing } = read;
    const same = !!listing && listing.ref === fundRef(fund.symbol, fund.exchangeMic) && !!listing.type && listing.type === instrumentType(fund.instrumentType);
    if (!same || (source?.manual === undefined && !source?.providerId)) return unconfirmed();
  }
  return pricesFrom(item, {
    ...fund, ...read.source,
    manual: read.source?.manual ?? fund.manual,
    providerId: read.source?.providerId ?? (fund.statementPrices ? undefined : fund.providerId),
    defaultSource: read.source?.defaultSource ?? fund.defaultSource,
  });
}

/** Tailwind's `sm` breakpoint, 40rem: below it, tables become stacked lists. */
const SM = "(min-width: 40rem)";
const subscribe = (onChange: () => void) => {
  const query = window.matchMedia(SM);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
/** Whether the frame is at least `sm` wide. The add-on's frame is its own viewport. */
export const useWide = () => useSyncExternalStore(subscribe, () => window.matchMedia(SM).matches, () => true);
