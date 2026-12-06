import type { Account, AddonContext, AddonRouteLocation } from "@wealthfolio/addon-sdk";
import { Page, PageContent, PageHeader } from "@wealthfolio/ui";
import { useMemo, useRef, useState } from "react";
import { type Holdings, readHoldings } from "../cas/holdings";
import { withoutClosed, withReadableNames } from "../cas/mapping";
import { CasError } from "../cas/parser";
import { type CasData, isDepository, type Statement } from "../cas/types";
import type { Ignored } from "../components/account-choices";
import { AmfiBanner, useAmfiCheck } from "../components/amfi-banner";
import { type FundChoice, fundsOf } from "../components/fund-choices";
import { NOT_FOR_FUNDS } from "../components/review/save-to-detailed";
import { StatementForm } from "../components/statement-form";
import { accountLabels } from "../lib/account-labels";
import {
  bankKey, folioKey, forgetFund, formerFolioKeys, investorKey, LEFT_OUT, NO_BANK, panKey, readFund, type Renamed, saveFund, savePriceAsset, settleRenamed, sourceKey,
} from "../lib/choices";
import { focusDropped } from "../lib/focus";
import { DetailedImport } from "./detailed-import";
import { HoldingsImport, holdingItems } from "./holdings-import";

/**
 * Up to 1,024 px wide, Wealthfolio's CSS gives every `.flex` and `.grid` `overflow-x: hidden` outside any
 * layer, so it beats utility classes. Each then cuts what reaches past its sides, and, as that makes it
 * scroll, past its top and bottom: a control's focus ring, 4 px outside it, and a checkbox's or radio's
 * touch area, with negative insets of 12 px sideways and 8 px vertically. On this page they reach past
 * instead, as on Wealthfolio's own form rows and settings lists. A box with an overflow of its own
 * keeps it, and each keeps its scrolling box's zero automatic minimum size; explicit size utilities
 * still win. The page clips its sides so its content can't make the frame scroll sideways. It clips
 * its top and bottom too: with `overflow-x: clip` alone, Wealthfolio's Linux desktop app (WebKitGTK
 * 2.54.2) showed black bands across the Review screen's bottom bar after a statement was read (#344).
 */
const UNCLIPPED = `@media (max-width: 1024px) {
  [data-cas-importer] :is(.flex, .grid):not([class*="overflow"]) {
    overflow-x: visible;
  }
  @layer base {
    [data-cas-importer] :is(.flex, .grid):not([class*="overflow"]) {
      min-width: 0;
      min-height: 0;
    }
  }
}`;

/** Remembered: a choice's storage key → account ID, `LEFT_OUT` or `NO_BANK`. */
type AccountChoices = Record<string, string>;

