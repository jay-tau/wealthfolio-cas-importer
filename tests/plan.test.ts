// Which mapped transactions the import sends, checked against activities as Wealthfolio's
// `activities.getAll` returns them. Wealthfolio's own checks are faked here.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import type { ActivityCreate, ActivityDetails, ActivityImport, ActivityStatus, ActivityType, ActivityUpdate, AddonContext } from "@wealthfolio/addon-sdk";
import { format } from "../src/cas/decimal.ts";
import { mapStatement, type Mapping } from "../src/cas/mapping.ts";
import type { CasData, CasFolio, CasScheme, CasTransaction, TransactionType } from "../src/cas/types.ts";
import {
  bankCandidates,
  bankDay,
  bankMatches,
  closingUnits,
  couldLink,
  engineTimeZone,
  entryDays,
  fundRef,
  fundRefs,
  giftEntries,
  handEnteredReason,
  importRows,
  indexActivities,
  linkBankRow,
  localDay,
  openingUnits,
  planImport,
  RECORD_PREFIX,
  rowsOf,
  sameUnits,
  savedSincePlanned,
  statementDay,
  type FundRefs,
  type PlannedTransaction,
  type Status,
} from "../src/cas/plan.ts";
import { sha256 } from "../src/lib/sha256.ts";

const tx = (date: string, type: TransactionType, amount: string | null, units: string | null = null, nav: string | null = null, extra: Partial<CasTransaction> = {}): CasTransaction => ({
  date: date as ApiDate,
  description: type,
  amount,
  units,
  nav,
  balance: null,
  type,
  dividend_rate: null,
  gift_folio: null,
  ...extra,
});

const scheme = (name: string, transactions: CasTransaction[], extra: Partial<CasScheme> = {}): CasScheme => ({
  scheme: name,
  advisor: "DIRECT",
  rta_code: name,
  rta: "CAMS",
  type: "N/A",
  isin: `INF-${name}`,
  amfi: null,
  nominees: [],
  open: "0",
  close: "0",
  close_calculated: "0",
  valuation: { date: "2025-03-31" as ApiDate, nav: "10", cost: null, value: "0" },
  transactions,
  ...extra,
});

const statement = (...schemes: CasScheme[]): CasData => ({
  statement_period: { from: "01-Apr-2023", to: "31-Mar-2025" },
  folios: [{ folio: "F1", amc: "Made-up Mutual Fund", name: null, PAN: "ABCDE1234F", KYC: null, PANKYC: null, schemes }],
  investor_info: { name: "", email: "", address: "", mobile: "" },
  cas_type: "DETAILED",
  file_type: "CAMS",
  parse_warnings: [],
});

const ACCOUNT = "account-1";
const target = (folio: CasFolio, s: CasScheme) => ({
  accountId: ACCOUNT,
  asset: { symbol: s.rta_code.toLowerCase(), exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "MUTUALFUND" },
});

/** Each stored asset's profile: `fundRef` of the symbol and exchange the import created it with. */
const profiles = new Map<string, string>();
/** Which fund each stored asset is. `target` confirms funds without asset IDs, so they go by profile. */
const fundsOf = (data: CasData) => fundRefs(data.folios.flatMap((f) => f.schemes.map((s) => target(f, s).asset)), profiles);

const map = (data: CasData, existing: Stored[] = [], bankAccountId: string | undefined = undefined, funds: FundRefs = fundsOf(data)) => {
  const activities = indexActivities(existing, funds);
  return mapStatement(data, {
    target: (folio, s) => ({ ...target(folio, s), openingCovered: true, bankAccountId }),
    alreadyImported: activities.has,
    hasRecord: activities.hasRecord,
  });
};

/** Wealthfolio's checkImport, without its duplicate check: every row valid unless `errors` names its line. */
const check = (rows: ActivityImport[], errors: Record<number, string> = {}) =>
  rows.map((row) =>
    errors[row.lineNumber!] ? { ...row, isValid: false, errors: { amount: [errors[row.lineNumber!]] } } : { ...row },
  );
/** The same before Wealthfolio 3.13.0, which drops the rows' IDs and metadata. */
const checkWithoutIds = (rows: ActivityImport[], errors: Record<number, string> = {}) => check(rows, errors).map(({ sourceRecordId, metadata, ...row }) => row);

