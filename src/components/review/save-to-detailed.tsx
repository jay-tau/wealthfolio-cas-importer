import type { Account } from "@wealthfolio/addon-sdk";
import { Label } from "@wealthfolio/ui";
import type { ReactNode } from "react";
import type { CasFolio } from "../../cas/types";
import { bankKey, folioKey, fundKey, LEFT_OUT, NO_BANK } from "../../lib/choices";
import type { AccountLabel } from "../../lib/account-labels";
import { list } from "../../lib/asks";
import { isProposed } from "../../lib/new-accounts";
import { plural } from "../../lib/plural";
import { AccountSelect, ChooseAgain, described, type Ignored, newLabel, NumberedNote, numbers, type Proposed, RememberedNote } from "../account-choices";
import { Disclosure } from "./parts";

/**
 * One investor's funds, by PAN, or one folio whose printed entries have no PAN or disagree on it.
 */
export interface FundsBox {
  /** The PAN's key, or the folio's for a folio that goes by itself: its account choice's storage key. */
  key: string;
  /** The investor's name, PAN if unnamed, or the folio label when PANs disagree. */
  name: string;
  /** The optional suffix for its new account name, such as "PAN ending 234F". */
  who: string;
  /**
   * Its heading: "A. Investor's funds", "Fictiva Mutual Fund folio 123 (no PAN printed)", "Bandhan
   * Mutual Fund and IDFC Mutual Fund folio 123 (no PAN printed)", "Bandhan Mutual Fund and IDFC Mutual
   * Fund folio 123 (different PANs printed)".
   */
  title: string;
  folios: CasFolio[];
  /** A PAN's box; a folio that goes by itself has no folios of its own to send elsewhere. */
  pan: boolean;
  /** A folio printed under both names of a renamed fund house with different PANs. */
  differentPans: boolean;
}

const NOT_TRANSACTIONS = "tracks holdings. Transactions imported there wouldn't change its holdings";
const NOT_TRANSFERS = "tracks holdings. Transfers imported there wouldn't change its cash";
/** Why a remembered credit card isn't the funds' account: Wealthfolio refuses purchases, sales and dividends there. */
export const NOT_FOR_FUNDS = "is a credit card. Credit cards can't hold fund purchases";
export const NO_TRANSFERS = "None: don't add bank transfers";
/** What a bank account is for, tied to its select. */
export const BANK_HINT = "Purchases transfer from this account; sales and cash dividends transfer back to it.";
/** Under a bank choice that's also the funds' account, read with its select last. */
export const BANK_CONFLICT =
  "This is also the account for the funds, and cash can't move from an account to itself. Choose another account, or None.";

/** "Fictiva Mutual Fund folio 91234567 / 12" */
export const folioName = (folio: CasFolio) => `${folio.amc} folio ${folio.folio}`;
/**
 * The entries of a folio whose choices share a key, by each fund house name printed for them, once,
 * as first printed: "Bandhan Mutual Fund and IDFC Mutual Fund folio 123". One entry's is `folioName`'s.
 */
export const foliosName = (folios: readonly CasFolio[]) => {
  const names = new Map<string, string>();
  for (const { amc } of folios) {
    const spelled = amc.trim().replace(/\s+/g, " ").toLowerCase();
    if (!names.has(spelled)) names.set(spelled, amc);
  }
  return `${list([...names.values()])} folio ${folios[0].folio}`;
};

/** A folio's choices, with its entries that share them: one per name a renamed fund house's folio is printed under. */
export interface FolioChoice {
  /** The choices' storage key. */
  key: string;
  folios: CasFolio[];
  /** `foliosName`'s. */
  name: string;
  /** How many funds its entries print, each once, whatever names or sections they're printed under. */
  funds: number;
}
/**
 * Folios in printed order, combining entries that share a folio key, whatever PAN each prints: their
 * choices are one, so they go in one box.
 */
export function folioChoices(folios: readonly CasFolio[]): FolioChoice[] {
  const groups = new Map<string, CasFolio[]>();
  for (const folio of folios) {
    const key = folioKey(folio);
    const group = groups.get(key);
    if (group) group.push(folio);
    else groups.set(key, [folio]);
  }
  return [...groups].map(([key, folios]) => ({
    key, folios, name: foliosName(folios), funds: new Set(folios.flatMap((f) => f.schemes.map(fundKey))).size,
  }));
}