/** `location` is the route's, which Wealthfolio passes again each time it shows the page. */
export function ImportPage({ ctx, location }: { ctx: AddonContext; location?: AddonRouteLocation }) {
  const { api } = ctx;
  const amfi = useAmfiCheck(api, location);
  // As of the last read: Wealthfolio keeps this page loaded while the user changes accounts elsewhere.
  const [allAccounts, setAllAccounts] = useState<Account[] | null>(null);
  const accounts = allAccounts?.filter((a) => a.isActive && !a.isArchived) ?? null;
  const [statement, setStatement] = useState<Statement | null>(null);
  const [fileName, setFileName] = useState("");
  // Bumped by Use another file, which clears the chosen file.
  const [resets, setResets] = useState(0);
  // What the last review ended with, such as "Finished: nothing … was saved.", until another file
  // is chosen or read, so it isn't taken for what that attempt said.
  const [notice, setNotice] = useState("");
  // Summary and depository statements: their holdings, saved as snapshots.
  const [holdings, setHoldings] = useState<Holdings | null>(null);
  // Bumped on every read, so a review starts afresh.
  const [reads, setReads] = useState(0);
  const detailed = statement && !holdings ? (statement as CasData) : null;
  // Closed schemes need no account or fund, so the review leaves them out, and uses each scheme's
  // readable name.
  const data = useMemo(() => detailed && withoutClosed(withReadableNames(detailed)), [detailed]);
  const [remembered, setRemembered] = useState<AccountChoices | null>(null);
  // A detailed statement's folio choices also found under their fund houses' other names, by key.
  const renamed = useRef<Record<string, Renamed>>({});
  const [fundChoices, setFundChoices] = useState<Record<string, FundChoice | undefined>>({});
  // Storage requests can finish out of order; rereads must wait for these writes too.
  const choiceWrites = useRef(Promise.resolve());
  const [busy, setBusy] = useState<"" | "preview" | "import" | "check">("");

  // Remembered accounts that are hidden, archived or no longer listed are ignored, and their rows say why.
  const accountChoices: AccountChoices = Object.fromEntries(
    Object.entries(remembered ?? {}).filter(
      ([, id]) => id === LEFT_OUT || id === NO_BANK || accounts?.some((a) => a.id === id),
    ),
  );
  // How the review names each account: told apart from another account of the same name.
  const labels = allAccounts && accountLabels(allAccounts);
  const stateOf = (account: Account) => [!account.isActive && "hidden", account.isArchived && "archived"].filter(Boolean).join(" and ");
  const cardForFunds = (key: string, account: Account) => detailed && !key.startsWith("bank-") && account.accountType === "CREDIT_CARD";
  const unavailable: Record<string, Ignored> = Object.fromEntries(
    Object.entries(remembered ?? {}).flatMap(([key, id]) => {
      // Empty goes with the PAN or the statement.
      if (!allAccounts || !id || key in accountChoices) return [];
      const account = allAccounts.find((a) => a.id === id);
      if (!account) return [[key, {}]];
      return [[key, {
        ids: [account.id], name: labels?.get(account.id)?.text ?? account.name, state: stateOf(account),
        ...(cardForFunds(key, account) && { why: NOT_FOR_FUNDS }),
      }]];
    }),
  );
  // A folio's choices that differ under its fund house's names are ignored too, and the user chooses again.
  const choiceName = (key: string, value: string) => {
    if (value === LEFT_OUT) return "Don't import";
    if (value === NO_BANK) return "None";
    const account = allAccounts?.find((a) => a.id === value);
    if (!account) return "an account that's no longer available";
    const state = stateOf(account);
    const details = [
      state && `${state} in Wealthfolio`,
      cardForFunds(key, account) && "credit card that can't hold fund purchases",
    ].filter(Boolean);
    return `${labels?.get(account.id)?.text ?? account.name}${details.length ? ` (${details.join(", ")})` : ""}`;
  };
  for (const [key, { found }] of Object.entries(renamed.current)) {
    if (found) {
      const ids = found.flatMap(({ value }) => (allAccounts?.some((a) => a.id === value) ? [value] : []));
      unavailable[key] = { ids, under: found.map(({ name, value }) => ({ name, choice: choiceName(key, value) })) };
    }
  }
  // Where a choice was found under a fund house's former name, by key.
  const formerNames = Object.fromEntries(Object.entries(renamed.current).flatMap(([key, { from }]) => (from ? [[key, from]] : [])));

  const clear = () => {
    setStatement(null);
    setHoldings(null);
    setNotice("");
  };

  const read = async (full: Statement, name: string) => {
    await choiceWrites.current;
    let keys: string[];
    let fundKeys: string[];
    let held: Holdings | null = null;
    let folios: CasData["folios"] = [];
    const isDetailed = !isDepository(full) && full.cas_type === "DETAILED";
    if (isDetailed) {
      const next = withoutClosed(full);
      folios = next.folios;
      keys = [...new Set(next.folios.flatMap((f) => [folioKey(f), ...(f.PAN ? [panKey(f.PAN)] : []), ...formerFolioKeys(f).map((k) => k.key)]))];
      keys.push(...keys.map(bankKey));
      fundKeys = [...fundsOf(next).keys()];
    } else {
      try {
        held = readHoldings(full);
      } catch (e) {
        throw new CasError("parse", e instanceof Error ? e.message : "Couldn't prepare this statement's holdings.");
      }
      keys = [investorKey(held.investor), ...held.sources.map(sourceKey)];
      fundKeys = holdingItems(held).map((item) => item.key);
    }
    const choices: AccountChoices = {};
    const funds: Record<string, FundChoice> = {};
    const [loaded] = await Promise.all([
      // The host supports includeArchived; the SDK omits this argument.
      (api.accounts.getAll as (includeArchived: boolean) => Promise<Account[]>)(true).catch((e) => {
        throw new CasError("accounts", `Couldn't load the accounts: ${String(e)}`);
      }),
      ...keys.map(async (key) => {
        const id = await api.storage.get(key).catch((e) => {
          if (isDetailed) throw new CasError("accounts", `Couldn't read the remembered account choices: ${String(e)}`);
          return null;
        });
        if (id) choices[key] = id;
      }),
      ...fundKeys.map(async (key) => {
        // Beside a holdings import's asset priced from statements, which isn't for transactions, the
        // fund a detailed import confirmed; without one, the fund is searched for again.
        const fund = await readFund(api.storage, key, isDetailed);
        if (fund) funds[key] = { fund };
      }),
    ]);
    // A renamed fund house's folios go by its current name: their choices under other names move there.
    const settled = settleRenamed(folios, choices);
    setAllAccounts(loaded);
    setFundChoices(funds);
    setRemembered(settled.choices);
    renamed.current = settled.renamed;
    setHoldings(held);
    setStatement(full);
    setFileName(name);
    setReads((n) => n + 1);
    // What a check found before this statement isn't news about it.
    amfi.clear();
  };

  const chooseAccount = (key: string, id: string) => {
    // Once the folio's key has the choice, its copies under the fund house's other names go.
    const former = renamed.current[key]?.keys ?? [];
    setRemembered((choices) => ({ ...choices, [key]: id }));
    // Account creation can call the same render's onRemember again; each migration runs once.
    delete renamed.current[key];
    choiceWrites.current = choiceWrites.current
      .then(async () => {
        await (id ? api.storage.set(key, id) : api.storage.delete(key));
        for (const other of former) await api.storage.delete(other);
      })
      .catch(() => api.toast.error("Couldn't remember the account."));
  };

  // Leaving a fund out forgets it for every folio that shares the key; the left-out state isn't saved.
  // `detailed` keeps a detailed import's choice beside a holdings import's asset priced from
  // statements: its choices change only the fund kept for detailed imports.
  const chooseFund = (key: string, choice: FundChoice, detailed = false) => {
    setFundChoices((choices) => ({ ...choices, [key]: choice }));
    choiceWrites.current = choiceWrites.current
      .then(() => ("fund" in choice ? saveFund(api.storage, key, choice.fund, detailed) : forgetFund(api.storage, key, detailed)))
      .catch(() =>
        api.toast.error(
          "fund" in choice
            ? "Couldn't remember the fund."
            : "Couldn't forget the fund chosen before. It can come back the next time you read a statement.",
        ),
      );
  };

  // Accounts a save created join the ones read, so their remembered choices count.
  const created = (made: Account[]) => setAllAccounts((all) => all && [...all, ...made.filter((a) => !all.some((b) => b.id === a.id))]);

  const another = (said?: string) => {
    clear();
    setResets((n) => n + 1);
    setNotice(said ?? "");
    // Nor is what a check found during the review news about what it ended with.
    amfi.clear();
    // A focus moved while the form returns stays where the user put it.
    setTimeout(() => {
      if (focusDropped()) document.getElementById("cas-file")?.focus();
    });
  };

  const reviewing = statement && remembered && accounts ? (holdings ? "holdings" : data ? "detailed" : null) : null;

  return (
    <Page data-cas-importer="" style={{ overflow: "clip" }}>
      <style>{UNCLIPPED}</style>
      <PageHeader heading="CAS Importer (India)" />
      <PageContent>
        {/* A fieldset is as wide as its widest unbreakable content unless its minimum width is 0. */}
        <fieldset disabled={busy !== ""} className="min-w-0 space-y-6" style={{ minWidth: 0 }}>
          {!reviewing && <h2 className="text-xl font-semibold">Add your statement</h2>}
          {/* While a statement is reviewed, its Questions say what AMFI would change. */}
          {!reviewing && <AmfiBanner amfi={amfi} />}
          {notice && !reviewing && <p className="text-muted-foreground text-sm">{notice}</p>}
          <div hidden={!!reviewing}>
            <StatementForm ctx={ctx} onClear={clear} onRead={read} disabled={busy !== ""} fileRef={amfi.next} reset={resets} />
          </div>
          {reviewing === "holdings" && (
            <HoldingsImport
              key={reads}
              ctx={ctx}
              statement={statement!}
              holdings={holdings!}
              fileName={fileName}
              accounts={accounts!}
              allAccounts={allAccounts!}
              accountChoices={accountChoices}
              unavailable={unavailable}
              fundChoices={fundChoices}
              amfi={amfi}
              visit={location}
              busy={busy}
              setBusy={setBusy}
              onRemember={({ accounts: picked, funds }) => {
                for (const [key, value] of picked) chooseAccount(key, value);
                for (const [key, choice] of funds) chooseFund(key, choice);
              }}
              onCreated={created}
              onAnother={another}
            />
          )}
          {reviewing === "detailed" && (
            <DetailedImport
              key={reads}
              ctx={ctx}
              statement={detailed!}
              data={data!}
              fileName={fileName}
              accounts={accounts!}
              allAccounts={allAccounts!}
              accountChoices={accountChoices}
              unavailable={unavailable}
              fundChoices={fundChoices}
              amfi={amfi}
              visit={location}
              busy={busy}
              setBusy={setBusy}
              formerNames={formerNames}
              onRemember={({ accounts: picked, funds }) => {
                for (const [key, value] of picked) chooseAccount(key, value);
                // A choice found only under a fund house's other name goes under the folio's key.
                for (const key of Object.keys(renamed.current)) {
                  if (remembered?.[key] && !picked.some(([k]) => k === key)) chooseAccount(key, remembered[key]);
                }
                for (const [key, choice] of funds) chooseFund(key, choice, true);
              }}
              onPriceAssets={(funds) => {
                for (const [key, fund] of funds) {
                  choiceWrites.current = choiceWrites.current
                    .then(() => savePriceAsset(api.storage, key, fund))
                    .catch(() => api.toast.error("Couldn't remember the fund's price source."));
                }
              }}
              onCreated={created}
              onAnother={another}
            />
          )}
        </fieldset>
      </PageContent>
    </Page>
  );
}