/** Runs `run` on a device far east of UTC, then on one far west. */
const inLocalTimeZones = (run: () => void) => {
  const saved = process.env.TZ;
  try {
    for (const local of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      process.env.TZ = local;
      run();
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
};

let id = 0;
/** A decimal with trailing zeros, as Wealthfolio returns it. */
const padded = (value: string) => `${value}${value.includes(".") ? "" : "."}`;
type Stored = ActivityDetails & { sourceGroupId?: string | null };
type LinkApi = Pick<AddonContext["api"]["activities"], "create" | "update" | "linkTransfer">;
type Create = ActivityCreate & { idempotencyKey?: string; sourceRecordId?: string };
// The oldest SDK declares Date; the host and these fixtures return strings.
type ApiDate = string & ActivityDetails["date"];
/**
 * How Wealthfolio stores and returns an imported row (Wealthfolio 3.12.0's web API): without its ID,
 * as version 2.2.0 and earlier imported it, or as one entered by hand.
 */
// The fake API omits unused fields and returns strings even when the oldest SDK declares Date.
const stored = (row: ActivityImport): Stored => {
  if (row.symbol) profiles.set(`uuid-${row.symbol}`, fundRef(row.symbol, row.exchangeMic));
  return {
    id: `activity-${++id}`,
    accountId: row.accountId,
    activityType: row.activityType,
    subtype: row.subtype ?? null,
    status: "POSTED" as const satisfies ActivityStatus,
    date: `${row.date}T00:00:00+00:00` as ApiDate,
    quantity: row.quantity ? `${padded(row.quantity as string)}000` : null,
    unitPrice: row.unitPrice ?? null,
    amount: row.activityType === "BUY" || row.activityType === "SELL" ? `${padded(row.amount as string)}0000` : row.amount ?? null,
    fee: null,
    tax: row.tax ?? null,
    currency: row.currency!,
    needsReview: false,
    comment: null,
    assetId: row.symbol ? `uuid-${row.symbol}` : "",
    assetSymbol: row.symbol ? row.symbol.toUpperCase() : "",
    exchangeMic: row.exchangeMic ?? null,
    sourceGroupId: row.sourceGroupId ?? null,
    sourceRecordId: null,
  } as unknown as Stored;
};

/** The same in Wealthfolio 3.13.0, which keeps the row's ID behind the add-on's prefix. */
const storedWithId = (row: ActivityImport) => ({ ...stored(row), sourceRecordId: `${RECORD_PREFIX}${row.sourceRecordId}` });

/** `activity` moved to another asset, with its own profile. */
const otherFund = (activity: ActivityDetails, symbol = "OTHER") => {
  profiles.set(`uuid-${symbol}`, fundRef(symbol, "XBOM"));
  return { ...activity, assetId: `uuid-${symbol}`, assetSymbol: symbol };
};

const plan = (data: CasData, existing: Stored[] = [], errors: Record<number, string> = {}, bankAccountId: string | undefined = undefined, funds: FundRefs = fundsOf(data), checker = check) => {
  const mapping = map(data, existing, bankAccountId, funds);
  return planImport(mapping, existing, checker(rowsOf(mapping), errors), funds);
};
/** `plan` with Wealthfolio before 3.13.0. */
const planWithoutIds = (data: CasData, existing: Stored[] = [], errors: Record<number, string> = {}, bankAccountId: string | undefined = undefined, funds: FundRefs = fundsOf(data)) =>
  plan(data, existing, errors, bankAccountId, funds, checkWithoutIds);

const statuses = (planned: PlannedTransaction[]) => planned.map((t) => t.status);

const sip = (date: string, amount = "4999.75", units = "103.088", nav = "48.5000") => [
  tx(date, "PURCHASE_SIP", amount, units, nav),
  tx(date, "STAMP_DUTY_TAX", "0.25"),
];

describe("duplicates", () => {
  const data = statement(scheme("A", [...sip("2023-04-10"), ...sip("2023-05-10")]), scheme("B", sip("2023-04-10", "999.95", "10.000", "99.9950")));

  test("a first import sends every transaction with its cash", () => {
    const planned = plan(data);
    assert.deepEqual(statuses(planned), ["new", "new", "new"]);
    const rows = importRows(planned, () => false);
    assert.equal(rows.length, 6);
    assert.ok(rows.every((r) => !r.forceImport));
  });

  test("a second import finds every row Wealthfolio stored, trades included", () => {
    const existing = importRows(plan(data), () => false).map(stored);
    const planned = plan(data, existing);
    assert.deepEqual(statuses(planned), ["existing", "existing", "existing"]);
    assert.deepEqual(importRows(planned, () => false), []);
    assert.ok(planned.flatMap((t) => t.rows).every((r) => r.existingId));
  });

  test("an overlapping statement sends only the new transactions", () => {
    const first = statement(scheme("A", sip("2023-04-10")));
    const existing = importRows(plan(first), () => false).map(stored);
    const planned = plan(data, existing);
    assert.deepEqual(statuses(planned), ["existing", "new", "new"]);
    assert.deepEqual(
      importRows(planned, () => false).map((r) => `${r.activityType} ${r.date}`),
      ["BUY 2023-05-10", "DEPOSIT 2023-05-10", "BUY 2023-04-10", "DEPOSIT 2023-04-10"],
    );
  });

  // checkImport's answer with the rows' IDs, as Wealthfolio 3.13.0 gives it, and without them, with
  // how Wealthfolio stores the import that follows each.
  const checkers: [string, typeof check, typeof stored][] = [["with IDs", check, storedWithId], ["without IDs", checkWithoutIds, stored]];

  test("two equal purchases of different funds on one day keep both deposits, with or without the rows' IDs", () => {
    // The two funds are in one folio, so their deposits are equal in its account.
    const twins = statement(scheme("A", sip("2023-04-10")), scheme("B", sip("2023-04-10")));
    for (const [name, checker, store] of checkers) {
      const planned = plan(twins, [], {}, undefined, fundsOf(twins), checker);
      assert.deepEqual(statuses(planned), ["new", "new"], name);
      const sent = importRows(planned, () => false);
      assert.equal(sent.length, 4, name);
      assert.ok(sent.every((r) => !r.forceImport), name);
      assert.deepEqual(statuses(plan(twins, sent.map(store), {}, undefined, fundsOf(twins), checker)), ["existing", "existing"], name);
    }
  });

  test("two equal purchases of one fund on one day each go in once, with or without the rows' IDs", () => {
    const purchase = tx("2023-04-10", "PURCHASE", "5000.00", "103.093", "48.5000");
    const twice = statement(scheme("A", [purchase, purchase]));
    for (const [name, checker, store] of checkers) {
      const planned = plan(twice, [], {}, undefined, fundsOf(twice), checker);
      assert.deepEqual(statuses(planned), ["new", "new"], name);
      const sent = importRows(planned, () => false);
      assert.equal(sent.length, 4, name);
      assert.ok(sent.every((r) => !r.forceImport), name);
      assert.deepEqual(statuses(plan(twice, sent.map(store), {}, undefined, fundsOf(twice), checker)), ["existing", "existing"], name);
    }
  });

  test("a row Wealthfolio's check reports as equal to another line of the import needs a decision", () => {
    // Wealthfolio before 3.13.0 checked the rows without their IDs, by their values.
    const twins = statement(scheme("A", sip("2023-04-10")), scheme("B", sip("2023-04-10")));
    const mapping = map(twins);
    const checked = checkWithoutIds(rowsOf(mapping)).map((r) => r.lineNumber === 4
      ? { ...r, duplicateOfLineNumber: 2, warnings: { _duplicate: ["Duplicate of line 2 in this import batch"] } }
      : r);
    const planned = planImport(mapping, [], checked, fundsOf(twins));
    assert.deepEqual(statuses(planned), ["new", "duplicate"]);
    const [, second] = planned;
    assert.deepEqual(second.rows.map((r) => [r.flagged, r.duplicateOfLineNumber]), [[false, undefined], [true, 2]]);
    assert.deepEqual(second.rows[1].warnings, [], "the duplicate warning is shown as a reason, not repeated");
    assert.equal(importRows(planned, () => false).length, 2, "skipped unless confirmed");
    assert.deepEqual(
      importRows(planned, (t) => t === second).map((r) => `${r.activityType} ${r.forceImport ? "forced" : ""}`),
      ["BUY ", "DEPOSIT ", "BUY forced", "DEPOSIT forced"],
    );
  });

  test("a transaction Wealthfolio has only half of needs a decision, and goes in whole", () => {
    const [buy] = importRows(plan(data), () => false);
    const planned = plan(data, [stored(buy)]);
    assert.equal(planned[0].status, "duplicate");
    assert.ok(planned[0].rows[0].existingId);
    assert.equal(planned[0].rows[1].existingId, undefined);
    assert.deepEqual(importRows([planned[0]], () => true).map((r) => r.activityType), ["BUY", "DEPOSIT"]);
  });

  test("an activity Wealthfolio has is matched to one row only", () => {
    const purchase = tx("2023-04-10", "PURCHASE", "5000.00", "103.093", "48.5000");
    const twice = statement(scheme("A", [purchase, purchase]));
    const [buy, deposit] = importRows(plan(twice), () => false);
    const existing = [stored(buy), stored(deposit)];
    // The add-on matches the stored purchase and its deposit to the first purchase only.
    assert.deepEqual(statuses(plan(twice, existing)), ["existing", "new"]);
    // Wealthfolio 3.13.0 reports the second as a duplicate of the same activity, by its values.
    const mapping = map(twice, existing);
    const checked = check(rowsOf(mapping)).map((r) => (r.lineNumber! > 2 ? { ...r, duplicateOfId: existing[r.lineNumber! - 3].id } : r));
    const planned = planImport(mapping, existing, checked, fundsOf(twice));
    assert.deepEqual(statuses(planned), ["existing", "duplicate"]);
    assert.deepEqual(planned[1].rows.map((r) => [r.existingId, r.flagged]), [[undefined, true], [undefined, true]]);
  });

  test("a row checkImport rejects keeps its whole transaction out", () => {
    const planned = plan(data, [], { 2: "Amount is wrong." });
    assert.deepEqual(statuses(planned), ["invalid", "new", "new"]);
    assert.deepEqual(planned[0].rows[1].errors, ["Amount is wrong."]);
    assert.equal(importRows(planned, () => true).length, 4);
  });

  test("checkImport's answer for a new fund chosen from AMFI counts like any other row's", () => {
    // Since Wealthfolio 3.13.0, checkImport accepts a trade in a fund chosen from AMFI that it
    // doesn't have yet, as its import does, although AMFI's funds have no exchange.
    const amfi = { symbol: "122639", quoteCcy: "INR", instrumentType: "MUTUALFUND", providerId: "AMFI", providerSymbol: "122639" };
    const assetOf = (folio: CasFolio, s: CasScheme) => (s.rta_code === "A" ? amfi : target(folio, s).asset);
    const mapping = mapStatement(data, {
      target: (folio, s) => ({ accountId: ACCOUNT, asset: assetOf(folio, s), openingCovered: true }),
      alreadyImported: () => false,
    });
    const funds = fundRefs(data.folios[0].schemes.map((s) => assetOf(data.folios[0], s)), profiles);
    const planned = planImport(mapping, [], rowsOf(mapping), funds);
    assert.deepEqual(statuses(planned), ["new", "new", "new"]);
    assert.equal(importRows(planned, () => false).length, 6);
    // An error for its trade, even the symbol error Wealthfolio 3.12.0 gave every such trade, keeps
    // the transaction out and is shown.
    const noExchange = ["Could not find '122639' in market data. Please search for the correct ticker symbol."];
    const rejected = rowsOf(mapping).map((r) => (r.symbol === "122639" ? { ...r, isValid: false, errors: { symbol: noExchange } } : { ...r }));
    const refused = planImport(mapping, [], rejected, funds);
    assert.deepEqual(statuses(refused), ["invalid", "invalid", "new"]);
    assert.deepEqual(refused[0].rows[0].errors, noExchange);
    assert.equal(importRows(refused, () => false).length, 2);
    // So does a rejection without a message, which gets one of its own.
    const silent = rowsOf(mapping).map((r) => (r.symbol === "122639" ? { ...r, isValid: false, errors: {} } : { ...r }));
    const unexplained = planImport(mapping, [], silent, funds);
    assert.deepEqual(statuses(unexplained), ["invalid", "invalid", "new"]);
    assert.deepEqual(unexplained[0].rows[0].errors, ["Wealthfolio can't import this row."]);
    assert.equal(importRows(unexplained, () => false).length, 2);
  });

  test("a duplicate only Wealthfolio reports still needs a decision", () => {
    const mapping = map(data);
    const checked = check(rowsOf(mapping)).map((r) =>
      r.lineNumber === 2 ? { ...r, duplicateOfId: "elsewhere", warnings: { _duplicate: ["Duplicate activity already exists"] } } : r,
    );
    const planned = planImport(mapping, [], checked, fundsOf(data));
    assert.equal(planned[0].status, "duplicate");
    assert.deepEqual(planned[0].rows[1].warnings, [], "the duplicate warning is shown as a reason, not repeated");
  });

  test("activities in other accounts, other funds or with a comment aren't duplicates", () => {
    const rows = importRows(plan(data), () => false);
    const elsewhere = [
      { ...stored(rows[0]), accountId: "account-2" },
      otherFund(stored(rows[0])),
      { ...stored(rows[1]), comment: "Salary" },
      { ...stored(rows[1]), date: "2023-04-11T00:00:00+00:00" as ApiDate },
    ];
    assert.deepEqual(statuses(plan(data, elsewhere)), ["new", "new", "new"]);
  });

  test("a reinvested dividend and a payout are matched too", () => {
    const income = statement(
      scheme("A", [tx("2023-09-25", "DIVIDEND_REINVEST", "1312.39", "84.054", "15.6145"), tx("2023-09-25", "STAMP_DUTY_TAX", "0.07")]),
      scheme("B", [tx("2023-12-28", "DIVIDEND_PAYOUT", "7276.48")]),
    );
    const existing = importRows(plan(income), () => false).map(stored);
    assert.equal(existing.length, 3);
    assert.deepEqual(statuses(plan(income, existing)), ["existing", "existing"]);
  });

  test("an earlier import of a reversed purchase is reported by the mapping", () => {
    const purchase = sip("2024-01-10", "999.95", "99.995", "10.0000");
    const earlier = importRows(plan(statement(scheme("A", purchase))), () => false).map(stored);
    const mapping = map(statement(scheme("A", [...purchase, tx("2024-01-15", "REVERSAL", "-999.95", "-99.995", "10.0000")])), earlier);
    assert.deepEqual(mapping.transactions, []);
    assert.match(mapping.warnings[0].message, /Wealthfolio has a possible match for the purchase or its cash/);
  });
});

describe("row IDs", () => {
  const data = statement(scheme("A", [...sip("2023-04-10"), ...sip("2023-05-10")]));
  const sent = () => importRows(plan(data), () => false);

  test("Wealthfolio keeps the IDs behind the manifest's id", async () => {
    const manifest: typeof import("../manifest.json") = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
    assert.equal(RECORD_PREFIX, `addon:${manifest.id}:`);
  });

  test("a row matches the activity imported with its ID, whatever was changed in Wealthfolio since", () => {
    const existing = sent().map(storedWithId).map((a) => ({ ...a, amount: "1.00", comment: "Edited", date: "2023-04-11T00:00:00+00:00" as ApiDate }));
    const planned = plan(data, existing);
    assert.deepEqual(statuses(planned), ["existing", "existing"]);
    assert.deepEqual(planned.flatMap((t) => t.rows.map((r) => r.existingId)), existing.map((a) => a.id));
    assert.deepEqual(importRows(planned, () => false), []);
  });

  test("rows imported before the IDs are found by their values, each once", () => {
    const planned = plan(data, sent().map(stored));
    assert.deepEqual(statuses(planned), ["existing", "existing"]);
    assert.deepEqual(importRows(planned, () => false), []);
  });

  test("an activity imported with another row's ID isn't this row, whatever its values", () => {
    // Another folio's equal purchase, from another statement, in the same account.
    const other = statement(scheme("A", sip("2023-04-10")));
    other.folios[0].folio = "F2";
    const existing = importRows(plan(other), () => false).map(storedWithId);
    const mine = statement(scheme("A", sip("2023-04-10")));
    assert.deepEqual(statuses(plan(mine, existing)), ["new"]);
    // Imported before the IDs, it's taken for this row by its values.
    assert.deepEqual(statuses(plan(mine, existing.map((a) => ({ ...a, sourceRecordId: null as unknown as string })))), ["existing"]); // A missing host ID is deliberately null.
  });

  test("IDs match in their own account, and only the add-on's", () => {
    const moved = sent().map(storedWithId).map((a) => ({ ...a, accountId: "account-2" }));
    assert.deepEqual(statuses(plan(data, moved)), ["new", "new"]);
    // Another add-on's or a broker's IDs don't count: those activities match by their values.
    const others = sent().map((r) => ({ ...stored(r), sourceRecordId: `addon:other-addon:${r.sourceRecordId}` }));
    assert.deepEqual(statuses(plan(data, others)), ["existing", "existing"]);
    assert.deepEqual(statuses(plan(data, others.map((a) => ({ ...a, comment: "Edited" })))), ["new", "new"]);
  });

  test("a statement that omits the fund's ISIN finds the rows a statement with it imported", () => {
    const existing = importRows(plan(data), () => false).map(storedWithId);
    // Another issuer's statement of the same folio, confirmed as the same fund.
    for (const extra of [{ isin: null }, { isin: null, rta: "KFINTECH" }]) {
      const other = statement(scheme("A", [...sip("2023-04-10"), ...sip("2023-05-10")], extra));
      const planned = plan(other, existing);
      assert.deepEqual(statuses(planned), ["existing", "existing"], JSON.stringify(extra));
      assert.deepEqual(importRows(planned, () => false), []);
    }
  });

  test("another fund's charge or unsupported row doesn't change a unit-less payout's ID when funds are reordered", () => {
    const payout = scheme("B", [tx("2024-01-10", "DIVIDEND_PAYOUT", "100")]);
    for (const type of ["TDS_TAX", "STT_TAX", "STAMP_DUTY_TAX", "UNKNOWN", "MISC", "REVERSAL"] as const) {
      const other = scheme("A", [
        tx("2024-01-10", "REDEMPTION", "-1000", "-100", "10"),
        tx("2024-01-10", type, "100"),
      ]);
      for (const bank of [undefined, "bank-1"]) {
        const existing = importRows(plan(statement(other, payout), [], {}, bank), () => false).map(storedWithId);
        assert.equal(existing.length, bank ? 6 : 4);
        const planned = plan(statement(payout, other), existing, {}, bank);
        assert.deepEqual(statuses(planned), ["existing", "existing"], `${type}, bank ${bank}`);
        assert.deepEqual(importRows(planned, () => false), []);
      }
    }
  });

  test("a fund account's cash found by its ID keeps it without its trade", () => {
    const [, deposit] = sent();
    const existing = [storedWithId(deposit)];
    const planned = plan(data, existing);
    assert.equal(planned[0].status, "duplicate");
    assert.deepEqual(planned[0].rows.map((r) => r.existingId), [undefined, existing[0].id]);
  });

  test("a fund account's cash found by its ID under the other type says so", () => {
    // Imported as a deposit, and now with a bank account as a transfer in.
    const planned = plan(data, sent().map(storedWithId), {}, "bank-1");
    assert.deepEqual(statuses(planned), ["existing", "existing"]);
    assert.deepEqual(
      planned[0].rows.map((r) => [r.activity.activityType, r.existingType]),
      [["BUY", undefined], ["TRANSFER_IN", "DEPOSIT"], ["TRANSFER_OUT", undefined]],
    );
  });

  test("a reversed purchase imported with its ID needs correcting, even after an edit", () => {
    const purchase = tx("2023-04-10", "PURCHASE", "5000.00", "103.093", "48.5000");
    const existing = importRows(plan(statement(scheme("A", [purchase]))), () => false)
      .map(storedWithId)
      .map((a) => ({ ...a, comment: "Edited" }));
    const reversed = statement(scheme("A", [purchase, tx("2023-04-20", "REVERSAL", "-5000.00", "-103.093", "48.5000")]));
    const mapping = map(reversed, existing);
    assert.match(mapping.warnings[0].message, /possible match for the purchase or its cash\. Delete saved rows only after confirming the fund/);
  });
});

describe("mergers", () => {
  const out = (date = "2024-08-01") => tx(date, "SWITCH_OUT_MERGER", "-1000.00", "-100.000", "10.0000");
  const into = (date = "2024-08-01") => tx(date, "SWITCH_IN_MERGER", "1000.00", "50.000", "20.0000");
  const data = statement(scheme("A", [out()]), scheme("B", [into()]));
  /** What v1.2.0 and earlier imported for the merger, as Wealthfolio returns it. */
  const earlierImport = () => plan(data)[0].transaction.earlier!.map(stored);

  test("a merger sends both conversion rows, and a second read finds both", () => {
    const planned = plan(data);
    assert.deepEqual(statuses(planned), ["new"]);
    const sent = importRows(planned, () => false);
    assert.deepEqual(importRows(planned, () => true, () => true), sent, "bank-row reuse cannot split a conversion");
    assert.deepEqual(
      sent.map((r) => `${r.activityType} ${r.subtype} ${r.symbol}`),
      ["ADJUSTMENT CONVERSION_OUT a", "ADJUSTMENT CONVERSION_IN b"],
    );
    const again = plan(data, sent.map(stored));
    assert.deepEqual(statuses(again), ["existing"]);
    assert.ok(again[0].rows.every((r) => r.existingId));
    assert.equal(again[0].earlier, undefined);
    assert.deepEqual(importRows(again, () => true), [], "a conversion is never forced");
  });

  test("a statement that omits the funds' ISINs finds the conversion a statement with them imported", () => {
    const existing = importRows(plan(data), () => false).map(storedWithId);
    const other = statement(scheme("A", [out()], { isin: null }), scheme("B", [into()], { isin: null }));
    const planned = plan(other, existing);
    assert.deepEqual(statuses(planned), ["existing"]);
    assert.equal(planned[0].problem, undefined);
    assert.deepEqual(importRows(planned, () => false), []);
  });

  test("an overlapping statement finds the merger, and separate mergers aren't mistaken for each other", () => {
    const existing = importRows(plan(data), () => false).map(stored);
    const overlapping = statement(
      scheme("A", [...sip("2024-07-10", "1000.00", "100.000", "10.0000"), out(), out("2024-09-01")]),
      scheme("B", [into(), into("2024-09-01")]),
    );
    // The same merger in a second folio of the same account is another conversion.
    overlapping.folios.push({ ...overlapping.folios[0], folio: "F2", schemes: [scheme("A", [out()]), scheme("B", [into()])] });
    const planned = plan(overlapping, existing);
    assert.deepEqual(
      planned.map((t) => `${t.transaction.folio} ${t.transaction.activity.date} ${t.status}`),
      ["F1 2024-07-10 new", "F1 2024-08-01 existing", "F1 2024-09-01 new", "F2 2024-08-01 new"],
    );
  });

  test("a conversion changed in Wealthfolio isn't imported again, as Wealthfolio would refuse its group", () => {
    const [leaving, arriving] = importRows(plan(data), () => false).map(stored);
    const moved = (a: ActivityDetails) => ({ ...a, date: "2024-08-02T00:00:00+00:00" as ApiDate });
    for (const existing of [[leaving, { ...arriving, quantity: "51" }], [moved(leaving), moved(arriving)], [leaving], [arriving]]) {
      const [t] = plan(data, existing);
      assert.equal(t.status, "invalid");
      assert.match(t.problem!, /^Wealthfolio has this conversion from an earlier import, changed since, so it isn't imported again\./);
      assert.deepEqual(importRows([t], () => true), []);
    }
    // Another merger's group is no conflict.
    assert.deepEqual(statuses(plan(data, [{ ...moved(leaving), sourceGroupId: "another" }])), ["new"]);
  });

  test("a merger an earlier version imported as a sale and a purchase is already in Wealthfolio", () => {
    const earlier = earlierImport();
    assert.deepEqual(earlier.map((a) => `${a.activityType} ${a.assetSymbol}`), ["SELL A", "WITHDRAWAL ", "BUY B", "DEPOSIT "]);
    const [t] = plan(data, earlier);
    assert.equal(t.status, "existing");
    assert.deepEqual(
      t.earlier!.map((r) => r.existingId),
      earlier.map((a) => a.id),
    );
    assert.equal(t.problem, undefined);
    assert.deepEqual(importRows([t], () => true), []);
  });

  test("an earlier import that lacks a row blocks the conversion", () => {
    const earlier = earlierImport();
    for (const missing of earlier) {
      const [t] = plan(data, earlier.filter((a) => a !== missing));
      assert.equal(t.status, "invalid");
      assert.match(t.problem!, /^Wealthfolio has part of this merger from an earlier import/);
      assert.deepEqual(
        t.earlier!.map((r) => !!r.existingId),
        earlier.map((a) => a !== missing),
      );
      assert.deepEqual(importRows([t], () => true), []);
    }
  });

  test("a row checkImport rejects keeps both out", () => {
    for (const line of [1, 2]) {
      const [t] = plan(data, [], { [line]: "A conversion must be two rows." });
      assert.equal(t.status, "invalid");
      assert.deepEqual(importRows([t], () => true), []);
    }
  });

  test("earlier merger checks don't take an ordinary transaction's cash", () => {
    const purchase = statement(scheme("C", [tx("2024-08-01", "PURCHASE", "1000", "25", "40")]));
    const existing = importRows(plan(purchase), () => false).map(stored);
    for (const first of [true, false]) {
      const combined = structuredClone(data);
      combined.folios[first ? "push" : "unshift"]({ ...purchase.folios[0], folio: "F2" });
      const planned = plan(combined, existing);
      assert.deepEqual(statuses(planned), first ? ["new", "existing"] : ["existing", "new"]);
      assert.equal(importRows(planned, () => false).length, 2);
      for (const s of combined.folios.flatMap((f) => f.schemes)) {
        if (s.transactions[0].type.endsWith("_MERGER")) s.transactions[0].nav = null;
      }
      assert.deepEqual(statuses(plan(combined, existing)), first ? ["new", "existing"] : ["existing", "new"]);
    }
  });

  test("earlier merger trades get their cash before an unrelated new merger", () => {
    const legacy = statement(scheme("C", [out()]), scheme("D", [into()]));
    const existing = plan(legacy)[0].transaction.earlier!.map(stored);
    for (const first of [true, false]) {
      const combined = structuredClone(data);
      combined.folios[first ? "push" : "unshift"]({ ...legacy.folios[0], folio: "F2" });
      const planned = plan(combined, existing);
      assert.deepEqual(statuses(planned), first ? ["new", "existing"] : ["existing", "new"]);
      assert.equal(importRows(planned, () => false).length, 2);
    }
  });

  test("a new purchase doesn't take an earlier merger's cash", () => {
    const purchase = statement(scheme("C", [tx("2024-08-01", "PURCHASE", "1000", "25", "40")]));
    const existing = earlierImport();
    for (const first of [true, false]) {
      const combined = structuredClone(data);
      combined.folios[first ? "push" : "unshift"]({ ...purchase.folios[0], folio: "F2" });
      const planned = plan(combined, existing);
      assert.deepEqual(statuses(planned), first ? ["existing", "new"] : ["new", "existing"]);
      assert.deepEqual(importRows(planned, () => false).map((r) => r.activityType), ["BUY", "DEPOSIT"]);
    }
  });

  test("cash-only earlier merger evidence isn't taken by new transactions or another merger", () => {
    const earlier = earlierImport();
    for (const [type, units, cash] of [["PURCHASE", "25", "DEPOSIT"], ["REDEMPTION", "-25", "WITHDRAWAL"]] as const) {
      const ordinary = statement(scheme("C", [tx("2024-08-01", type, type === "PURCHASE" ? "1000" : "-1000", units, "40")]));
      const cashOnly = earlier.filter((a) => a.activityType === cash);
      const otherMerger = statement(scheme("C", [out()]), scheme("D", [into()]));
      for (const first of [true, false]) {
        for (const other of [ordinary, otherMerger]) {
          const combined = structuredClone(data);
          combined.folios[first ? "push" : "unshift"]({ ...other.folios[0], folio: "F2" });
          const planned = plan(combined, cashOnly);
          const mergers = planned.filter((t) => t.transaction.arriving);
          assert.ok(mergers.every((t) => t.status === "invalid"));
          assert.ok(mergers.every((t) => t.problem!.startsWith("Wealthfolio has part of this merger")));
          assert.deepEqual(importRows(planned, () => false), []);
        }
      }
    }
  });

  test("missing amount or NAV still finds earlier trades and blocks another import", () => {
    const existing = earlierImport();
    for (const fields of [["nav"], ["amount"], ["nav", "amount"]] satisfies ("nav" | "amount")[][]) {
      for (const sides of [[0], [1], [0, 1]]) {
        const incomplete = structuredClone(data);
        for (const side of sides) for (const field of fields) incomplete.folios[0].schemes[side].transactions[0][field] = null;
        const [t] = plan(incomplete, existing);
        assert.equal(t.status, fields.includes("nav") ? "invalid" : "existing");
        if (fields.includes("nav")) assert.match(t.problem!, /^Wealthfolio has rows that may belong to an earlier import/);
        assert.deepEqual(importRows([t], () => true), []);
        assert.deepEqual(statuses(plan(incomplete)), ["new"], "new conversions need no amount or NAV");
      }
    }
    // Either or both leftover cash rows block an earlier import, even without either NAV or amount.
    for (const fields of [["nav"], ["amount"], ["nav", "amount"]] satisfies ("nav" | "amount")[][]) {
      const incomplete = structuredClone(data);
      for (const s of incomplete.folios[0].schemes) for (const field of fields) s.transactions[0][field] = null;
      for (const kept of [["DEPOSIT"], ["WITHDRAWAL"], ["DEPOSIT", "WITHDRAWAL"]]) {
        const [t] = plan(incomplete, existing.filter((a) => kept.includes(a.activityType)));
        assert.equal(t.status, "invalid");
        assert.ok(t.problem);
        assert.deepEqual(importRows([t], () => true), []);
      }
    }
    const twins = structuredClone(data);
    for (const s of twins.folios[0].schemes) s.transactions[0].nav = null;
    twins.folios.push({ ...twins.folios[0], folio: "F2" });
    assert.deepEqual(statuses(plan(twins, existing.filter((a) => a.activityType === "DEPOSIT"))), ["invalid", "invalid"], "uncertain cash cannot be assigned to only one possible merger");
    // The remaining complete side's cash can be the only evidence of an earlier import.
    const incomplete = structuredClone(data);
    incomplete.folios[0].schemes[0].transactions[0].nav = null;
    const [cashOnly] = plan(incomplete, existing.filter((a) => a.activityType === "DEPOSIT"));
    assert.equal(cashOnly.status, "invalid");
    assert.match(cashOnly.problem!, /^Wealthfolio has rows that may belong to an earlier import/);
    assert.deepEqual(cashOnly.earlier!.filter((r) => r.existingId).map((r) => r.activity.activityType), ["DEPOSIT"]);
  });

  test("stored groups, canonical subtypes and checkImport flags keep conversions together", () => {
    const mapping = map(data);
    const rows = rowsOf(mapping);
    const storedRows = rows.map(stored).map((a) => ({
      ...a, subtype: ` ${a.subtype!.toLowerCase().replace("_", " ")} `, sourceGroupId: ` ${a.sourceGroupId} `,
    }));
    assert.deepEqual(statuses(plan(data, storedRows)), ["existing"]);
    const moved = storedRows.map((a) => ({ ...a, accountId: "another-account" }));
    assert.deepEqual(statuses(plan(data, moved)), ["invalid"]);
    for (const flag of [{ duplicateOfId: "elsewhere" }, { duplicateOfLineNumber: 8 }]) {
      const checked = check(rows);
      Object.assign(checked[1], flag);
      const planned = planImport(mapping, [], checked, fundsOf(data));
      assert.deepEqual(statuses(planned), ["duplicate"]);
      assert.deepEqual(importRows(planned, () => true), []);
    }
    const otherRow = { ...storedRows[0], activityType: "BUY" as const satisfies ActivityType, subtype: null };
    assert.deepEqual(statuses(plan(data, [otherRow])), ["invalid"], "any stored row in the group blocks new conversion rows");
  });

  test("a conversion moves units from the old fund to the new one", () => {
    const bought = importRows(plan(statement(scheme("A", sip("2023-03-10", "1000.00", "100.000", "10.0000")))), () => false);
    const merged = statement(
      scheme("A", [out()], { open: "100.000", close: "0", close_calculated: "0" }),
      scheme("B", [into()], { close: "50.000", close_calculated: "50.000" }),
    );
    const activities = [...bought, ...importRows(plan(merged), () => false)].map(stored);
    const funds = fundsOf(merged);
    assert.ok(openingUnits(merged, target, activities, funds, "UTC").every(sameUnits));
    const closing = closingUnits(merged, target, activities, funds, "UTC");
    assert.deepEqual(closing.map((f) => format(f.held!)), ["0", "50"]);
    assert.ok(closing.every(sameUnits));
    // Any spelling Wealthfolio accepts.
    for (const separator of ["_", "-", " "]) {
      const spelled = activities.map((a) => (a.subtype ? { ...a, subtype: ` ${a.subtype.toLowerCase().replace("_", separator)} ` } : a));
      assert.deepEqual(closingUnits(merged, target, spelled, funds, "UTC").map((f) => format(f.held!)), ["0", "50"]);
    }
  });
});

describe("gifts", () => {
  const GIVER = "11111111";
  const RECEIVER = "33333333";
  const giftOut = tx("2024-06-03", "GIFT_OUT", "-500.00", "-10.000", "50.0000", {
    description: `Gifting of units-TO Folio No: ${RECEIVER}`, gift_folio: RECEIVER,
  });
  const giftIn = tx("2024-06-03", "GIFT_IN", "500.00", "10.000", "50.0000", {
    description: `Gifting of units - From Folio No.${GIVER}`, gift_folio: GIVER,
  });
  const folio = (number: string, ...schemes: CasScheme[]) => ({ folio: number, amc: "Made-up Mutual Fund", name: null, PAN: "ABCDE1234F", KYC: null, PANKYC: null, schemes });
  const pair = { ...statement(), folios: [folio(GIVER, scheme("A", [giftOut])), folio(RECEIVER, scheme("A", [giftIn]))] };
  const received = statement(scheme("A", [giftIn]));
  const given = statement(scheme("A", [giftOut]));
  /** Each folio in its own account. */
  const planGifts = (data: CasData, existing: Stored[] = [], errors: Record<number, string> = {}, timeZone: string | undefined = undefined) => {
    const funds = fundsOf(data);
    const mapping = mapStatement(data, {
      target: (f, s) => ({ ...target(f, s), accountId: `account-${f.folio}`, openingCovered: true }),
      alreadyImported: indexActivities(existing, funds).has,
    });
    return planImport(mapping, existing, check(rowsOf(mapping), errors), funds, timeZone);
  };

  test("a gift between two folios sends both sides together, and a second read finds both", () => {
    const planned = planGifts(pair);
    assert.deepEqual(statuses(planned), ["new"]);
    const sent = importRows(planned, () => false);
    assert.deepEqual(sent.map((r) => `${r.activityType} ${r.accountId} ${r.quantity}`), [
      `TRANSFER_OUT account-${GIVER} 10.000`,
      `TRANSFER_IN account-${RECEIVER} 10.000`,
    ]);
    // Wealthfolio's import links the two with a group.
    const linked = sent.map(stored).map((a) => ({ ...a, sourceGroupId: "linked-1" }));
    const again = planGifts(pair, linked);
    assert.deepEqual(statuses(again), ["existing"]);
    assert.deepEqual(importRows(again, () => true).map((r) => [r.activityType, r.forceImport]), [["TRANSFER_OUT", true], ["TRANSFER_IN", true]]);
    // Imported separately, or unlinked since, they need linking or importing again.
    for (const groups of [[null, null], ["linked-1", null], ["linked-1", "linked-2"]]) {
      const unlinked = planGifts(pair, sent.map(stored).map((a, i) => ({ ...a, sourceGroupId: groups[i] })));
      assert.deepEqual(statuses(unlinked), ["invalid"]);
      assert.match(unlinked[0].problem!, /^Wealthfolio has both sides of this gift, but they aren't linked to each other/);
    }
  });

  test("Wealthfolio having only one side of a gift keeps both out", () => {
    const [out, into] = importRows(planGifts(pair), () => false);
    for (const side of [out, into]) {
      const planned = planGifts(pair, [stored(side)]);
      assert.deepEqual(statuses(planned), ["invalid"]);
      assert.match(planned[0].problem!, /^Wealthfolio has one side of this gift from an earlier import but not the other/);
      assert.deepEqual(importRows(planned, () => true), []);
    }
  });

  test("a gift on its own is found again on a second read", () => {
    for (const [data, type] of [[received, "TRANSFER_IN"], [given, "TRANSFER_OUT"]] as const) {
      const sent = importRows(planGifts(data), () => false);
      assert.deepEqual(sent.map((r) => [r.activityType, r.isExternal]), [[type, true]]);
      const again = planGifts(data, sent.map(stored));
      assert.deepEqual(statuses(again), ["existing"]);
      assert.deepEqual(importRows(again, () => false), []);
    }
  });

  test("a prior transfer or trade of these units keeps an incoming or outgoing gift out", () => {
    for (const [data, direction, trade, name] of [[received, "in", "BUY", "purchase"], [given, "out", "SELL", "sale"]] as const) {
      const [row] = importRows(planGifts(data), () => false);
      for (const [change, found] of [
        [{ unitPrice: "40" }, `a transfer ${direction} of these units at ₹40 a unit`],
        // A price keeps every decimal, as a NAV does, grouped as rupees are.
        [{ unitPrice: "104123.45678" }, `a transfer ${direction} of these units at ₹1,04,123.45678 a unit`],
        [{ comment: "Earlier gift" }, `a transfer ${direction} of these units at ₹50 a unit ("Earlier gift")`],
        [{ amount: "500.00" }, `a transfer ${direction} of these units at ₹50 a unit`],
        [{ fee: "1.00" }, `a transfer ${direction} of these units at ₹50 a unit`],
        [{ activityType: trade, amount: "500.0000" }, `a ${name} of these units at ₹50 a unit`],
      ] as const) {
        const existing = [{ ...stored(row), ...change }];
        const planned = planGifts(data, existing);
        assert.deepEqual(statuses(planned), ["invalid"], JSON.stringify(change));
        assert.equal(
          planned[0].problem,
          `Wealthfolio has ${found} on this day, perhaps entered by hand, so this gift isn't imported. If that's how this gift was entered, keep the activity, or delete it and any cash that came with it and read the statement again to import this gift from the statement.`,
        );
        assert.deepEqual(planned[0].handEntry, { kind: "gift", ids: [existing[0].id], names: found });
        const again = planGifts(data, existing);
        assert.deepEqual(statuses(again), ["invalid"]);
        assert.deepEqual(importRows(again, () => true), []);
      }
    }
    // Another day, account, fund, direction or number of units isn't this gift.
    const [row] = importRows(planGifts(received), () => false);
    for (const change of [
      { date: "2024-06-04T00:00:00+00:00" as ApiDate },
      { accountId: "elsewhere" },
      otherFund(stored(row)),
      { activityType: "TRANSFER_OUT" as const satisfies ActivityType },
      { activityType: "SELL" as const satisfies ActivityType },
      { quantity: "11.000" },
    ]) {
      assert.deepEqual(statuses(planGifts(received, [{ ...stored(row), unitPrice: "40", ...change }])), ["new"], JSON.stringify(change));
    }
  });

  test("the hand-entry reason counts the gifts left out and the activities that may be them", () => {
    const [row] = importRows(planGifts(received), () => false);
    const transfer = { ...stored(row), unitPrice: "40" };
    const purchase = { ...stored(row), activityType: "BUY" as const satisfies ActivityType, amount: "500.0000" };
    const [one] = planGifts(received, [transfer]);
    const [two] = planGifts(received, [transfer, purchase]);
    assert.deepEqual(two.handEntry, {
      kind: "gift",
      ids: [transfer.id, purchase.id],
      names: "a transfer in of these units at ₹40 a unit and a purchase of these units at ₹50 a unit",
    });
    assert.equal(two.problem, handEnteredReason(two.handEntry));
    for (const [entry, count, expected] of [
      [one.handEntry, 1, "Wealthfolio has a transfer in of these units at ₹40 a unit on this day, perhaps entered by hand, so this gift isn't imported. If that's how this gift was entered, keep the activity, or delete it and any cash that came with it and read the statement again to import this gift from the statement."],
      [one.handEntry, 2, "Wealthfolio has a transfer in of these units at ₹40 a unit on this day, perhaps entered by hand, so these 2 gifts aren't imported. If that's how these gifts were entered, keep the activity, or delete it and any cash that came with it and read the statement again to import these gifts from the statement."],
      [two.handEntry, 1, "Wealthfolio has a transfer in of these units at ₹40 a unit and a purchase of these units at ₹50 a unit on this day, perhaps entered by hand, so this gift isn't imported. If that's how this gift was entered, keep the activities, or delete them and any cash that came with them and read the statement again to import this gift from the statement."],
      [two.handEntry, 2, "Wealthfolio has a transfer in of these units at ₹40 a unit and a purchase of these units at ₹50 a unit on this day, perhaps entered by hand, so these 2 gifts aren't imported. If that's how these gifts were entered, keep the activities, or delete them and any cash that came with them and read the statement again to import these gifts from the statement."],
    ] as const) {
      assert.equal(handEnteredReason(entry!, count), expected);
    }
  });

  test("a gift entered by hand is found on its day in Wealthfolio's timezone", () => {
    for (const [data, trade] of [[received, "BUY"], [given, "SELL"]] as const) {
      const [row] = importRows(planGifts(data), () => false);
      for (const activityType of [row.activityType, trade]) {
        // Entered at 02:00 on 03-Jun in India, and at 21:00 on 03-Jun in Toronto.
        const india = { ...stored(row), activityType, unitPrice: "40", date: "2024-06-02T20:30:00+00:00" as ApiDate };
        const toronto = { ...stored(row), activityType, unitPrice: "40", date: "2024-06-04T01:00:00+00:00" as ApiDate };
        inLocalTimeZones(() => {
          assert.deepEqual(statuses(planGifts(data, [india], {}, "Asia/Kolkata")), ["invalid"]);
          assert.deepEqual(statuses(planGifts(data, [toronto], {}, "America/Toronto")), ["invalid"]);
          // Another local day isn't this gift, even when its UTC day is the statement's.
          assert.deepEqual(statuses(planGifts(data, [india], {}, "America/Toronto")), ["new"]);
          assert.deepEqual(statuses(planGifts(data, [toronto], {}, "Asia/Kolkata")), ["new"]);
          assert.deepEqual(statuses(planGifts(data, [{ ...india, date: "2024-06-03T20:30:00+00:00" as ApiDate }], {}, "Asia/Kolkata")), ["new"]);
          assert.deepEqual(statuses(planGifts(data, [{ ...toronto, date: "2024-06-03T01:00:00+00:00" as ApiDate }], {}, "America/Toronto")), ["new"]);
        });
      }
      // Wealthfolio stores a bare imported date on that day in UTC and in its timezone.
      const imported = { ...stored(row), sourceSystem: "CSV", date: "2024-06-03T04:00:00+00:00" as ApiDate };
      assert.deepEqual(statuses(planGifts(data, [imported], {}, "America/Toronto")), ["existing"]);
      assert.deepEqual(statuses(planGifts(data, [{ ...imported, unitPrice: "40" }], {}, "America/Toronto")), ["invalid"]);
    }
  });

  test("an exact UTC reservation on another day cannot hide a hand-entered gift", () => {
    for (const base of [received, given]) {
      const [row] = importRows(planGifts(base), () => false);
      for (const [timeZone, date, otherDay] of [
        ["America/Toronto", "2024-06-04T01:00:00+00:00", "2024-06-04"],
        ["Asia/Kolkata", "2024-06-02T20:30:00+00:00", "2024-06-02"],
      ] as const) {
        const data = structuredClone(base);
        const transactions = data.folios[0].schemes[0].transactions;
        transactions.push({ ...transactions[0], date: otherDay as ApiDate });
        const existing = [{ ...stored(row), date: date as ApiDate }];
        const planned = planGifts(data, existing, {}, timeZone);
        assert.deepEqual(statuses(planned), ["invalid", "new"]);
        assert.deepEqual(importRows(planned, () => true).map((r) => r.date), [otherDay]);
        // An imported row belongs to its UTC day, even if the setting changed since its import.
        assert.deepEqual(statuses(planGifts(data, [{ ...existing[0], sourceSystem: "CSV" }], {}, timeZone)), ["new", "existing"]);
        // A current trade can reserve the UTC key too; it must not hide the gift's local day.
        const into = row.activityType === "TRANSFER_IN";
        transactions[1] = tx(otherDay, into ? "PURCHASE" : "REDEMPTION", into ? "500.00" : "-500.00", into ? "10.000" : "-10.000", "50.0000");
        const trade = { ...existing[0], activityType: into ? "BUY" as const : "SELL" as const, amount: "500.00" };
        const withTrade = planGifts(data, [trade], {}, timeZone);
        assert.equal(withTrade[0].status, "invalid");
        assert.equal(withTrade[1].rows[0].existingId, trade.id);
        assert.match(withTrade[0].problem!, /^Wealthfolio has a (purchase|sale) of these units at ₹50 a unit on this day/);
      }
    }
  });

  test("imported gifts keep their UTC day after a timezone change, including changed and forced copies", () => {
    for (const data of [received, given, pair]) {
      const mapping = { transactions: planGifts(data).map((t) => t.transaction), warnings: [] } as unknown as Mapping; // Only transactions are read.
      const rows = rowsOf(mapping);
      const existing = rows.map(stored).map((a) => ({ ...a, sourceSystem: "CSV", sourceGroupId: rows.length === 2 ? "linked-1" : null }));
      const funds = fundsOf(data);
      for (const flagged of [false, true]) {
        const checked = check(rows).map((r, i) => ({ ...r, duplicateOfId: flagged ? existing[i].id : undefined }));
        const planned = planImport(mapping, existing, checked, funds, "America/Toronto");
        assert.deepEqual(statuses(planned), ["existing"]);
        assert.deepEqual(planned[0].rows.map((r) => r.existingId), existing.map((a) => a.id));
        assert.deepEqual(importRows(planned, () => false), []);
      }
      for (let side = 0; side < rows.length; side++) {
        const changed = existing.map((a, i) => i === side ? { ...a, unitPrice: "40", isUserModified: true } : a);
        const planned = planImport(mapping, changed, check(rows), funds, "America/Toronto");
        assert.deepEqual(statuses(planned), ["invalid"]);
        assert.deepEqual(importRows(planned, () => true), []);
      }
      // The same instant from the form is on June 2 in Toronto, not this June 3 gift.
      const manual = existing.map((a) => ({ ...a, sourceSystem: "MANUAL" }));
      assert.deepEqual(statuses(planImport(mapping, manual, check(rows), funds, "America/Toronto")), ["new"]);
    }
  });

  test("a CSV gift edited in the form is found by its local day even when its UTC key is reserved", () => {
    for (const base of [received, given]) {
      const [row] = importRows(planGifts(base), () => false);
      for (const [timeZone, date, otherDay] of [
        ["Asia/Kolkata", "2024-06-02T20:30:00+00:00", "2024-06-02"],
        ["America/Toronto", "2024-06-04T01:00:00+00:00", "2024-06-04"],
      ] as const) {
        const edited = { ...stored(row), sourceSystem: "CSV", isUserModified: true, date: date as ApiDate };
        assert.deepEqual(statuses(planGifts(base, [edited], {}, timeZone)), ["invalid"]);
        const data = structuredClone(base);
        const transactions = data.folios[0].schemes[0].transactions;
        transactions.push({ ...transactions[0], date: otherDay as ApiDate });
        // The edited row may belong to either day; neither gift may be forced.
        const planned = planGifts(data, [edited], {}, timeZone);
        assert.deepEqual(statuses(planned), ["invalid", "invalid"]);
        assert.deepEqual(importRows(planned, () => true), []);
        const into = row.activityType === "TRANSFER_IN";
        transactions[1] = tx(otherDay, into ? "PURCHASE" : "REDEMPTION", into ? "500.00" : "-500.00", into ? "10.000" : "-10.000", "50.0000");
        const trade = { ...edited, activityType: into ? "BUY" as const : "SELL" as const, amount: "500.00" };
        const withTrade = planGifts(data, [trade], {}, timeZone);
        assert.equal(withTrade[0].status, "invalid");
        assert.equal(withTrade[1].rows[0].existingId, trade.id);
        assert.match(withTrade[0].problem!, /^Wealthfolio has a (purchase|sale) of these units at ₹50 a unit on this day/);
      }
    }
  });

  test("a confirmed same-day trade is not mistaken for a gift after a timezone change", () => {
    for (const [base, type, amount, units] of [[received, "PURCHASE", "400.00", "10.000"], [given, "REDEMPTION", "-400.00", "-10.000"]] as const) {
      const data = structuredClone(base);
      data.folios[0].schemes[0].transactions.push(tx("2024-06-03", type, amount, units, "40.0000"));
      const [gift, trade] = planGifts(data);
      const storedTrade = importRows([trade], () => false).map(stored).map((a) => ({ ...a, sourceSystem: "CSV" }));
      for (const isUserModified of [false, true]) {
        const existing = storedTrade.map((a) => ({ ...a, isUserModified }));
        const planned = planGifts(data, existing, {}, "America/Toronto");
        assert.deepEqual(statuses(planned), ["new", "existing"]);
        assert.deepEqual(planned[1].rows.map((r) => r.existingId), existing.map((a) => a.id));
        assert.deepEqual(importRows(planned, () => false), [gift.transaction.activity]);
      }
    }
  });

  test("rejecting either row of a gift pair keeps both out, even when forced", () => {
    for (const line of [1, 2]) {
      const planned = planGifts(pair, [], { [line]: "This row is invalid." });
      assert.deepEqual(statuses(planned), ["invalid"]);
      assert.deepEqual(planned[0].rows[line - 1].errors, ["This row is invalid."]);
      assert.deepEqual(importRows(planned, () => true), []);
    }
  });

  test("a gift imported with its ID is found by it after an edit, not taken for one entered by hand", () => {
    for (const data of [received, given]) {
      const [row] = importRows(planGifts(data), () => false);
      // Moved to 02:00 on 03-Jun in India, the 2nd in UTC.
      const edited = { ...storedWithId(row), unitPrice: "40", isUserModified: true, date: "2024-06-02T20:30:00+00:00" as ApiDate };
      const planned = planGifts(data, [edited], {}, "Asia/Kolkata");
      assert.deepEqual(statuses(planned), ["existing"]);
      assert.equal(planned[0].problem, undefined);
    }
  });

  test("an exact earlier gift does not hide another changed entry of the same units", () => {
    for (const data of [received, given, pair]) {
      const rows = importRows(planGifts(data), () => false);
      const exact = rows.map(stored).map((a) => ({ ...a, sourceGroupId: rows.length === 2 ? "linked-1" : null }));
      for (const side of rows) {
        const planned = planGifts(data, [...exact, { ...stored(side), unitPrice: "40" }]);
        assert.deepEqual(statuses(planned), ["invalid"]);
        assert.match(planned[0].problem!, /^Wealthfolio has a transfer (in|out) of these units at ₹40 a unit on this day/);
        assert.deepEqual(importRows(planned, () => true), []);
      }
    }
  });

  test("an incomplete legacy merger cannot hide a prior gift trade, but confirmed trades can", () => {
    const combined = structuredClone(pair);
    combined.folios[1].schemes.unshift(scheme("B", [tx(giftOut.date, "SWITCH_OUT_MERGER", "-500.00", "-10.000", "50.0000")]));
    combined.folios[1].schemes[1].transactions.unshift(tx(giftIn.date, "SWITCH_IN_MERGER", "500.00", "10.000", "50.0000"));
    const earlier = planGifts(combined).find((t) => t.transaction.arriving)!.transaction.earlier!.map(stored);
    const purchase = earlier.filter((a) => a.activityType === "BUY");
    for (const nav of ["50.0000", null]) {
      const data = structuredClone(combined);
      data.folios[1].schemes[1].transactions[0].nav = nav;
      const planned = planGifts(data, purchase);
      assert.deepEqual(statuses(planned), ["invalid", "invalid"], `merger NAV ${nav}`);
      assert.match(planned[0].problem!, /^Wealthfolio has a purchase of these units at ₹50 a unit on this day/);
      assert.ok(planned[1].problem);
      assert.deepEqual(importRows(planned, () => true), []);
    }
    const complete = planGifts(combined, earlier);
    assert.deepEqual(statuses(complete), ["new", "existing"]);
    assert.deepEqual(importRows(complete, () => false).map((r) => r.activityType), ["TRANSFER_OUT", "TRANSFER_IN"]);
    combined.folios[1].schemes[1].transactions.push(tx(giftIn.date, "PURCHASE", "500.00", "10.000", "50.0000"));
    const current = planGifts(combined, earlier.filter((a) => ["BUY", "DEPOSIT"].includes(a.activityType)));
    assert.deepEqual(statuses(current), ["new", "new", "existing"]);
    assert.equal(current[0].problem, undefined);
  });

  test("a same-account pair stays skipped and checks actual prior gift entries before skipping", () => {
    const legs = importRows(planGifts(pair), () => false).map((r) => ({ ...r, accountId: ACCOUNT }));
    for (const sides of [[], [0], [1], [0, 1]]) {
      for (const [timeZone, change] of [
        ["Asia/Kolkata", {}], ["Asia/Kolkata", { unitPrice: "40" }], ["Asia/Kolkata", { comment: "Earlier gift" }],
        ["Asia/Kolkata", { date: "2024-06-02T20:30:00+00:00" as ApiDate }], ["America/Toronto", { sourceSystem: "CSV" }],
        ["Asia/Kolkata", { sourceSystem: "CSV", isUserModified: true, date: "2024-06-02T20:30:00+00:00" as ApiDate }],
      ] as const) {
        const existing = sides.map((i) => ({ ...stored(legs[i]), ...change }));
        const funds = fundsOf(pair);
        const entered = giftEntries(existing, funds, timeZone);
        const input = {
          target: (f: CasFolio, s: CasScheme) => ({ ...target(f, s), openingCovered: true }),
          alreadyImported: indexActivities(existing, funds).has,
          entered: (r: ActivityImport) => entered(r).length > 0,
        };
        const mapping = mapStatement(pair, input);
        assert.deepEqual(mapping.transactions, []);
        assert.equal(mapping.warnings.length, 2);
        for (const warning of mapping.warnings) {
          assert.equal(warning.leftOut, true);
          assert.match(warning.message, /^Both sides of this gift go to the same Wealthfolio account/);
          assert.equal(warning.message.includes("Wealthfolio has a transfer or trade"), sides.length > 0);
        }
        assert.deepEqual(mapStatement(pair, input), mapping, "a second read keeps the pair skipped");
      }
    }
  });
});

describe("transfers Wealthfolio's import could link", () => {
  // #435: the folios are made up.
  const [GIVER, RECEIVER, THIRD] = ["11111111", "33333333", "55555555"];
  const folio = (number: string, ...schemes: CasScheme[]) => ({ folio: number, amc: "Made-up Mutual Fund", name: null, PAN: "ABCDE1234F", KYC: null, PANKYC: null, schemes });
  /** A gift of 10 units at NAV 100 on one day, naming `other` as the folio on its other side. */
  const gift = (type: TransactionType, other: string) => tx("2024-06-03", type, type === "GIFT_OUT" ? "-1000.00" : "1000.00", type === "GIFT_OUT" ? "-10.000" : "10.000", "100.0000", {
    description: `Gifting of units, folio ${other}`, gift_folio: other,
  });
  /** Two unrelated gifts of one fund: out of one folio to a folio the statement doesn't have, and into another from one. */
  const unrelated = { ...statement(), folios: [folio(GIVER, scheme("A", [gift("GIFT_OUT", "99999999")])), folio(RECEIVER, scheme("A", [gift("GIFT_IN", "88888888")]))] };
  /** A gift between two folios, and an unrelated gift into a third. */
  const paired = {
    ...statement(),
    folios: [folio(GIVER, scheme("A", [gift("GIFT_OUT", RECEIVER)])), folio(RECEIVER, scheme("A", [gift("GIFT_IN", GIVER)])), folio(THIRD, scheme("A", [gift("GIFT_IN", "88888888")]))],
  };
  /** Each folio in its own account, with Wealthfolio's answer for the rows from `checker`. */
  const planTransfers = (data: CasData, existing: Stored[] = [], checker = check, only: (folio: CasFolio) => boolean = () => true) => {
    const funds = fundsOf(data);
    const activities = indexActivities(existing, funds);
    const mapping = mapStatement(data, {
      target: (f, s) => (only(f) ? { ...target(f, s), accountId: `account-${f.folio}`, openingCovered: true } : undefined),
      alreadyImported: activities.has,
      hasRecord: activities.hasRecord,
    });
    return planImport(mapping, existing, checker(rowsOf(mapping)), funds);
  };
  const outcomes = (planned: PlannedTransaction[]) => planned.map((t: PlannedTransaction) => [t.transaction.folio, t.status]);
  const sent = (planned: PlannedTransaction[]) => importRows(planned, () => false).map((r) => [r.activityType, r.accountId]);
  /** A purchase of the gift's units on its day in `folio`'s account, entered by hand. */
  const entered = (number: string) => stored({
    accountId: `account-${number}`, activityType: "BUY" as const satisfies ActivityType, date: "2024-06-03" as ApiDate, symbol: "a", exchangeMic: "XBOM", quantity: "10.000", unitPrice: "100", amount: "1000", currency: "INR",
  } as unknown as ActivityImport); // The fake row omits unused import flags.
  const RIVAL =
    "Wealthfolio's import could link this gift with another gift the other way on this day, with the same symbol and value, that may not be its other side, so it isn't imported. Check these gifts against the PDF, and enter by hand any that Wealthfolio doesn't have.";
  const RIVAL_PAIR =
    "Wealthfolio's import could link a side of this gift with another gift the other way on this day, with the same symbol and value, that isn't its other side, so neither side is imported. Check these gifts against the PDF, and enter by hand any that Wealthfolio doesn't have.";

  test("a gift left out as a possible hand entry keeps no other out, while two sendable gifts both stay out", () => {
    const both = planTransfers(unrelated);
    assert.deepEqual(both.map((t) => [t.transaction.folio, t.status, t.problem]), [[GIVER, "invalid", RIVAL], [RECEIVER, "invalid", RIVAL]]);
    assert.deepEqual(sent(both), []);
    // The receiving account has a purchase of those units that day, entered by hand. The plan
    // leaves out that gift and sends the other.
    const purchase = entered(RECEIVER);
    const withPurchase = planTransfers(unrelated, [purchase]);
    assert.deepEqual(outcomes(withPurchase), [[GIVER, "new"], [RECEIVER, "invalid"]]);
    assert.deepEqual(withPurchase[1].handEntry, { kind: "gift", ids: [purchase.id], names: "a purchase of these units at ₹100 a unit" });
    assert.equal(withPurchase[1].problem, handEnteredReason(withPurchase[1].handEntry));
    assert.deepEqual(sent(withPurchase), [["TRANSFER_OUT", `account-${GIVER}`]]);
    // So with one in the giving account.
    const sale = { ...entered(GIVER), activityType: "SELL" as const satisfies ActivityType };
    assert.deepEqual(outcomes(planTransfers(unrelated, [sale])), [[GIVER, "invalid"], [RECEIVER, "new"]]);
  });

  test("a gift Wealthfolio has keeps no other out, as the import links only what it saves together", () => {
    // Imported before the receiving folio was chosen, by this version or one without row IDs.
    const [given] = importRows(planTransfers(unrelated, [], check, (f: CasFolio) => f.folio === GIVER), () => false);
    for (const saved of [storedWithId(given), stored(given)]) {
      const planned = planTransfers(unrelated, [saved]);
      assert.deepEqual(outcomes(planned), [[GIVER, "existing"], [RECEIVER, "new"]]);
      assert.deepEqual(sent(planned), [["TRANSFER_IN", `account-${RECEIVER}`]]);
    }
  });

  test("a possible duplicate the user may import anyway is a rival; a row Wealthfolio refuses isn't", () => {
    const flagged = (rows: ActivityImport[]) => check(rows).map((r) => (r.accountId === `account-${RECEIVER}` ? { ...r, duplicateOfId: "activity-elsewhere" } : r));
    const duplicate = planTransfers(unrelated, [], flagged);
    assert.deepEqual(duplicate.map((t) => [t.transaction.folio, t.status, t.problem]), [[GIVER, "invalid", RIVAL], [RECEIVER, "invalid", RIVAL]]);
    assert.deepEqual(importRows(duplicate, () => true), []);
    const refused = planTransfers(unrelated, [], (rows) => check(rows, { [rows.find((r) => r.accountId === `account-${RECEIVER}`)!.lineNumber!]: "Not allowed." }));
    assert.deepEqual(outcomes(refused), [[GIVER, "new"], [RECEIVER, "invalid"]]);
    assert.equal(refused[1].problem, undefined);
  });

  test("a paired gift with a rival is left out whole, and keeps no other out if it may have been entered by hand", () => {
    const both = planTransfers(paired);
    assert.deepEqual(both.map((t) => [t.transaction.folio, t.transaction.receiving?.folio, t.status, t.problem]), [
      [GIVER, RECEIVER, "invalid", RIVAL_PAIR],
      [THIRD, undefined, "invalid", RIVAL],
    ]);
    // A hand entry in the receiving side's account keeps the pair out, and the other gift goes in.
    const pairLeftOut = planTransfers(paired, [entered(RECEIVER)]);
    assert.deepEqual(outcomes(pairLeftOut), [[GIVER, "invalid"], [THIRD, "new"]]);
    assert.match(pairLeftOut[0].problem!, /^Wealthfolio has a purchase of these units at ₹100 a unit on this day, perhaps entered by hand/);
    assert.deepEqual(sent(pairLeftOut), [["TRANSFER_IN", `account-${THIRD}`]]);
    // One in the third folio's account keeps that gift out, and the pair goes in.
    const singleLeftOut = planTransfers(paired, [entered(THIRD)]);
    assert.deepEqual(outcomes(singleLeftOut), [[GIVER, "new"], [THIRD, "invalid"]]);
    assert.deepEqual(sent(singleLeftOut), [["TRANSFER_OUT", `account-${GIVER}`], ["TRANSFER_IN", `account-${RECEIVER}`]]);
  });

  test("whatever Wealthfolio has or says about each side, the import never sends two transfers it could link from two transactions", () => {
    const conditions = ["none", "entered", "saved", "duplicate", "refused"];
    for (const data of [unrelated, paired]) {
      const folios = data.folios.map((f) => f.folio);
      const rows = planTransfers(data).flatMap((t) => t.rows.map((r) => r.activity));
      const combos = folios.reduce<string[][]>((all) => all.flatMap((combo) => conditions.map((c) => [...combo, c])), [[]]);
      for (const combo of combos) {
        const of = (row: ActivityImport) => combo[folios.indexOf(row.accountId.slice("account-".length))];
        const existing = rows.flatMap((row) => {
          if (of(row) === "saved") return [storedWithId(row)];
          return of(row) === "entered" ? [stored({ ...row, activityType: row.activityType === "TRANSFER_IN" ? "BUY" as const : "SELL" as const, amount: "1000" })] : [];
        });
        const checker = (checked: ActivityImport[]) => check(checked, Object.fromEntries(checked.filter((r: ActivityImport) => of(r) === "refused").map((r: ActivityImport) => [r.lineNumber, "Not allowed."])))
          .map((r) => (of(r) === "duplicate" ? { ...r, duplicateOfId: "activity-elsewhere" } : r));
        const planned = planTransfers(data, existing, checker);
        // Possible duplicates imported anyway, as the user may choose.
        const sends = planned.flatMap((t) => importRows([t], (d) => d.status === "duplicate").map((row) => ({ t, row })));
        for (const a of sends) assert.ok(sends.every((b) => a.t === b.t || !couldLink(a.row, b.row)), combo.join());
      }
    }
  });

  test("the import could link a transfer in and out of two accounts on one day, with one symbol, currency and value", () => {
    const out = { activityType: "TRANSFER_OUT" as const satisfies ActivityType, accountId: "a", date: "2024-06-03" as ApiDate, symbol: "INF1", exchangeMic: "XBOM", currency: "INR", quantity: "10.000", unitPrice: "100.0000" } as unknown as ActivityImport; // The fake row omits unused import flags.
    const into = { ...out, activityType: "TRANSFER_IN" as const satisfies ActivityType, accountId: "b" };
    assert.ok(couldLink(out, into));
    assert.ok(couldLink(into, out));
    for (const change of [
      // The value, units × price, or an amount when there is one.
      { quantity: "20", unitPrice: "50" },
      { quantity: "1", unitPrice: "1", amount: "1000.00" },
      // Symbols compared trimmed and in any case, whatever the exchange.
      { symbol: " inf1 ", exchangeMic: "XNSE" },
      // A blank currency is the account's.
      { currency: "" },
      // The day as written, whatever the time.
      { date: "2024-06-03T23:30:00-05:00" as ApiDate },
    ]) {
      assert.ok(couldLink(out, { ...into, ...change }), JSON.stringify(change));
    }
    for (const change of [
      { accountId: "a" }, { activityType: "TRANSFER_OUT" as const satisfies ActivityType }, { activityType: "BUY" as const satisfies ActivityType }, { date: "2024-06-04" as ApiDate }, { symbol: "INF2" }, { symbol: " " },
      { currency: "USD" }, { unitPrice: "100.0001" }, { unitPrice: "0" }, { unitPrice: null }, { quantity: undefined }, { amount: "0" },
    ]) {
      assert.ok(!couldLink(out, { ...into, ...change }), JSON.stringify(change));
    }
    // A figure or value rust_decimal can't hold exactly may round to any other.
    assert.ok(couldLink({ ...out, quantity: "1.000000000000001", unitPrice: "1.000000000000001" }, { ...into, quantity: "1.000000000000002", unitPrice: "1" }));
    assert.ok(couldLink({ ...out, quantity: "100000000000000000000000000000", unitPrice: "1" }, into));
    assert.ok(couldLink({ ...out, quantity: "10.0000000000000000000000000001" }, into));
    // Trailing zeros don't count.
    assert.ok(!couldLink({ ...out, quantity: "20.000000000000000000000000000000", unitPrice: "100" }, into));
  });
});

describe("transmission", () => {
  // #426: the folios are made up.
  const PREVIOUS = "44444444";
  const HEIR = "55555555";
  const passed = tx("2024-02-10", "TRANSMISSION_OUT", "-500.00", "-10.000", "50.0000", { description: "Transmission Out" });
  const received = tx("2024-02-10", "TRANSMISSION_IN", "500.00", "10.000", "50.0000", {
    description: `Purchase Transmission In From F. No. ${PREVIOUS} On 10/02/2024`,
  });
  const folio = (number: string, ...schemes: CasScheme[]) => ({ folio: number, amc: "Made-up Mutual Fund", name: null, PAN: "ABCDE1234F", KYC: null, PANKYC: null, schemes });
  const pair = { ...statement(), folios: [folio(PREVIOUS, scheme("A", [passed])), folio(HEIR, scheme("A", [received]))] };
  const alone = statement(scheme("A", [received]));
  /** Each folio in its own account. */
  const planMoves = (data: CasData, existing: Stored[] = [], bankAccountId: string | undefined = undefined) => {
    const funds = fundsOf(data);
    const activities = indexActivities(existing, funds);
    const mapping = mapStatement(data, {
      target: (f, s) => ({ ...target(f, s), accountId: `account-${f.folio}`, openingCovered: true, bankAccountId }),
      alreadyImported: activities.has,
      hasRecord: activities.hasRecord,
    });
    return { mapping, planned: planImport(mapping, existing, check(rowsOf(mapping)), funds) };
  };

  test("units received on their own go in once, as an external transfer in, and a second read finds them", () => {
    const { planned } = planMoves(alone);
    assert.deepEqual(statuses(planned), ["new"]);
    const sent = importRows(planned, () => false);
    assert.deepEqual(sent.map((r) => [r.activityType, r.isExternal, r.unitPrice]), [["TRANSFER_IN", true, "50.0000"]]);
    for (const store of [storedWithId, stored]) assert.deepEqual(statuses(planMoves(alone, sent.map(store)).planned), ["existing"], store.name);
  });

  test("both sides go in together, and one side or an unlinked pair is named as a transmission", () => {
    const sent = importRows(planMoves(pair).planned, () => false);
    assert.deepEqual(sent.map((r) => `${r.activityType} ${r.accountId}`), [`TRANSFER_OUT account-${PREVIOUS}`, `TRANSFER_IN account-${HEIR}`]);
    const linked = sent.map(storedWithId).map((a) => ({ ...a, sourceGroupId: "linked-1" }));
    assert.deepEqual(statuses(planMoves(pair, linked).planned), ["existing"]);
    const unlinked = planMoves(pair, sent.map(storedWithId)).planned;
    assert.deepEqual(statuses(unlinked), ["invalid"]);
    assert.equal(unlinked[0].problem,
      "Wealthfolio has both sides of this transmission, but they aren't linked to each other, so the receiving account doesn't have the previous holder's costs and purchase dates. Link the two transfers in Wealthfolio, or delete both and read the statement again.");
    const partly = "Wealthfolio has one side of this transmission from an earlier import but not the other, so neither is imported: Wealthfolio links the two only when they're imported together. To import the transmission, delete that side in Wealthfolio and read the statement again.";
    for (const side of sent) {
      const half = planMoves(pair, [storedWithId(side)]).planned;
      assert.deepEqual(statuses(half), ["invalid"]);
      assert.equal(half[0].problem, partly);
      // Linked with a transfer elsewhere, as the note for a transmission on its own suggests, deleting it deletes that one too.
      const saved = { ...storedWithId(side), sourceGroupId: "linked-elsewhere" };
      const elsewhere = { ...stored(side), id: "activity-elsewhere", accountId: "account-other", activityType: side.activityType === "TRANSFER_IN" ? "TRANSFER_OUT" as const : "TRANSFER_IN" as const, sourceGroupId: "linked-elsewhere" };
      const linkedHalf = planMoves(pair, [saved, elsewhere]).planned;
      const LINKED = `${partly} That side has a transfer link: if it's still linked with a transfer in another account, archived ones included, Wealthfolio deletes both sides, so check that one first, and unlink the two if it must be kept.`;
      assert.equal(linkedHalf[0].problem, LINKED);
      // Its other side may be in an archived account, which Wealthfolio hides from add-ons, so a link
      // with no other side in view still gets the warning.
      assert.equal(planMoves(pair, [saved]).planned[0].problem, LINKED);
    }
  });

  test("a transfer or trade of these units entered by hand keeps the transmission out, named as one", () => {
    const [row] = importRows(planMoves(alone).planned, () => false);
    for (const [change, found] of [
      [{ unitPrice: "40" }, "a transfer in of these units at ₹40 a unit"],
      [{ activityType: "BUY" as const satisfies ActivityType, unitPrice: "40", amount: "400.0000" }, "a purchase of these units at ₹40 a unit"],
    ] as const) {
      const existing = [{ ...stored(row), ...change }];
      const [t] = planMoves(alone, existing).planned;
      assert.equal(t.status, "invalid", JSON.stringify(change));
      assert.deepEqual(t.handEntry, { kind: "transmission", ids: [existing[0].id], names: found });
      assert.equal(t.problem,
        `Wealthfolio has ${found} on this day, perhaps entered by hand, so this transmission isn't imported. If that's how this transmission was entered, keep the activity, or delete it and any cash that came with it and read the statement again to import this transmission from the statement.`);
    }
    assert.match(handEnteredReason({ kind: "transmission", ids: ["a"], names: "x" }, 2),
      /so these 2 transmissions aren't imported\. If that's how these transmissions were entered/);
  });

  test("a purchase an earlier import saved from this transmission's row is found by its description, whatever amount the row printed", () => {
    // Releases up to 3.4.1 saved the row as a purchase, with the add-on's metadata. This statement
    // leaves the amount blank, so the row's old ID differs and its figures build no purchase.
    const legacy = importRows(planMoves(statement(scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType }]))).planned, () => false);
    const saved = (change: Partial<Stored> = {}) => legacy.map((r) => ({ ...storedWithId(r), metadata: { addons: { "cas-importer": r.metadata } }, ...change }));
    const blank = statement(scheme("A", [{ ...received, amount: null }]));
    const [held] = planMoves(blank, saved()).planned;
    assert.equal(held.status, "invalid");
    assert.equal(held.problem,
      "Wealthfolio has a purchase of these units at ₹50 a unit on this day, which an earlier import saved from this transmission's row, as releases up to 3.4.1 read it as a purchase, so it isn't imported. Check the PDF, then delete that purchase and its cash only after confirming the fund and checking that those rows came from this row, and read the statement again: unless something else keeps it out, Review then offers the transmission for import as a transfer. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.");
    assert.deepEqual(importRows([held], () => true), []);
    // Without that metadata, from another folio's row or one that doesn't name transmission, or on another day, it's another purchase.
    const other = (metadata: Record<string, unknown>) => ({ metadata: { addons: { "cas-importer": { ...legacy[0].metadata, ...metadata } } } });
    for (const change of [{ metadata: null as unknown as Stored["metadata"] }, other({ folio: "F2" }), other({ description: "Purchase" }), { date: "2024-02-11T00:00:00+00:00" as ApiDate }]) {
      assert.deepEqual(statuses(planMoves(blank, saved(change)).planned), ["new"], JSON.stringify(change));
    }
  });

  test("a saved transmission trade is found whatever spaces its folio number had, and isn't to be deleted when another row is matched with it", () => {
    const spaced = (folio: string, ...schemes: CasScheme[]) => ({ ...statement(), folios: [{ ...statement().folios[0], folio, schemes }] });
    const legacy = importRows(planMoves(spaced("91234567 / 12", scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType }]))).planned, () => false);
    const saved = legacy.map((r) => ({ ...storedWithId(r), accountId: "account-91234567/12", metadata: { addons: { "cas-importer": r.metadata } } }));
    const [held] = planMoves(spaced("91234567/12", scheme("A", [{ ...received, amount: null }])), saved).planned;
    assert.equal(held.status, "invalid");
    assert.match(held.problem!, /^Wealthfolio has a purchase of these units at ₹50 a unit on this day, which an earlier import saved from this transmission's row/);
    // Releases up to 3.4.1 saved the transmission as a purchase, then an equal purchase of another
    // fund that day. With the transmission's amount blank, that purchase's row ID is the old
    // transmission's, so it's matched with that trade, and deleting the trade would import it again.
    const bought = tx("2024-02-10", "PURCHASE", "500.00", "10.000", "50.0000", { description: "Purchase" });
    const before = importRows(planMoves(statement(scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType }]), scheme("B", [bought]))).planned, () => false);
    const kept = before.map((r) => ({ ...storedWithId(r), metadata: { addons: { "cas-importer": r.metadata } } }));
    const planned = planMoves(statement(scheme("A", [{ ...received, amount: null }]), scheme("B", [bought])), kept).planned;
    assert.deepEqual(statuses(planned), ["invalid", "existing"]);
    assert.equal(planned[0].problem,
      "Wealthfolio has a purchase of these units at ₹50 a unit on this day, which an earlier import saved from this transmission's row, as releases up to 3.4.1 read it as a purchase, so it isn't imported. Another row of this statement is matched with that purchase by its row ID, as the row IDs of this folio's day changed, so the add-on can't tell which saved rows belong to which row, and deleting that purchase would import the other row again. Check the PDF and this day's activities in Wealthfolio, and correct them by hand if they differ.");
    assert.deepEqual(importRows(planned, () => false), []);
  });

  test("a pair with one side in Wealthfolio names a trade saved for the other side too", () => {
    const blank = { ...pair, folios: [pair.folios[0], folio(HEIR, scheme("A", [{ ...received, amount: null }]))] };
    const [out] = importRows(planMoves(pair).planned, () => false);
    const legacy = importRows(planMoves({ ...statement(), folios: [folio(HEIR, scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType }]))] }).planned, () => false);
    const saved = [storedWithId(out), ...legacy.map((r) => ({ ...storedWithId(r), metadata: { addons: { "cas-importer": r.metadata } } }))];
    const [t] = planMoves(blank, saved).planned;
    assert.equal(t.status, "invalid");
    assert.match(t.problem!, /^Wealthfolio has one side of this transmission from an earlier import but not the other, .* Wealthfolio has a purchase of these units at ₹50 a unit on this day, which an earlier import saved from this transmission's row/);
  });

  test("a transmission whose row ID Wealthfolio has on another fund's transfer isn't counted as imported", () => {
    const saved = importRows(planMoves(alone).planned, () => false).map(storedWithId);
    // The same statement row, with another fund confirmed for it.
    const [t] = planMoves(statement(scheme("A", [received], { rta_code: "B" })), saved).planned;
    assert.equal(t.status, "invalid");
    assert.equal(t.problem,
      "Wealthfolio has a transfer of another fund saved with this transmission's row ID, perhaps this one imported before you confirmed another fund for it, or an equal transmission of another fund on this day, so it isn't imported. Check this day's transfers in Wealthfolio against the PDF and correct them by hand.");
    assert.deepEqual(importRows([t], () => true), []);
    // Its own fund's transfer is this transmission.
    assert.deepEqual(statuses(planMoves(alone, saved).planned), ["existing"]);
  });

  test("another fund's transfer under a pair's row ID holds the pair, though its other side is in Wealthfolio", () => {
    // Fund Z's receipt was saved alone; this statement lists fund B's equal pair instead, so B's
    // receipt has the ID Z's transfer was saved with.
    const out = importRows(planMoves({ ...statement(), folios: [folio(PREVIOUS, scheme("B", [passed]))] }).planned, () => false).map(storedWithId);
    const z = importRows(planMoves({ ...statement(), folios: [folio(HEIR, scheme("Z", [received]))] }).planned, () => false).map(storedWithId);
    const [t] = planMoves({ ...statement(), folios: [folio(PREVIOUS, scheme("B", [passed])), folio(HEIR, scheme("B", [received]))] }, [...out, ...z]).planned;
    assert.equal(t.status, "invalid");
    assert.match(t.problem!, /^Wealthfolio has a transfer of another fund saved with this transmission's row ID/);
  });

  test("a transmission held for another fund's transfer or an earlier trade takes no other row's activity by its values", () => {
    // Two folios' equal receipts in one account; the second folio's was entered by hand.
    const both = (first: CasTransaction) => ({ ...statement(), folios: [folio("F1", scheme("A", [first])), folio("F2", scheme("A", [received]))] });
    const planOne = (data: CasData, existing: ActivityDetails[]) => {
      const funds = fundsOf(data);
      const activities = indexActivities(existing, funds);
      const mapping = mapStatement(data, {
        target: (f, s) => ({ ...target(f, s), accountId: "account-1", openingCovered: true }),
        alreadyImported: activities.has,
        hasRecord: activities.hasRecord,
      });
      return planImport(mapping, existing, check(rowsOf(mapping)), funds);
    };
    const [secondRow] = importRows(planOne({ ...statement(), folios: [folio("F2", scheme("A", [received]))] }, []), () => false);
    const byHand = stored(secondRow);
    // Fund B's transfer under the first folio's row ID.
    const otherFund = importRows(planOne({ ...statement(), folios: [folio("F1", scheme("B", [received]))] }, []), () => false).map(storedWithId);
    const foreign = planOne(both(received), [...otherFund, byHand]);
    assert.deepEqual(statuses(foreign), ["invalid", "existing"]);
    assert.match(foreign[0].problem!, /^Wealthfolio has a transfer of another fund saved with this transmission's row ID/);
    assert.equal(foreign[1].rows[0].existingId, byHand.id);
    // The first folio's row saved by 3.4.1 as a purchase, with its description; this statement leaves the amount blank.
    const legacy = importRows(planOne({ ...statement(), folios: [folio("F1", scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType }]))] }, []), () => false)
      .map((r) => ({ ...storedWithId(r), metadata: { addons: { "cas-importer": r.metadata } } }));
    const traded = planOne(both({ ...received, amount: null }), [...legacy, byHand]);
    assert.deepEqual(statuses(traded), ["invalid", "existing"]);
    assert.match(traded[0].problem!, /^Wealthfolio has a purchase of these units at ₹50 a unit on this day, which an earlier import saved from this transmission's row/);
    assert.equal(traded[1].rows[0].existingId, byHand.id);
  });

  test("a pair held for one side takes no activity by its values on either side, and an earlier trade must have the row's NAV", () => {
    const THIRD = "66666666";
    // The giver's and a third folio's in one account, the heir's in another.
    const accounts = (f: CasFolio) => (f.folio === HEIR ? "account-2" : "account-1");
    const planWith = (data: CasData, existing: ActivityDetails[]) => {
      const funds = fundsOf(data);
      const activities = indexActivities(existing, funds);
      const mapping = mapStatement(data, {
        target: (f, s) => ({ ...target(f, s), accountId: accounts(f), openingCovered: true }),
        alreadyImported: activities.has,
        hasRecord: activities.hasRecord,
      });
      return planImport(mapping, existing, check(rowsOf(mapping)), funds);
    };
    const thirdOut = tx("2024-02-10", "TRANSMISSION_OUT", "-550.00", "-10.000", "55.0000", { description: "Transmission Out" });
    const data = { ...statement(), folios: [folio(PREVIOUS, scheme("A", [passed])), folio(HEIR, scheme("A", [received])), folio(THIRD, scheme("A", [thirdOut]))] };
    // Fund B's transfer under the heir's row ID, and the third folio's transfer out entered by hand at
    // the giver's figures.
    const otherFund = importRows(planWith({ ...statement(), folios: [folio(HEIR, scheme("B", [received]))] }, []), () => false).map(storedWithId);
    const [giverRow] = importRows(planWith({ ...statement(), folios: [folio(PREVIOUS, scheme("A", [passed]))] }, []), () => false);
    const byHand = stored(giverRow);
    const planned = planWith(data, [...otherFund, byHand]);
    assert.deepEqual(statuses(planned), ["invalid", "invalid"]);
    assert.match(planned[0].problem!, /^Wealthfolio has a transfer of another fund saved with this transmission's row ID/);
    assert.equal(planned[1].handEntry!.ids[0], byHand.id);
    assert.deepEqual(importRows(planned, () => true), []);
    // A trade an earlier version saved at another NAV isn't this transmission's.
    const legacy = importRows(planMoves(statement(scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType, nav: "55.0000", amount: "550.00" }]))).planned, () => false)
      .map((r) => ({ ...storedWithId(r), metadata: { addons: { "cas-importer": r.metadata } } }));
    assert.deepEqual(statuses(planMoves(statement(scheme("A", [{ ...received, amount: null }])), legacy).planned), ["new"]);
    // Unless the user edited its price since, which says nothing about the row.
    const edited = legacy.map((a) => (a.activityType === "BUY" ? { ...a, isUserModified: true } : a));
    const [held] = planMoves(statement(scheme("A", [{ ...received, amount: null, nav: "55.0000" }])), legacy).planned;
    assert.equal(held.status, "invalid");
    const [kept] = planMoves(statement(scheme("A", [{ ...received, amount: null }])), edited).planned;
    assert.equal(kept.status, "invalid");
    assert.match(kept.problem!, /which an earlier import saved from this transmission's row/);
  });

  test("a pair whose sides an earlier version saved as a sale and a purchase names both", () => {
    const withMetadata = (rows: ActivityImport[]) => rows.map((r: ActivityImport) => ({ ...storedWithId(r), metadata: { addons: { "cas-importer": r.metadata } } }));
    const sale = importRows(planMoves({ ...statement(), folios: [folio(PREVIOUS, scheme("A", [{ ...passed, type: "REDEMPTION" as const satisfies TransactionType }], { open: "10.000" }))] }).planned, () => false);
    const purchase = importRows(planMoves({ ...statement(), folios: [folio(HEIR, scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType }]))] }).planned, () => false);
    const blank = { ...statement(), folios: [folio(PREVIOUS, scheme("A", [{ ...passed, amount: null }])), folio(HEIR, scheme("A", [{ ...received, amount: null }]))] };
    const [t] = planMoves(blank, withMetadata([...sale, ...purchase])).planned;
    assert.equal(t.status, "invalid");
    assert.match(t.problem!, /^Wealthfolio has a sale of these units at ₹50 a unit on this day, .* Wealthfolio has a purchase of these units at ₹50 a unit on this day, /);
  });

  test("a purchase an earlier version imported for units received keeps them out instead of counting as imported", () => {
    // As releases up to 3.4.1 imported the row: casparser 1.4.1's purchase, with a transfer from the bank account.
    const legacy = importRows(planMoves(statement(scheme("A", [{ ...received, type: "PURCHASE" as const satisfies TransactionType }])), [], "bank-1").planned, () => false);
    assert.deepEqual(legacy.map((r) => r.activityType), ["BUY", "TRANSFER_IN", "TRANSFER_OUT"]);
    for (const saved of [legacy, legacy.slice(0, 1)]) {
      const { mapping, planned } = planMoves(alone, saved.map(storedWithId), "bank-1");
      assert.deepEqual(planned, []);
      assert.match(mapping.warnings[0].message,
        /^Wealthfolio may have this transmission as a trade from an earlier import, so it isn't imported\. A saved Wealthfolio row may be the purchase or cash from an earlier import of this transmission/);
    }
  });
});