/**
 * Where a detailed statement's transactions go: each PAN with folios assigned to it has a box with the
 * account for its funds and the bank account for their purchases and payouts, and under Save part of
 * it to another account, each folio's own account and bank account, once for a folio printed under
 * both names of a renamed fund house. A folio without a PAN has a box of its own, and so does one
 * printed under both names with different PANs; with a PAN under only one name, the folio goes in
 * that PAN's box. Each funds' select offers a new account of its own, created when the transactions
 * are imported, and no credit card; bank accounts are existing ones. Each select's id is its choice's
 * storage key. `checks` gives the bank matches shown right under the bank choice that set them.
 */
export function SaveToDetailed({
  boxes,
  targets,
  funds,
  labels,
  proposed,
  newLine,
  values,
  ignored,
  formerNames = {},
  conflicts,
  remembered,
  open,
  onOpen,
  onChange,
  checks,
  partId,
}: {
  boxes: FundsBox[];
  /** Accounts transactions can go to today, for the bank selects: active, unarchived, tracking transactions. */
  targets: Account[];
  /** Accounts the funds can go to, for the funds' selects: `targets` without credit cards. */
  funds: Account[];
  /** How the screen names each account: an account another one shares its name with is told apart. */
  labels: ReadonlyMap<string, AccountLabel>;
  /** The new account each funds' select offers, by key, until it's created. */
  proposed: (key: string) => Proposed | undefined;
  /** What's under a select that shows its new account, by key, with what the account is for. */
  newLine: (key: string, label: string) => ReactNode;
  /** Each key's choice as its select shows it: an account ID, a proposed account's, `LEFT_OUT`, `NO_BANK`, "" for Same as above or None, null for none yet. */
  values: Record<string, string | null>;
  /** Remembered choices that are ignored, by key. */
  ignored: Record<string, Ignored>;
  /** Remembered choices found under a former name of their fund house: key → that name. */
  formerNames?: Record<string, string>;
  /** Bank choices that are also the funds' account, by key. */
  conflicts: ReadonlySet<string>;
  /** Boxes whose funds' account is the one chosen last time, by key. */
  remembered: ReadonlySet<string>;
  /** Which boxes' Save part of it to another account is open, by key. */
  open: Record<string, boolean>;
  onOpen: (key: string, open: boolean) => void;
  onChange: (key: string, value: string) => void;
  checks: (bankChoiceKey: string) => ReactNode;
  partId: string;
}) {
  const nameOf = (key: string, accounts: Account[]) => {
    const id = values[key];
    const account = proposed(key);
    if (isProposed(id)) return account && newLabel(account);
    return accounts.some((a) => a.id === id) ? labels.get(id!)?.text : undefined;
  };
  const isNew = (key: string) => isProposed(values[key]) && values[key] === proposed(key)?.id;
  const heading = (
    <h3 id={`${partId}-heading`} className="text-muted-foreground text-sm font-semibold uppercase tracking-wide">
      Save to
    </h3>
  );
  const chosenBefore = (key: string, mode: string, prefix: string) => {
    const again = `${prefix}-again`;
    const former = formerNames[key] ? `${prefix}-former` : undefined;
    return {
      ids: [ignored[key] ? again : undefined, former],
      lines: (
        <>
          <ChooseAgain id={again} ignored={ignored[key]} mode={mode} />
          {former && <p id={former} className="text-muted-foreground w-full text-sm">Chosen before, when this fund house was {formerNames[key]}.</p>}
        </>
      ),
    };
  };
  // What numbers the accounts the screen names, read with each select whose list numbers one.
  const noteId = `${partId}-numbered`;
  const fundsDescribedBy = numbers(funds, labels) ? noteId : undefined;
  const bankDescribedBy = numbers(targets, labels) ? noteId : undefined;
  /** A bank choice, whose select is described by its hint, any numbered-accounts note and Chosen before lines, then its conflict. */
  const bankChoice = (key: string, prefix: string, label: ReactNode, select: (choice: { describedBy?: string; invalid: boolean }) => ReactNode) => {
    const hint = `${prefix}-hint`;
    const before = chosenBefore(key, NOT_TRANSFERS, prefix);
    const conflict = conflicts.has(key) ? `${prefix}-conflict` : undefined;
    return (
      <div className="grid gap-1">
        <div className="flex flex-wrap items-center gap-3">
          <Label htmlFor={key} className="font-normal">
            {label}
          </Label>
          {select({ describedBy: described(hint, bankDescribedBy, ...before.ids, conflict), invalid: !!conflict })}
        </div>
        {before.lines}
        {conflict && (
          <p id={conflict} className="text-destructive w-full text-sm">
            {BANK_CONFLICT}
          </p>
        )}
        <p id={hint} className="text-muted-foreground text-xs">
          {BANK_HINT}
        </p>
        {checks(key)}
      </div>
    );
  };
  return (
    <section aria-labelledby={`${partId}-heading`} className="grid gap-3">
      {heading}
      <NumberedNote id={noteId} accounts={targets} named={Object.values(ignored).flatMap((i) => i.ids ?? [])} labels={labels} />
      {boxes.map((box, index) => {
        const account = values[box.key] === LEFT_OUT ? "Don't import" : nameOf(box.key, funds);
        const bank = values[bankKey(box.key)];
        const bankName = bank === "" || bank === NO_BANK ? "None" : nameOf(bankKey(box.key), targets);
        // Ids of the lines under each select go by its place on the screen.
        const boxPrefix = `${partId}-${index}`;
        const rememberedId = `${boxPrefix}-remembered`;
        const before = chosenBefore(box.key, NOT_TRANSACTIONS, boxPrefix);
        return (
          <div key={box.key} role="group" aria-labelledby={`${partId}-${box.key}-title`} className="grid gap-3 rounded-lg border p-4">
            <div className="grid gap-1">
              <div className="flex flex-wrap items-center gap-3">
                <Label id={`${partId}-${box.key}-title`} htmlFor={box.key} className="font-semibold">
                  {box.title}
                </Label>
                <AccountSelect
                  id={box.key}
                  accounts={funds}
                  labels={labels}
                  proposed={proposed(box.key)}
                  describedBy={described(fundsDescribedBy, ...before.ids, rememberedId)}
                  value={values[box.key]}
                  onChange={(id) => onChange(box.key, id)}
                  leaveOut={LEFT_OUT}
                  leaveOutLabel="Don't import them"
                />
              </div>
              {isNew(box.key) && newLine(box.key, box.title)}
              {before.lines}
              <RememberedNote id={rememberedId} remembered={remembered.has(box.key)} />
            </div>
            {bankChoice(
              bankKey(box.key),
              `${boxPrefix}-bank`,
              <>
                Bank account for purchases and payouts (optional)
                <span className="sr-only">: {box.title}</span>
              </>,
              (choice) => (
                <AccountSelect
                  id={bankKey(box.key)}
                  accounts={targets}
                  labels={labels}
                  value={values[bankKey(box.key)]}
                  onChange={(id) => onChange(bankKey(box.key), id)}
                  inherit={NO_TRANSFERS}
                  {...choice}
                />
              ),
            )}
            {box.pan && (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-2 text-sm">
                <Disclosure
                  alone
                  label="Save part of it to another account"
                  ariaLabel={`Save part of it to another account: ${box.title}`}
                  open={!!open[box.key]}
                  onOpenChange={(yes) => onOpen(box.key, yes)}
                  id={`${partId}-${box.key}-part`}
                >
                  <div className="mt-2 grid gap-4 rounded-lg border p-4">
                    {folioChoices(box.folios).map(({ key, name, funds: fundCount }, folioIndex) => {
                      const folioPrefix = `${boxPrefix}-folio-${folioIndex}`;
                      const folioBefore = chosenBefore(key, NOT_TRANSACTIONS, folioPrefix);
                      return (
                        <div key={key} className="grid gap-2">
                          <div className="grid gap-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <Label htmlFor={key} className="font-normal">
                                {name}
                                <span className="text-muted-foreground"> · {plural(fundCount, "fund")}</span>
                              </Label>
                              <AccountSelect
                                id={key}
                                accounts={funds}
                                labels={labels}
                                proposed={proposed(key)}
                                describedBy={described(fundsDescribedBy, ...folioBefore.ids)}
                                value={values[key]}
                                onChange={(id) => onChange(key, id)}
                                inherit={`Same as above${account ? ` (${account})` : ""}`}
                                leaveOut={LEFT_OUT}
                                leaveOutLabel="Don't import"
                              />
                            </div>
                            {isNew(key) && newLine(key, name)}
                            {folioBefore.lines}
                          </div>
                          {bankChoice(
                            bankKey(key),
                            `${folioPrefix}-bank`,
                            <>
                              Bank account<span className="sr-only"> for {name}</span>
                            </>,
                            (choice) => (
                              <AccountSelect
                                id={bankKey(key)}
                                accounts={targets}
                                labels={labels}
                                value={values[bankKey(key)]}
                                onChange={(id) => onChange(bankKey(key), id)}
                                inherit={`Same as above${bankName ? ` (${bankName})` : ""}`}
                                leaveOut={NO_BANK}
                                leaveOutLabel={NO_TRANSFERS}
                                leaveOutFirst
                                {...choice}
                              />
                            ),
                          )}
                        </div>
                      );
                    })}
                  </div>
                </Disclosure>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