describe("segregated portfolios", () => {
  const credit = (units: string) => tx("2024-02-16", "SEGREGATION", null, units, null, { description: "Creation of units - Segregated Portfolio" });
  const credited = (...units: string[]) => statement(
    scheme("M", [tx("2023-05-08", "PURCHASE", "1000.00", "100.000", "10.0000")]),
    scheme("S", units.map(credit), { scheme: "Made-up Credit Risk Fund - Segregated Portfolio 1 - Direct Plan - Growth" }),
  );
  const segregation = (rows: ActivityImport[]) => rows.filter((r) => r.symbol === "s");
  const handEntered = (found: string) =>
    `Wealthfolio has ${found} on this day, perhaps entered by hand, so this credit of segregated units isn't imported. If that's how this credit was entered, keep the activity, or delete it and any cash that came with it and read the statement again to import this credit from the statement.`;

  test("each credit goes in alone, and a second read finds them, all or some", () => {
    const data = credited("99.987", "0.013");
    const planned = plan(data);
    assert.deepEqual(statuses(planned), ["new", "new", "new"]);
    const sent = importRows(planned, () => false);
    assert.deepEqual(segregation(sent).map((r: ActivityImport) => [r.activityType, r.quantity, r.unitPrice, r.amount]), [["BUY", "99.987", undefined, "0"], ["BUY", "0.013", undefined, "0"]]);
    assert.deepEqual(statuses(plan(data, sent.map(stored))), ["existing", "existing", "existing"]);
    // An overlapping statement with one credit in Wealthfolio sends the other.
    const main = sent.filter((r) => r.symbol !== "s").map(stored);
    const [first, second] = segregation(sent);
    const partly = plan(data, [...main, stored(first)]);
    assert.deepEqual(statuses(partly), ["existing", "existing", "new"]);
    assert.deepEqual(segregation(importRows(partly, () => false)).map((r: ActivityImport) => r.quantity), [second.quantity]);
  });

  test("equal credits of a day each go in once, with their own IDs", () => {
    const data = credited("50.000", "50.000");
    const planned = plan(data);
    assert.deepEqual(statuses(planned), ["new", "new", "new"]);
    const sent = importRows(planned, () => false);
    assert.deepEqual(segregation(sent).map((r: ActivityImport) => [r.quantity, r.forceImport ?? false]), [["50.000", false], ["50.000", false]]);
    assert.deepEqual(statuses(plan(data, sent.map(storedWithId))), ["existing", "existing", "existing"]);
    // With one imported before the IDs, the other is new to the add-on.
    const main = sent.filter((r) => r.symbol !== "s").map(storedWithId);
    const one = plan(data, [...main, stored(segregation(sent)[0])]);
    assert.deepEqual(statuses(one), ["existing", "existing", "new"]);
  });

  test("without the rows' IDs in checkImport's answer, equal credits of a day each go in once too", () => {
    const data = credited("50.000", "50.000");
    const planned = planWithoutIds(data);
    assert.deepEqual(statuses(planned), ["new", "new", "new"]);
    const sent = importRows(planned, () => false);
    assert.deepEqual(segregation(sent).map((r: ActivityImport) => [r.quantity, r.forceImport ?? false]), [["50.000", false], ["50.000", false]]);
    // Wealthfolio stores both; a second read finds one for each.
    assert.deepEqual(statuses(planWithoutIds(data, sent.map(stored))), ["existing", "existing", "existing"]);
    // With only one in Wealthfolio, the other is new.
    const main = sent.filter((r) => r.symbol !== "s").map(stored);
    const one = planWithoutIds(data, [...main, stored(segregation(sent)[0])]);
    assert.deepEqual(statuses(one), ["existing", "existing", "new"]);
  });

  test("credits use gifts' date handling for manual entries, imports and edited imports", () => {
    for (const [timeZone, date, otherDay] of [
      ["Asia/Kolkata", "2024-02-16T20:30:00+00:00", "2024-02-17"],
      ["America/Toronto", "2024-02-16T01:00:00+00:00", "2024-02-15"],
    ] as const) {
      const data = credited("100.000");
      const transactions = data.folios[0].schemes[1].transactions;
      transactions.push({ ...transactions[0], date: otherDay as ApiDate });
      const [row] = segregation(importRows(plan(data), () => false));
      for (const [source, expected] of [
        [{ sourceSystem: "MANUAL" }, ["new", "new", "invalid"]],
        [{ sourceSystem: "CSV" }, ["new", "existing", "new"]],
        [{ sourceSystem: "CSV", isUserModified: true }, ["new", "invalid", "invalid"]],
      ] as const) {
        const existing = [{ ...stored(row), date: date as ApiDate, ...source }];
        const mapping = map(data, existing);
        inLocalTimeZones(() => {
          const planned = planImport(mapping, existing, check(rowsOf(mapping)), fundsOf(data), timeZone);
          assert.deepEqual(statuses(planned), expected, JSON.stringify({ timeZone, source }));
          assert.deepEqual(segregation(importRows(planned, (t) => t.status !== "existing")).map((r: ActivityImport) => r.date),
            source.sourceSystem === "MANUAL" ? ["2024-02-16"] : source.isUserModified ? [] : [otherDay]);
        });
      }
    }
  });

  test("a purchase or transfer in of this fund entered by hand that day keeps the day's new credits out", () => {
    const data = credited("99.987", "0.013");
    const [row] = segregation(importRows(plan(data), () => false));
    for (const [change, found] of [
      // Entered one by one, at another price or with a comment.
      [{ unitPrice: "10", amount: "999.8700" }, "a purchase of 99.987 units of this fund at ₹10 a unit"],
      [{ comment: "Segregated" }, 'a purchase of 99.987 units of this fund ("Segregated")'],
      [{ activityType: "TRANSFER_IN" as const satisfies ActivityType, unitPrice: "10", amount: null }, "a transfer in of 99.987 units of this fund at ₹10 a unit"],
      // Both credits entered as one.
      [{ quantity: "100.000" }, "a purchase of 100.000 units of this fund"],
      // Units grouped, with at least three decimals and every one entered.
      [{ quantity: "1234.5" }, "a purchase of 1,234.500 units of this fund"],
      [{ quantity: "1000.0001", unitPrice: "10" }, "a purchase of 1,000.0001 units of this fund at ₹10 a unit"],
    ] as const) {
      const planned = plan(data, [{ ...stored(row), ...change }]);
      assert.deepEqual(statuses(planned), ["new", "invalid", "invalid"], JSON.stringify(change));
      assert.deepEqual(planned.slice(1).map((t) => t.problem), [handEntered(found), handEntered(found)]);
      assert.deepEqual(segregation(importRows(planned, () => true)), []);
      // The fund's other rows go in as they would without it.
      assert.deepEqual(importRows(planned, () => true), importRows(plan(data), () => true).filter((r) => r.symbol !== "s"));
    }
    // One credit imported before, and the rest entered by hand: the imported one stays found.
    const credits = credited("99.000", "0.987", "0.013");
    const sent = segregation(importRows(plan(credits), () => false));
    const entered = { ...stored(sent[1]), quantity: "1.000" };
    const partly = plan(credits, [stored(sent[0]), entered]);
    assert.deepEqual(statuses(partly), ["new", "existing", "invalid", "invalid"]);
    assert.deepEqual(partly.slice(2).map((t) => t.problem), [handEntered("a purchase of 1.000 units of this fund"), handEntered("a purchase of 1.000 units of this fund")]);
    assert.equal(partly[1].handEntry, undefined);
    assert.deepEqual(partly.slice(2).map((t) => t.handEntry!.ids), [[entered.id], [entered.id]]);
    // Another day, account, fund or direction isn't a credit of this day.
    for (const change of [
      { date: "2024-02-17T00:00:00+00:00" as ApiDate },
      { accountId: "elsewhere" },
      otherFund(stored(row)),
      { activityType: "SELL" as const satisfies ActivityType },
    ]) {
      assert.deepEqual(statuses(plan(data, [{ ...stored(row), unitPrice: "10", ...change }])), ["new", "new", "new"], JSON.stringify(change));
    }
  });
  test("the hand-entry reason counts the credits left out and the activities that may be them", () => {
    const data = credited("3067.468", "0.013");
    const [first, second] = segregation(importRows(plan(data), () => false));
    const copy = (row: ActivityImport) => ({ ...stored(row), unitPrice: "0", comment: "made-up copy" });
    const one = plan(data, [copy(second)]);
    const both = [copy(second), copy(first)];
    const two = plan(data, both);
    assert.deepEqual(statuses(two), ["new", "invalid", "invalid"]);
    for (const t of two.slice(1)) {
      assert.deepEqual(t.handEntry, {
        kind: "credit",
        ids: both.map((a) => a.id),
        names: 'a purchase of 0.013 units of this fund at ₹0 a unit ("made-up copy") and a purchase of 3,067.468 units of this fund at ₹0 a unit ("made-up copy")',
      });
      assert.equal(t.problem, handEnteredReason(t.handEntry));
    }
    for (const [entry, count, expected] of [
      [one[1].handEntry, 1, 'Wealthfolio has a purchase of 0.013 units of this fund at ₹0 a unit ("made-up copy") on this day, perhaps entered by hand, so this credit of segregated units isn\'t imported. If that\'s how this credit was entered, keep the activity, or delete it and any cash that came with it and read the statement again to import this credit from the statement.'],
      [one[1].handEntry, 2, 'Wealthfolio has a purchase of 0.013 units of this fund at ₹0 a unit ("made-up copy") on this day, perhaps entered by hand, so these 2 credits of segregated units aren\'t imported. If that\'s how these credits were entered, keep the activity, or delete it and any cash that came with it and read the statement again to import these credits from the statement.'],
      [two[1].handEntry, 1, 'Wealthfolio has a purchase of 0.013 units of this fund at ₹0 a unit ("made-up copy") and a purchase of 3,067.468 units of this fund at ₹0 a unit ("made-up copy") on this day, perhaps entered by hand, so this credit of segregated units isn\'t imported. If that\'s how this credit was entered, keep the activities, or delete them and any cash that came with them and read the statement again to import this credit from the statement.'],
      [two[1].handEntry, 2, 'Wealthfolio has a purchase of 0.013 units of this fund at ₹0 a unit ("made-up copy") and a purchase of 3,067.468 units of this fund at ₹0 a unit ("made-up copy") on this day, perhaps entered by hand, so these 2 credits of segregated units aren\'t imported. If that\'s how these credits were entered, keep the activities, or delete them and any cash that came with them and read the statement again to import these credits from the statement.'],
    ] as const) {
      assert.equal(handEnteredReason(entry!, count), expected);
    }
  });
});

describe("bonus allotments", () => {
  // casparser 1.5.0's BONUS rows, beside a purchase of another fund.
  const bonus = (units: string, extra: Partial<CasTransaction> = {}) => tx("2024-01-10", "BONUS", null, units, null, { description: "Bonus", ...extra });
  const allotted = (...rows: (string | CasTransaction)[]) => statement(
    scheme("M", [tx("2023-05-08", "PURCHASE", "1000.00", "100.000", "10.0000")]),
    scheme("B", rows.map((row) => (typeof row === "string" ? bonus(row) : row))),
  );
  const bonuses = (rows: ActivityImport[]) => rows.filter((r) => r.symbol === "b");
  const handEntered = (found: string, count = 1) => count > 1
    ? `Wealthfolio has ${found} on this day, perhaps entered by hand, so these ${count} bonus allotments aren't imported. If that's how these allotments were entered, keep the activity, or delete it and any cash that came with it and read the statement again to import these allotments from the statement.`
    : `Wealthfolio has ${found} on this day, perhaps entered by hand, so this bonus allotment isn't imported. If that's how this allotment was entered, keep the activity, or delete it and any cash that came with it and read the statement again to import this allotment from the statement.`;

  test("each allotment goes in as a purchase at ₹0 once, and a second read finds it written either way", () => {
    const data = allotted("10.000", "10.000");
    const planned = plan(data);
    assert.deepEqual(statuses(planned), ["new", "new", "new"]);
    const sent = importRows(planned, () => false);
    assert.deepEqual(bonuses(sent).map((r: ActivityImport) => [r.activityType, r.quantity, r.unitPrice, r.amount]), [["BUY", "10.000", undefined, "0"], ["BUY", "10.000", undefined, "0"]]);
    // The same allotments printed with ₹0, by ID and before the IDs.
    const zero = allotted(bonus("10.000", { amount: "0.00" }), bonus("10.000", { amount: "0" }));
    for (const store of [storedWithId, stored]) {
      assert.deepEqual(statuses(plan(zero, sent.map(store))), ["existing", "existing", "existing"], store.name);
      const main = sent.filter((r) => r.symbol !== "b").map(store);
      assert.deepEqual(statuses(plan(zero, [...main, store(bonuses(sent)[0])])), ["existing", "existing", "new"], store.name);
    }
  });

  test("a purchase or transfer in that may be the allotment entered by hand keeps it out, but an ordinary purchase doesn't", () => {
    const data = allotted("10.000");
    const [row] = bonuses(importRows(plan(data), () => false));
    for (const [change, found] of [
      // Its units, at a price or with a comment.
      [{ unitPrice: "25", amount: "250.0000" }, "a purchase of 10.000 units of this fund at ₹25 a unit"],
      [{ comment: "Bonus" }, 'a purchase of 10.000 units of this fund ("Bonus")'],
      [{ activityType: "TRANSFER_IN" as const satisfies ActivityType, unitPrice: "25", amount: null }, "a transfer in of 10.000 units of this fund at ₹25 a unit"],
      // Other units at no cost.
      [{ quantity: "12.000", comment: "Bonus" }, 'a purchase of 12.000 units of this fund ("Bonus")'],
    ] as const) {
      const planned = plan(data, [{ ...stored(row), ...change }]);
      assert.deepEqual(statuses(planned), ["new", "invalid"], JSON.stringify(change));
      assert.equal(planned[1].problem, handEntered(found));
      assert.equal(planned[1].handEntry!.kind, "bonus");
      assert.deepEqual(bonuses(importRows(planned, () => true)), []);
    }
    // A paid purchase of other units is an ordinary purchase; so is anything on another day, in another account or fund, or a sale.
    for (const change of [
      { quantity: "50.000", unitPrice: "25", amount: "1250.0000" },
      { quantity: "50.000", fee: "0.50" },
      { quantity: "50.000", tax: "0.05" },
      { date: "2024-01-11T00:00:00+00:00" as ApiDate, unitPrice: "25" },
      { accountId: "elsewhere", unitPrice: "25" },
      { ...otherFund(stored(row)), unitPrice: "25" },
      { activityType: "SELL" as const satisfies ActivityType, unitPrice: "25" },
    ]) {
      assert.deepEqual(statuses(plan(data, [{ ...stored(row), ...change }])), ["new", "new"], JSON.stringify(change));
    }
    // The day's allotments, entered as one at a price, keep both out.
    const two = allotted("6.000", "4.000");
    const [first] = bonuses(importRows(plan(two), () => false));
    const together = plan(two, [{ ...stored(first), quantity: "10.000", unitPrice: "25", amount: "250.0000" }]);
    assert.deepEqual(statuses(together), ["new", "invalid", "invalid"]);
    assert.deepEqual(together.slice(1).map((t) => t.problem), [1, 2].map(() => handEntered("a purchase of 10.000 units of this fund at ₹25 a unit")));
    assert.equal(handEnteredReason(together[1].handEntry!, 2), handEntered("a purchase of 10.000 units of this fund at ₹25 a unit", 2));
    // Once one is imported, the other's units alone count.
    const sent = bonuses(importRows(plan(two), () => false));
    const after = plan(two, [storedWithId(sent[0]), { ...stored(first), quantity: "10.000", unitPrice: "25", amount: "250.0000" }]);
    assert.deepEqual(statuses(after), ["new", "existing", "new"]);
  });

  test("an unbalanced fund holds its bonus, and a saved lot still matches after a partial adjustment", () => {
    const data = allotted("10.000");
    const [row] = bonuses(importRows(plan(data), () => false));
    const edited = { ...storedWithId(row), quantity: "6.000", isUserModified: true };
    assert.deepEqual(statuses(plan(data, [edited])), ["new", "existing"]);
    assert.deepEqual(statuses(plan(data)), ["new", "new"], "Deleting the lot permits the overlapping statement to offer it again");

    data.folios[0].schemes[1].close = "12.000";
    assert.deepEqual(statuses(plan(data)), ["new", "held"]);
    assert.deepEqual(bonuses(importRows(plan(data), () => true)), []);
    assert.deepEqual(statuses(plan(data, [edited])), ["new", "existing"]);
  });

  test("the day's allotments entered as one keep out an allotment beside one in a held fund", () => {
    // Two folios of one fund in one account; the second's rows don't add up, so it's planned on its own.
    const data = allotted("6.000");
    data.folios.push({ ...data.folios[0], folio: "F2", schemes: [scheme("B", [bonus("4.000")], { close: "5.000", close_calculated: "4.000" })] });
    assert.deepEqual(statuses(plan(data)), ["new", "new", "held"]);
    const [first] = bonuses(importRows(plan(data), () => false));
    const planned = plan(data, [{ ...stored(first), quantity: "10.000", unitPrice: "25", amount: "250.0000" }]);
    assert.deepEqual(statuses(planned), ["new", "invalid", "invalid"]);
    assert.equal(planned[1].problem, handEntered("a purchase of 10.000 units of this fund at ₹25 a unit"));
    assert.deepEqual(bonuses(importRows(planned, () => true)), []);
  });

  test("a day's bonus subtotal entered for just the held or unheld allotments still counts", () => {
    const data = allotted("6.000", "4.000");
    data.folios.push({ ...data.folios[0], folio: "F2", schemes: [scheme("B", [bonus("5.000"), bonus("7.000")], { close: "13.000", close_calculated: "12.000" })] });
    const [first] = bonuses(rowsOf(map(data)));
    for (const [units, price, amount, expected] of [
      ["10.000", "25", "250.00", ["new", "invalid", "invalid", "held", "held"]],
      ["12.000", "20", "240.00", ["new", "new", "new", "invalid", "invalid"]],
    ] as const) {
      const saved = { ...stored(first), quantity: units, unitPrice: price, amount };
      assert.deepEqual(statuses(plan(data, [saved])), expected, units);
    }
  });

  test("allotments use gifts' date handling for manual entries, imports and edited imports", () => {
    for (const [timeZone, date, otherDay] of [
      ["Asia/Kolkata", "2024-01-10T20:30:00+00:00", "2024-01-11"],
      ["America/Toronto", "2024-01-10T01:00:00+00:00", "2024-01-09"],
    ] as const) {
      const data = allotted("10.000", bonus("10.000", { date: otherDay as ApiDate }));
      const [row] = bonuses(importRows(plan(data), () => false));
      for (const [source, expected] of [
        [{ sourceSystem: "MANUAL" }, ["new", "new", "invalid"]],
        [{ sourceSystem: "CSV" }, ["new", "existing", "new"]],
        [{ sourceSystem: "CSV", isUserModified: true }, ["new", "invalid", "invalid"]],
      ] as const) {
        const existing = [{ ...stored(row), date: date as ApiDate, ...source }];
        const mapping = map(data, existing);
        inLocalTimeZones(() => {
          const planned = planImport(mapping, existing, check(rowsOf(mapping)), fundsOf(data), timeZone);
          assert.deepEqual(statuses(planned), expected, JSON.stringify({ timeZone, source }));
        });
      }
    }
  });
});

test("a held purchase cannot hide a possible hand entry for an unheld gift, credit or bonus", () => {
  const paid = tx("2024-02-16", "PURCHASE", "250.00", "10.000", "25.0000");
  const existing = rowsOf(map(statement(scheme("A", [paid])))).map((row) => ({ ...stored(row), sourceSystem: "MANUAL" }));
  for (const [row, kind] of [
    [tx(paid.date, "GIFT_IN", "500.00", "10.000", "50.0000"), "gift"],
    [tx(paid.date, "SEGREGATION", null, "11.000"), "credit"],
    [tx(paid.date, "BONUS", null, "10.000"), "bonus"],
  ] as const) {
    const name = kind === "credit" ? "Made-up Fund - Segregated Portfolio 1" : "Made-up Fund";
    const data = statement(scheme("A", [row], { scheme: name }));
    data.folios.push({ ...data.folios[0], folio: "F2", schemes: [scheme("A", [paid], { scheme: name, close: "11.000", close_calculated: "10.000" })] });
    assert.deepEqual(statuses(plan(data)), ["new", "held"], kind);
    const planned = plan(data, existing);
    assert.deepEqual(statuses(planned), ["invalid", "existing"], kind);
    assert.equal(planned[0].handEntry!.kind, kind);
    assert.deepEqual(planned[0].handEntry!.ids, [existing[0].id]);
    assert.equal(planned[1].rows[0].existingId, existing[0].id);
    assert.deepEqual(importRows(planned, () => true), []);
  }
});

describe("bank account", () => {
  const BANK = "bank-1";
  const banked = (data: CasData, existing: Stored[] = [], errors: Record<number, string> = {}) => plan(data, existing, errors, BANK);
  const redemption = (date: string, amount = "-3000.00") => tx(date, "REDEMPTION", amount, "-61.000", "49.1803");
  const data = statement(
    scheme("A", [...sip("2023-04-10"), redemption("2023-06-01")]),
    scheme("B", [tx("2023-12-28", "DIVIDEND_PAYOUT", "7276.48")]),
  );
  const rowText = (r: ActivityImport) => `${r.activityType} ${r.accountId}`;

  /** Wealthfolio 3.11.0's link_imported_transfer_pairs: each transfer in takes the first unused transfer out in another account with the same day, currency, symbol and amount. */
  function linkedPairs(rows: ActivityImport[]) {
    const key = (r: ActivityImport) => [r.date, r.currency, r.symbol, r.amount].join("|");
    const used = new Set();
    return rows.flatMap((r: ActivityImport, i: number) => {
      if (r.activityType !== "TRANSFER_IN") return [];
      const j = rows.findIndex((o: ActivityImport, k: number) => o.activityType === "TRANSFER_OUT" && !used.has(k) && key(o) === key(r) && o.accountId !== r.accountId);
      if (j < 0) return [];
      used.add(j);
      return [[Math.min(i, j), Math.max(i, j)]];
    });
  }

  test("purchases, redemptions and payouts move cash between the bank and the fund account", () => {
    const rows = importRows(banked(data), () => false);
    assert.deepEqual(rows.map(rowText), [
      "BUY account-1", "TRANSFER_IN account-1", "TRANSFER_OUT bank-1",
      "SELL account-1", "TRANSFER_OUT account-1", "TRANSFER_IN bank-1",
      "DIVIDEND account-1", "TRANSFER_OUT account-1", "TRANSFER_IN bank-1",
    ]);
    assert.deepEqual(linkedPairs(rows), [[1, 2], [4, 5], [7, 8]]);
  });

  test("each transaction's legs link to each other, even when another moves the same amount the same day", () => {
    // A purchase in one folio and a redemption of the same amount in another, on one day.
    const twin = statement(
      scheme("A", sip("2023-04-10", "5000.00", "100.000", "50.0000")),
      scheme("B", [tx("2023-04-10", "REDEMPTION", "-5000.25", "-100.005", "50.0000")]),
    );
    const mapping = mapStatement(twin, {
      target: (folio, s) => ({ ...target(folio, s), accountId: `account-${s.scheme}`, openingCovered: true, bankAccountId: BANK }),
      alreadyImported: () => false,
    });
    const rows = rowsOf(mapping);
    assert.equal(new Set(rows.filter((r) => r.activityType.startsWith("TRANSFER")).map((r) => r.amount)).size, 1);
    assert.deepEqual(linkedPairs(rows), [[1, 2], [4, 5]]);
  });

  test("a v1 import's deposits and withdrawals are the transactions' cash", () => {
    const v1 = importRows(plan(data), () => false).map(stored);
    const planned = banked(data, v1);
    assert.deepEqual(statuses(planned), ["existing", "existing", "existing"]);
    assert.deepEqual(planned.map((t) => t.rows[1].existingType), ["DEPOSIT", "WITHDRAWAL", "WITHDRAWAL"]);
    assert.ok(planned.every((t) => t.rows[2].existingId === undefined), "the bank's side isn't looked for");
    assert.deepEqual(importRows(planned, () => false), []);
    // And the other way round, once the bank account is no longer chosen.
    const transfers = importRows(banked(data), () => false).map(stored);
    assert.deepEqual(statuses(plan(data, transfers)), ["existing", "existing", "existing"]);
  });

  test("a second import finds the transfers, and the bank's side doesn't matter once the fund's is in", () => {
    const rows = importRows(banked(data), () => false).map(stored);
    assert.deepEqual(statuses(banked(data, rows)), ["existing", "existing", "existing"]);
    // A reused bank row keeps its own day and amount.
    const fundSide = rows.filter((r) => r.accountId !== BANK);
    const bankSide = rows.filter((r) => r.accountId === BANK).map((r) => ({ ...r, amount: "1", date: "2023-01-01T00:00:00+00:00" as ApiDate }));
    assert.deepEqual(statuses(banked(data, [...fundSide, ...bankSide])), ["existing", "existing", "existing"]);
  });

  test("a bank transfer Wealthfolio already has makes a new transaction a possible duplicate", () => {
    const [, , bankLeg] = importRows(banked(statement(scheme("A", sip("2023-04-10")))), () => false);
    const planned = banked(statement(scheme("B", sip("2023-04-10"))), [stored(bankLeg)]);
    assert.equal(planned[0].status, "duplicate");
    assert.ok(planned[0].rows[2].existingId);
  });

  test("reusing a bank row sends only the trade", () => {
    const planned = banked(data);
    assert.deepEqual(importRows(planned, () => false, (t) => t === planned[1]).map(rowText), [
      "BUY account-1", "TRANSFER_IN account-1", "TRANSFER_OUT bank-1",
      "SELL account-1",
      "DIVIDEND account-1", "TRANSFER_OUT account-1", "TRANSFER_IN bank-1",
    ]);
  });

  // These entries omit API fields the tests don't use.
  const bankRow = (activityType: ActivityType, amount: string, date: string, extra: Partial<Omit<ActivityDetails, "date">> & { date?: string } = {}): ActivityDetails => ({
    id: `bank-${++id}`, accountId: BANK, activityType, subtype: null, status: "POSTED" as const satisfies ActivityStatus, date: `${date}T00:00:00+00:00` as ApiDate,
    quantity: null, unitPrice: null, amount, fee: null, currency: "INR", needsReview: false, comment: "ACH D- FUND HOUSE",
    assetId: "", assetSymbol: "", ...extra,
  } as unknown as ActivityDetails);

  test("bank rows that may be a transaction's bank side", () => {
    // The statement prints ₹4,999.75 after ₹0.25 stamp duty; the bank paid ₹5,000.
    const purchase = statement(scheme("A", sip("2023-04-10")));
    const [t] = banked(purchase);
    const ids = (rows: ActivityDetails[]) => bankCandidates(t, rows, "UTC").map((r) => r.amount);
    assert.equal(t.transaction.cash!.amount, "5000.018");
    assert.deepEqual(ids([bankRow("WITHDRAWAL", "5000.00", "2023-04-08"), bankRow("TRANSFER_OUT", "5000.02", "2023-04-17"), bankRow("WITHDRAWAL", "4999.75", "2023-04-03")]), ["5000.00", "5000.02", "4999.75"]);
    assert.deepEqual(ids([
      bankRow("DEPOSIT", "5000.00", "2023-04-10"),
      bankRow("WITHDRAWAL", "5000.01", "2023-04-10"),
      bankRow("WITHDRAWAL", "5000.00", "2023-04-18"),
      bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { accountId: "account-1" }),
      bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { status: "DRAFT" as const satisfies ActivityStatus }),
      bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { currency: "USD" }),
      bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { assetSymbol: "FUND" }),
    ]), [], "other directions, amounts, days, accounts, statuses, currencies and assets");
    // A redemption printed before STT is paid in without it.
    const [sale] = banked(statement(scheme("A", [redemption("2023-06-01"), tx("2023-06-01", "STT_TAX", "0.03")])));
    assert.deepEqual(bankCandidates(sale, [bankRow("DEPOSIT", "2999.97", "2023-06-03"), bankRow("WITHDRAWAL", "2999.97", "2023-06-03")], "UTC").map((r) => r.activityType), ["DEPOSIT"]);
    // Existing transactions and those without a bank account have nothing to match.
    const existing = importRows(banked(purchase), () => false).map(stored);
    assert.deepEqual(bankCandidates(banked(purchase, existing)[0], [bankRow("WITHDRAWAL", "5000.00", "2023-04-10")], "UTC"), []);
    assert.deepEqual(bankCandidates(plan(purchase)[0], [bankRow("WITHDRAWAL", "5000.00", "2023-04-10")], "UTC"), []);
  });

  test("each bank row is offered for one transaction, closest days first, and linked transfers never", () => {
    const planned = banked(statement(scheme("A", [...sip("2023-04-05", "5000.00", "100.000", "49.9975"), ...sip("2023-04-06", "5000.00", "100.000", "49.9975")])));
    const early = bankRow("WITHDRAWAL", "5000.00", "2023-04-04");
    const same = bankRow("WITHDRAWAL", "5000.00", "2023-04-06");
    const linked = bankRow("TRANSFER_OUT", "5000.00", "2023-04-05");
    const matches = bankMatches(planned, [early, same, linked], new Set([linked.id]), "UTC");
    assert.equal(matches.get(planned[1]), same);
    assert.equal(matches.get(planned[0]), early);
    assert.equal(bankMatches(planned, [same], new Set(), "UTC").size, 1);
  });

  test("an entry's days: an untouched import's UTC day, a form entry's day in the timezone, and either for an edited import", () => {
    // 02:00 on 9 Apr in India; the second instant is 20:00 on 8 Apr in Toronto.
    const date = "2023-04-08T20:30:00+00:00";
    const toronto = "2023-04-09T00:00:00+00:00";
    inLocalTimeZones(() => {
      assert.deepEqual(entryDays({ date: date as ApiDate, sourceSystem: "MANUAL" }, "Asia/Kolkata"), ["2023-04-09"]);
      assert.deepEqual(entryDays({ date: date as ApiDate }, "Asia/Kolkata"), ["2023-04-09"]);
      assert.deepEqual(entryDays({ date: date as ApiDate, sourceSystem: "YAHOO", isUserModified: false }, "Asia/Kolkata"), ["2023-04-09"]);
      assert.deepEqual(entryDays({ date: date as ApiDate, sourceSystem: "CSV", isUserModified: false }, "Asia/Kolkata"), ["2023-04-08"]);
      assert.deepEqual(entryDays({ date: date as ApiDate, sourceSystem: "CSV", isUserModified: true }, "Asia/Kolkata"), ["2023-04-09", "2023-04-08"]);
      assert.deepEqual(entryDays({ date: toronto as ApiDate, sourceSystem: "CSV", isUserModified: false }, "America/Toronto"), ["2023-04-09"]);
      assert.deepEqual(entryDays({ date: toronto as ApiDate, sourceSystem: "CSV", isUserModified: true }, "America/Toronto"), ["2023-04-08", "2023-04-09"]);
      assert.deepEqual(entryDays({ date: toronto as ApiDate, sourceSystem: "MANUAL" }, "America/Toronto"), ["2023-04-08"]);
      // An edited import on the same day both ways has one.
      assert.deepEqual(entryDays({ date: "2023-04-09T04:00:00+00:00" as ApiDate, sourceSystem: "CSV", isUserModified: true }, "America/Toronto"), ["2023-04-09"]);
    });
  });

  test("a bank entry from Wealthfolio's form is within 7 days by its day in Wealthfolio's timezone", () => {
    // The SIP's bank row is on 10 Apr.
    const [t] = banked(statement(scheme("A", sip("2023-04-10"))));
    const form = (date: string) => bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { date: date as ApiDate, sourceSystem: "MANUAL" });
    const offered = (rows: ActivityDetails[], timeZone: string) => bankCandidates(t, rows, timeZone).map((r) => bankDay(r, t, timeZone));
    inLocalTimeZones(() => {
      // Made at 03:00 on 3 and 17 Apr in India, 7 days before and after, and at 03:00 on 18 Apr, 8 days after.
      const india = [form("2023-04-02T21:30:00+00:00"), form("2023-04-16T21:30:00+00:00"), form("2023-04-17T21:30:00+00:00")];
      assert.deepEqual(offered(india, "Asia/Kolkata"), ["2023-04-03", "2023-04-17"]);
      // Made at 21:00 on 2 Apr in Toronto, 8 days before, and on 17 Apr, 7 days after.
      const toronto = [form("2023-04-03T01:00:00+00:00"), form("2023-04-18T01:00:00+00:00")];
      assert.deepEqual(offered(toronto, "America/Toronto"), ["2023-04-17"]);
      // A bank statement's import keeps the day its row gave, its UTC day, at UTC midnight: 3 Apr,
      // not 2 Apr in Toronto, and 18 Apr is 8 days after.
      const imported = (date: string, extra: Partial<Omit<Stored, "date">> & { date?: ApiDate } = {}) => bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { date: date as ApiDate, sourceSystem: "CSV", isUserModified: false, ...extra });
      assert.deepEqual(offered([imported("2023-04-03T00:00:00+00:00"), imported("2023-04-18T00:00:00+00:00")], "America/Toronto"), ["2023-04-03"]);
      // Edited in the form, it may be on either: one whose date wasn't changed keeps 3 Apr, and one
      // moved to 17 Apr at 20:00 in Toronto, stored on 18 Apr in UTC, is on 17 Apr.
      const edited = { isUserModified: true };
      assert.deepEqual(offered([imported("2023-04-03T00:00:00+00:00", edited), imported("2023-04-18T00:00:00+00:00", edited)], "America/Toronto"),
        ["2023-04-03", "2023-04-17"]);
    });
  });

  test("the closest bank entry for each transaction goes by each entry's day in Wealthfolio's timezone", () => {
    const planned = banked(statement(scheme("A", [...sip("2023-04-05", "5000.00", "100.000", "49.9975"), ...sip("2023-04-06", "5000.00", "100.000", "49.9975")])));
    for (const [timeZone, made] of [
      // Made at 02:00 on 6 Apr in India, and at 21:00 on 5 Apr in Toronto.
      ["Asia/Kolkata", "2023-04-05T20:30:00+00:00"],
      ["America/Toronto", "2023-04-06T01:00:00+00:00"],
    ] as const) {
      const form = bankRow("WITHDRAWAL", "5000.00", "2023-04-05", { date: made as ApiDate, sourceSystem: "MANUAL" });
      // Imported from a bank statement for the other day, at UTC midnight.
      const other = timeZone === "Asia/Kolkata" ? "2023-04-05" : "2023-04-06";
      const imported = bankRow("WITHDRAWAL", "5000.00", other, { sourceSystem: "CSV", isUserModified: false });
      const matches = bankMatches(planned, [form, imported], new Set(), timeZone);
      const [first, second] = timeZone === "Asia/Kolkata" ? [imported, form] : [form, imported];
      assert.equal(matches.get(planned[0]), first, timeZone);
      assert.equal(matches.get(planned[1]), second, timeZone);
    }
  });

  test("equally close bank entries are ordered by their bank day, keeping input order on the same day", () => {
    const [t] = banked(statement(scheme("A", sip("2023-04-10"))));
    const form = bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { date: "2023-04-11T01:00:00Z" as ApiDate, sourceSystem: "MANUAL" });
    const imported = bankRow("WITHDRAWAL", "5000.00", "2023-04-10", { sourceSystem: "CSV" });
    assert.equal(bankMatches([t], [form, imported], new Set(), "America/Toronto").get(t), form);
    const earlier = { ...form, date: "2023-04-10T01:00:00Z" as ApiDate }; // 21:00 on 9 Apr in Toronto.
    const later = { ...imported, date: "2023-04-11T00:00:00Z" as ApiDate };
    assert.equal(bankMatches([t], [later, earlier], new Set(), "America/Toronto").get(t), earlier);
  });

  test("using a bank row adds the fund's transfer, changes a withdrawal into a transfer and links them", async () => {
    const data = statement(scheme("A", sip("2023-04-10")));
    const [t] = banked(data);
    const calls: unknown[][] = [];
    const api = {
      create: async (a: Create) => (calls.push(["create", a]), { id: "fund-leg" }),
      update: async (a: ActivityUpdate) => void calls.push(["update", a]),
      linkTransfer: async (a: string, b: string) => void calls.push(["link", a, b]),
    } as unknown as LinkApi; // The fake API returns only what the test reads.
    const withdrawal = bankRow("WITHDRAWAL", "5000.00", "2023-04-08");
    assert.deepEqual(await linkBankRow(api, t, withdrawal, "UTC"), { fundId: "fund-leg", converted: true, linked: true });
    const sourceRecordId = `${RECORD_PREFIX}${t.transaction.cash!.sourceRecordId}`;
    assert.deepEqual(calls, [
      ["create", {
        accountId: "account-1", activityType: "TRANSFER_IN" as const satisfies ActivityType, activityDate: "2023-04-10", amount: "5000.018", currency: "INR",
        sourceRecordId,
        metadata: { addons: { "cas-importer": t.transaction.cash!.metadata } },
        idempotencyKey: `cas-importer-bank:${withdrawal.id}`,
      }],
      ["update", { id: withdrawal.id, accountId: BANK, activityType: "TRANSFER_OUT" as const satisfies ActivityType, activityDate: withdrawal.date, currency: "INR", comment: "ACH D- FUND HOUSE" }],
      ["link", withdrawal.id, "fund-leg"],
    ]);
    const created = calls[0][1] as Create;
    const existing = [storedWithId(t.transaction.activity), {
      ...stored(t.transaction.cash!), sourceRecordId: created.sourceRecordId, metadata: created.metadata as Record<string, unknown> | undefined,
      amount: "1", comment: "Edited", date: "2023-04-11T00:00:00+00:00" as ApiDate,
    }];
    const again = banked(data, existing);
    assert.deepEqual(statuses(again), ["existing"]);
    assert.deepEqual(importRows(again, () => false), []);
    // A transfer keeps its type.
    calls.length = 0;
    assert.deepEqual(await linkBankRow(api, t, bankRow("TRANSFER_OUT", "5000.00", "2023-04-08"), "UTC"), { fundId: "fund-leg", converted: false, linked: true });
    assert.deepEqual(calls.map(([step]) => step), ["create", "link"]);
    // Each step's failure says what's left to do, and which steps changed the bank's row.
    const failing = (step: keyof LinkApi) => ({ ...api, [step]: async () => { throw new Error("nope"); } });
    const notCreated = await linkBankRow(failing("create"), t, withdrawal, "UTC");
    assert.match(notCreated.error!, /^Couldn't add the fund account's transfer: Error: nope\. The trade is in Wealthfolio without its cash\.$/);
    assert.deepEqual([notCreated.converted, notCreated.linked], [false, false]);
    const updated = await linkBankRow(failing("update"), t, withdrawal, "UTC");
    assert.match(updated.error!, /couldn't change the bank's row on 2023-04-08 into a transfer: Error: nope\. Change it and link the two in Wealthfolio\.$/);
    assert.deepEqual([updated.converted, updated.linked], [false, false]);
    const linked = await linkBankRow(failing("linkTransfer"), t, withdrawal, "UTC");
    assert.match(linked.error!, /couldn't link it with the bank's row on 2023-04-08: Error: nope\. Link the two in Wealthfolio\.$/);
    assert.deepEqual([linked.converted, linked.linked], [true, false]);
    // Each failure says its step, and what was done before it, for a retry to go on from.
    assert.deepEqual([notCreated.stage, notCreated.fundId], ["transfer", undefined]);
    assert.deepEqual([updated.stage, updated.fundId], ["convert", "fund-leg"]);
    assert.deepEqual([linked.stage, linked.fundId], ["link", "fund-leg"]);
    // A retry doesn't add the transfer again: after a failed change, it changes the entry and links;
    // after a failed link, it only links.
    calls.length = 0;
    assert.deepEqual(await linkBankRow(api, t, withdrawal, "UTC", { fundId: updated.fundId, converted: updated.converted }), { fundId: "fund-leg", converted: true, linked: true });
    assert.deepEqual(calls.map(([step]) => step), ["update", "link"]);
    calls.length = 0;
    assert.deepEqual(await linkBankRow(api, t, withdrawal, "UTC", { fundId: linked.fundId, converted: linked.converted }), { fundId: "fund-leg", converted: true, linked: true });
    assert.deepEqual(calls, [["link", withdrawal.id, "fund-leg"]]);
    // A failure names the entry's day in Wealthfolio's timezone: made at 02:00 on 9 Apr in India.
    const made = { ...withdrawal, date: "2023-04-08T20:30:00+00:00" as ApiDate, sourceSystem: "MANUAL" };
    assert.match((await linkBankRow(failing("update"), t, made, "Asia/Kolkata")).error!, /couldn't change the bank's row on 2023-04-09 into a transfer/);
    assert.match((await linkBankRow(failing("linkTransfer"), t, made, "Asia/Kolkata")).error!, /couldn't link it with the bank's row on 2023-04-09:/);
  });

  test("a transfer Wealthfolio refuses as a duplicate by its code says it may be there, and nothing more is changed", async () => {
    const [t] = banked(statement(scheme("A", sip("2023-04-10"))));
    const withdrawal = bankRow("WITHDRAWAL", "5000.00", "2023-04-08");
    const calls: unknown[][] = [];
    const refusing = (error: unknown) => ({
      create: async (a: Create) => { calls.push(["create", a.idempotencyKey]); throw error; },
      update: async () => void calls.push(["update"]),
      linkTransfer: async () => void calls.push(["link"]),
    } as unknown as LinkApi); // The fake API returns nothing from update and link.
    const coded = (message: string, code?: string | null) => Object.assign(new Error(message), code === undefined ? {} : { code });
    // Wealthfolio's message is localized, or may be anything: only the code says it's a duplicate.
    for (const message of ["Duplicate activity", "Doppelte Aktivität", ""]) {
      calls.length = 0;
      const refused = await linkBankRow(refusing(coded(message, "DUPLICATE_ACTIVITY")), t, withdrawal, "UTC");
      assert.deepEqual([refused.stage, refused.fundId, refused.converted, refused.linked], ["exists", undefined, false, false]);
      assert.match(refused.error!, /^Wealthfolio refused the fund account's transfer as a duplicate: .*\. It may already have one for the bank's row on 2023-04-08: check the transfers and link the two in Wealthfolio\.$/);
      assert.doesNotMatch(refused.error!, /without its cash/);
      // The bank's row isn't changed or linked, nor the transfer added again.
      assert.deepEqual(calls, [["create", `cas-importer-bank:${withdrawal.id}`]]);
    }
    // A retry that finds the key taken stops there too.
    calls.length = 0;
    assert.equal((await linkBankRow(refusing(coded("taken", "DUPLICATE_ACTIVITY")), t, withdrawal, "UTC", {})).stage, "exists");
    assert.deepEqual(calls.map(([step]) => step), ["create"]);
    // Without the code, or with another one, the transfer wasn't added, as before, whatever the message says.
    for (const error of [coded("DUPLICATE_ACTIVITY: Duplicate activity"), coded("Duplicate activity", "INVALID_ACTIVITY"), coded("Duplicate activity", null), { message: "Duplicate activity" }]) {
      calls.length = 0;
      const failed = await linkBankRow(refusing(error), t, withdrawal, "UTC");
      assert.equal(failed.stage, "transfer");
      assert.match(failed.error!, /^Couldn't add the fund account's transfer: .*\. The trade is in Wealthfolio without its cash\.$/);
      assert.deepEqual(calls.map(([step]) => step), ["create"]);
    }
  });

  test("a Wealthfolio error ends its sentence with its own final punctuation, or a period, before what to do", async () => {
    const [t] = banked(statement(scheme("A", sip("2023-04-10"))));
    const withdrawal = bankRow("WITHDRAWAL", "5000.00", "2023-04-08");
    const working = { create: async () => ({ id: "fund-leg" }), update: async () => {}, linkTransfer: async () => {} } as unknown as LinkApi; // Only the ID is read from this fake API.
    const failing = (step: keyof LinkApi, error: unknown) => ({ ...working, [step]: async () => { throw error; } });
    for (const [message, ended] of [["nope", "nope."], ["nope.", "nope."], ["nope?", "nope?"], ["nope!", "nope!"]] as const) {
      const duplicate = Object.assign(new Error(message), { code: "DUPLICATE_ACTIVITY" });
      const failures = [failing("create", duplicate), failing("create", new Error(message)), failing("update", new Error(message)), failing("linkTransfer", new Error(message))];
      const results = await Promise.all(failures.map((api) => linkBankRow(api, t, withdrawal, "UTC")));
      // Wealthfolio's text stays as String() gives it, with the `Error: ` prefix.
      assert.deepEqual(results.map((r) => r.error), [
        `Wealthfolio refused the fund account's transfer as a duplicate: Error: ${ended} It may already have one for the bank's row on 2023-04-08: check the transfers and link the two in Wealthfolio.`,
        `Couldn't add the fund account's transfer: Error: ${ended} The trade is in Wealthfolio without its cash.`,
        `Added the fund account's transfer, but couldn't change the bank's row on 2023-04-08 into a transfer: Error: ${ended} Change it and link the two in Wealthfolio.`,
        `Added the fund account's transfer, but couldn't link it with the bank's row on 2023-04-08: Error: ${ended} Link the two in Wealthfolio.`,
      ]);
    }
  });

  test("a check after a refused import finds a transaction saved meanwhile; one imported anyway only by an activity its plan didn't see", () => {
    const [t] = banked(statement(scheme("A", sip("2023-04-10"))));
    const rows = importRows([t], () => false);
    assert.equal(rows.length, 3);
    const answers = rows.map((r) => ({ ...r }));
    assert.equal(savedSincePlanned(t, rows, answers), false);
    // Any one row Wealthfolio now calls a duplicate of an activity it has, its bank transfer too.
    for (const at of [0, 1, 2]) {
      assert.equal(savedSincePlanned(t, rows, answers.map((r, i) => (i === at ? { ...r, duplicateOfId: "saved-meanwhile" } : r))), true);
    }
    // A duplicate within the rows checked isn't in Wealthfolio, and no answer finds nothing.
    assert.equal(savedSincePlanned(t, rows, answers.map((r) => ({ ...r, duplicateOfLineNumber: 1 }))), false);
    assert.equal(savedSincePlanned(t, rows, []), false);
    // Imported anyway beside what the plan saw: the add-on's match and Wealthfolio's flag don't count, another activity does.
    const seen = { ...t, status: "duplicate" as const satisfies Status, rows: t.rows.map((r, i) => (i === 0 ? { ...r, existingId: "by-hand" } : i === 1 ? { ...r, flagged: true, duplicateOfId: "flagged" } : r)) };
    const forced = importRows([seen], () => true);
    assert.ok(forced.every((r) => r.forceImport));
    const known = forced.map((r, i) => ({ ...r, ...(i < 2 && { duplicateOfId: ["by-hand", "flagged"][i] }) }));
    assert.equal(savedSincePlanned(seen, forced, known), false);
    assert.equal(savedSincePlanned(seen, forced, known.map((r, i) => (i === 0 ? { ...r, duplicateOfId: "saved-meanwhile" } : r))), true);
    assert.equal(savedSincePlanned(seen, forced, known.map((r, i) => (i === 2 ? { ...r, duplicateOfId: "saved-meanwhile" } : r))), true);
  });

  test("equal confirmed bank rows get distinct cash, including Import anyway, but retries cannot create it twice", async () => {
    const [t] = banked(statement(scheme("A", sip("2023-04-10"))));
    const keys = new Set<string>();
    const api = {
      create: async (a: Create) => {
        // Wealthfolio computes a content key when none is supplied, then rejects an existing key.
        const key = a.idempotencyKey ?? JSON.stringify(a)!;
        if (keys.has(key)) throw new Error("Duplicate activity");
        keys.add(key);
        return { id: key };
      },
      update: async () => {},
      linkTransfer: async () => {},
    } as unknown as LinkApi; // Only the fake ID is read.
    const first = bankRow("WITHDRAWAL", "5000.00", "2023-04-10");
    const second = bankRow("WITHDRAWAL", "5000.00", "2023-04-10");
    assert.equal((await linkBankRow(api, t, first, "UTC")).error, undefined);
    const duplicate = { ...t, status: "duplicate" as const satisfies Status };
    assert.deepEqual(importRows([duplicate], () => true, () => true), [{ ...t.transaction.activity, forceImport: true }]);
    assert.equal((await linkBankRow(api, duplicate, second, "UTC")).error, undefined);
    assert.equal(keys.size, 2);
    assert.match((await linkBankRow(api, t, first, "UTC")).error!, /Duplicate activity/);
    assert.equal(keys.size, 2);
  });
});

describe("display codes", () => {
  // Activities show each asset's display code, which the user can change.
  const renamed = (activities: ActivityDetails[], code = "My Flexi Cap") => activities.map((a: ActivityDetails) => (a.assetId ? { ...a, assetSymbol: code } : a));
  const balanced = (open: string, close: string, transactions: CasTransaction[]) => scheme("A", transactions, { open, close, close_calculated: close });
  /** `target`'s funds chosen from existing assets: by ID, with no profiles read. */
  const byId = (data: CasData) =>
    fundRefs(data.folios.flatMap((f: CasFolio) => f.schemes.map((s: CasScheme) => ({ ...target(f, s).asset, assetId: `uuid-${target(f, s).asset.symbol}` }))), new Map());

  for (const [how, fundsFor] of [["without an asset ID", fundsOf], ["with an asset ID", byId]] as const) {
    test(`a fund chosen ${how} is found under another display code`, () => {
      const drip = tx("2023-09-25", "DIVIDEND_REINVEST", "731.39", "15.054", "48.5844");
      const data = statement(balanced("0", "118.142", [...sip("2023-04-10"), drip]));
      const existing = renamed(importRows(plan(data), () => false).map(stored));
      const planned = plan(data, existing, {}, undefined, fundsFor(data));
      assert.deepEqual(statuses(planned), ["existing", "existing"], "the reinvested dividend has no cash row to match");
      assert.deepEqual(importRows(planned, () => false), []);
      assert.ok(sameUnits(closingUnits(data, target, existing, fundsFor(data), "UTC")[0]));
    });

    test(`a fund chosen ${how} covers its opening units under another display code`, () => {
      const earlier = renamed(importRows(plan(statement(scheme("A", sip("2023-03-10")))), () => false).map(stored));
      const data = statement(balanced("103.088", "206.176", sip("2023-04-10")));
      const [fund] = openingUnits(data, target, earlier, fundsFor(data), "UTC");
      assert.equal(format(fund.held!), "103.088");
      assert.ok(sameUnits(fund));
    });

    test(`a reversed purchase of a fund chosen ${how} is found under another display code`, () => {
      const purchase = sip("2024-01-10", "999.95", "99.995", "10.0000");
      const [trade] = renamed(importRows(plan(statement(scheme("A", purchase))), () => false).map(stored));
      const data = statement(scheme("A", [...purchase, tx("2024-01-15", "REVERSAL", "-999.95", "-99.995", "10.0000")]));
      const mapping = map(data, [trade], undefined, fundsFor(data));
      assert.match(mapping.warnings[0].message, /Wealthfolio has a possible match for the purchase or its cash/);
    });
  }

  test("two assets sharing a display code keep their own units", () => {
    const data = statement(
      balanced("0", "103.088", sip("2023-04-10")),
      { ...balanced("0", "10", sip("2023-04-10", "999.95", "10.000", "99.9950")), scheme: "B", rta_code: "B", isin: "INF-B" },
    );
    // B's display code is A's symbol.
    const existing = importRows(plan(data), () => false).map(stored).map((a) => (a.assetId === "uuid-b" ? { ...a, assetSymbol: "A" } : a));
    for (const funds of [fundsOf(data), byId(data)]) {
      assert.deepEqual(closingUnits(data, target, existing, funds, "UTC").map((f) => format(f.held!)), ["103.088", "10"]);
    }
  });

  test("a fund chosen with an asset ID goes by that ID alone", () => {
    const data = statement(balanced("0", "103.088", sip("2023-04-10")));
    const [trade] = importRows(plan(data), () => false).map(stored);
    // Another asset with the fund's symbol and exchange, and the fund's own asset given another symbol.
    const lookalike = { ...trade, id: "lookalike", assetId: "uuid-lookalike" };
    const profiles = new Map([["uuid-lookalike", fundRef("a", "XBOM")], ["uuid-a", fundRef("A2", "XBOM")]]);
    const funds = fundRefs(data.folios[0].schemes.map((s) => ({ ...target(data.folios[0], s).asset, assetId: "uuid-a" })), profiles);
    assert.equal(format(closingUnits(data, target, [trade, lookalike], funds, "UTC")[0].held!), "103.088");
  });

  test("several assets with the symbol and exchange of a fund without an asset ID need a choice", () => {
    const fund = { symbol: "A", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "MUTUALFUND", name: "Fictiva Flexi Cap Fund" };
    const profiles = new Map([["uuid-1", fundRef("a", "XBOM")], ["uuid-2", fundRef(" A", "XBOM")], ["uuid-3", fundRef("A", "XNSE")]]);
    assert.throws(
      () => fundRefs([fund], profiles),
      /Several Wealthfolio assets have the symbol and exchange of Fictiva Flexi Cap Fund \(A on XBOM\)\. Choose Change beside the fund, search for A and pick the asset to import into\./,
    );
    assert.deepEqual(fundRefs([{ ...fund, assetId: "uuid-2" }], profiles), new Map([["uuid-2", "A@XBOM"]]));
    assert.deepEqual(fundRefs([fund], new Map([...profiles].slice(1))), new Map([["uuid-2", "A@XBOM"]]));
  });

  test("choices with and without IDs cannot combine different assets under one import key", () => {
    const fund = { symbol: "A", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "MUTUALFUND" };
    const chosen = { ...fund, assetId: "chosen" };
    const profiles = new Map([["chosen", "A@XBOM"], ["other", "A@XBOM"]]);
    assert.throws(() => fundRefs([chosen, fund], profiles), /Several Wealthfolio assets/);
    assert.throws(() => fundRefs([chosen, { ...fund, assetId: "other" }], profiles), /Several Wealthfolio assets/);
    assert.deepEqual(fundRefs([chosen, fund], new Map([["chosen", "A@XBOM"]])), new Map([["chosen", "A@XBOM"]]));
    assert.deepEqual(fundRefs([chosen, chosen], profiles), new Map([["chosen", "A@XBOM"]]));
  });
});

describe("units", () => {
  const opening = (open: string, close: string, transactions: CasTransaction[]) =>
    statement(scheme("A", transactions, { open, close, close_calculated: close }));

  test("statement dates", () => {
    assert.equal(statementDay("01-Apr-2023"), "2023-04-01");
    assert.equal(statementDay("31-DEC-2024"), "2024-12-31");
    assert.equal(statementDay("31-03-2026"), "2026-03-31");
    assert.equal(statementDay("31/03/2026"), "2026-03-31");
    assert.throws(() => statementDay("2023-04-01"));
    assert.throws(() => statementDay("31-13-2026"));
  });

  test("an opening balance is covered by Wealthfolio's units before the statement", () => {
    const earlier = importRows(plan(statement(scheme("A", sip("2023-03-10")))), () => false).map(stored);
    const later = importRows(plan(statement(scheme("A", sip("2023-04-10")))), () => false).map(stored);
    const data = opening("103.088", "206.176", sip("2023-04-10"));
    const [fund] = openingUnits(data, target, [...earlier, ...later], fundsOf(data), "UTC");
    assert.equal(format(fund.statement), "103.088");
    assert.equal(format(fund.held!), "103.088", "only activities before the statement count");
    assert.ok(sameUnits(fund));
    assert.ok(!sameUnits(openingUnits(data, target, later, fundsOf(data), "UTC")[0]));
  });

  test("only posted activities count towards opening and closing units", () => {
    const [buy] = importRows(plan(statement(scheme("A", sip("2023-03-10")))), () => false).map(stored);
    const data = opening("103.088", "103.088", []);
    const activities = [buy, ...(["DRAFT", "PENDING", "VOID"] as const).map((status) => ({ ...buy, status, quantity: "999" }))];
    assert.ok(sameUnits(openingUnits(data, target, activities, fundsOf(data), "UTC")[0]));
    assert.ok(sameUnits(closingUnits(data, target, activities, fundsOf(data), "UTC")[0]));
  });

  test("asset income and security transfers contribute their received or delivered units", () => {
    const [buy] = importRows(plan(statement(scheme("A", sip("2023-04-10")))), () => false).map(stored);
    const activities = [
      { ...buy, activityType: "DIVIDEND" as const satisfies ActivityType, subtype: "DIVIDEND_IN_KIND", quantity: "5" },
      { ...buy, activityType: "INTEREST" as const satisfies ActivityType, subtype: "STAKING_REWARD", quantity: "7" },
      { ...buy, activityType: "TRANSFER_IN" as const satisfies ActivityType, quantity: "3" },
      { ...buy, activityType: "TRANSFER_OUT" as const satisfies ActivityType, quantity: "2" },
      { ...buy, activityType: "DIVIDEND" as const satisfies ActivityType, subtype: null, quantity: "100" },
      { ...buy, activityType: "ADJUSTMENT" as const satisfies ActivityType, subtype: "RETURN_OF_CAPITAL", quantity: "100" },
    ];
    const data = opening("0", "13", []);
    assert.ok(sameUnits(closingUnits(data, target, activities, fundsOf(data), "UTC")[0]));
  });

  test("splits and option expiry leave units unknown only within the matching posted history", () => {
    const [buy] = importRows(plan(statement(scheme("A", sip("2023-03-10")))), () => false).map(stored);
    const data = opening("103.088", "103.088", []);
    const split = { ...buy, activityType: "SPLIT" as const satisfies ActivityType, quantity: null, amount: "2" };
    const expiry = { ...buy, activityType: "ADJUSTMENT" as const satisfies ActivityType, subtype: "OPTION_EXPIRY", quantity: "10" };
    for (const row of [split, expiry]) {
      for (const count of [openingUnits, closingUnits]) {
        const [fund] = count(data, target, [buy, row], fundsOf(data), "UTC");
        assert.equal(fund.held, undefined);
        assert.ok(!sameUnits(fund));
      }
    }
    const irrelevant = [
      { ...split, status: "DRAFT" as const satisfies ActivityStatus },
      { ...split, date: "2025-04-01" as ApiDate },
      { ...split, accountId: "another-account" },
      otherFund(split, "ANOTHER-FUND"),
    ];
    assert.ok(sameUnits(closingUnits(data, target, [buy, ...irrelevant], fundsOf(data), "UTC")[0]));
    const during = { ...split, date: "2023-04-01" as ApiDate };
    assert.ok(sameUnits(openingUnits(data, target, [buy, during], fundsOf(data), "UTC")[0]));
    assert.equal(closingUnits(data, target, [buy, during], fundsOf(data), "UTC")[0].held, undefined);
  });

  test("opening units that can't be counted name each split and option expiry before the statement, by day", () => {
    const [buy] = importRows(plan(statement(scheme("A", sip("2023-03-10")))), () => false).map(stored);
    const data = opening("103.088", "103.088", []);
    const split = { ...buy, activityType: "SPLIT" as const satisfies ActivityType, quantity: null, amount: "2" };
    const expiry = { ...buy, activityType: "ADJUSTMENT" as const satisfies ActivityType, subtype: "OPTION_EXPIRY", quantity: "10" };
    const activities = [
      buy,
      { ...expiry, date: "2023-03-20T00:00:00Z" as ApiDate },
      { ...split, date: "2022-01-05T00:00:00Z" as ApiDate },
      // Not before the statement, not posted, in another account or of another fund: not named.
      { ...split, date: "2023-04-01T00:00:00Z" as ApiDate },
      { ...split, date: "2021-06-01T00:00:00Z" as ApiDate, status: "DRAFT" as const satisfies ActivityStatus },
      { ...split, date: "2021-06-01T00:00:00Z" as ApiDate, accountId: "another-account" },
      otherFund({ ...split, date: "2021-06-01T00:00:00Z" as ApiDate }, "ANOTHER-FUND"),
    ];
    const [fund] = openingUnits(data, target, activities, fundsOf(data), "UTC");
    assert.equal(fund.held, undefined);
    assert.deepEqual(fund.uncounted, [{ day: "2022-01-05", kind: "split" }, { day: "2023-03-20", kind: "option expiry" }]);
    // On its day in Wealthfolio's timezone: 31 Mar in Toronto is before a statement from 1 Apr.
    const late = { ...split, date: "2023-04-01T02:00:00Z" as ApiDate };
    assert.deepEqual(openingUnits(data, target, [buy, late], fundsOf(data), "America/Toronto")[0].uncounted, [{ day: "2023-03-31", kind: "split" }]);
    // Units that can be counted name none.
    assert.equal(openingUnits(data, target, [buy], fundsOf(data), "UTC")[0].uncounted, undefined);
  });

  test("Wealthfolio's timezone setting, or UTC when it's missing or invalid", async () => {
    const settings = (timezone: string | undefined) => ({ get: async () => ({ timezone }) } as unknown as Pick<AddonContext["api"]["settings"], "get">); // Only timezone is read.
    for (const timezone of ["UTC", "America/Toronto", "Asia/Kolkata", "US/Eastern", "Etc/GMT+5"]) {
      assert.equal(await engineTimeZone(settings(timezone)), timezone);
    }
    for (const timezone of [undefined, "", "Mars/Phobos"]) {
      const timeZone = await engineTimeZone(settings(timezone));
      assert.equal(timeZone, "UTC");
      for (const date of ["2025-03-31T20:30:00+00:00", "2025-04-01T01:00:00+00:00"]) {
        assert.equal(localDay(date, timeZone), date.slice(0, 10));
      }
    }
    await assert.rejects(engineTimeZone({ get: async () => { throw new Error("Not allowed"); } } as unknown as Pick<AddonContext["api"]["settings"], "get">), /Not allowed/);
  });

  test("activity timestamps keep their instant across DST changes and timestamp formats", () => {
    for (const [date, timeZone, expected] of [
      ["2025-03-09T04:59:59.999999999+00:00", "America/Toronto", "2025-03-08"],
      ["2025-03-09T07:00:00Z", "America/Toronto", "2025-03-09"],
      ["2025-11-02T01:30:00-04:00", "America/Toronto", "2025-11-02"],
      ["2025-11-02T01:30:00-05:00", "America/Toronto", "2025-11-02"],
      ["2024-09-08T03:59:59Z", "America/Santiago", "2024-09-07"],
      ["2024-09-08T04:00:00Z", "America/Santiago", "2024-09-08"],
    ] as const) {
      inLocalTimeZones(() => {
        assert.equal(localDay(date, timeZone), expected);
        assert.equal(localDay(new Date(date), timeZone), expected);
      });
    }
    assert.equal(localDay(undefined, "UTC"), "");
    assert.throws(() => localDay("invalid", "UTC"), RangeError);
  });

  test("activities count on their day in Wealthfolio's timezone, whatever the device's", () => {
    const [buy] = importRows(plan(statement(scheme("A", sip("2023-03-10")))), () => false).map(stored);
    const data = opening("103.088", "103.088", []);
    const entered = (date: string, quantity: string) => ({ ...buy, id: `entered-${date}`, date: date as ApiDate, quantity });
    // Entered in Wealthfolio's form at 02:00 on 01-Apr in India, and at 21:00 on 31-Mar in Toronto.
    const india = (year: number) => entered(`${year}-03-31T20:30:00+00:00`, "1");
    const toronto = (year: number) => entered(`${year}-04-01T01:00:00+00:00`, "2");
    const held = (count: typeof openingUnits, row: ActivityDetails, timeZone: string) => format(count(data, target, [buy, row], fundsOf(data), timeZone)[0].held!);
    inLocalTimeZones(() => {
      // The statement runs from 01-Apr-2023 to 31-Mar-2025.
      assert.equal(held(openingUnits, india(2023), "Asia/Kolkata"), "103.088");
      assert.equal(held(openingUnits, toronto(2023), "America/Toronto"), "105.088");
      assert.equal(held(closingUnits, india(2025), "Asia/Kolkata"), "103.088");
      assert.equal(held(closingUnits, toronto(2025), "America/Toronto"), "105.088");
      // Their UTC days, when Wealthfolio's timezone is UTC.
      assert.equal(held(openingUnits, india(2023), "UTC"), "104.088");
      assert.equal(held(openingUnits, toronto(2023), "UTC"), "103.088");
      assert.equal(held(closingUnits, india(2025), "UTC"), "104.088");
      assert.equal(held(closingUnits, toronto(2025), "UTC"), "103.088");
      // A bare date stays as given, not UTC midnight on it.
      assert.equal(held(openingUnits, entered("2023-03-31", "1"), "America/Toronto"), "104.088");
      assert.equal(held(openingUnits, entered("2023-04-01", "1"), "America/Toronto"), "103.088");
      assert.equal(held(closingUnits, entered("2025-03-31", "1"), "America/Toronto"), "104.088");
      assert.equal(held(closingUnits, entered("2025-04-01", "1"), "America/Toronto"), "103.088");
    });
  });

  test("sales and reinvested dividends count, cash and other funds don't", () => {
    const data = opening("0", "57.142", [
      ...sip("2023-04-10"),
      tx("2023-06-01", "REDEMPTION", "-3000.00", "-61.000", "49.1803"),
      tx("2023-09-25", "DIVIDEND_REINVEST", "731.39", "15.054", "48.5844"),
    ]);
    const rows = importRows(plan(data), () => false);
    const other = otherFund(stored(rows[0]));
    const [fund] = closingUnits(data, target, [...rows.map(stored), other], fundsOf(data), "UTC");
    assert.equal(format(fund.held!), "57.142");
    assert.ok(sameUnits(fund));
  });
});

test("sha256", () => {
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256("a".repeat(56)), "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a");
});
