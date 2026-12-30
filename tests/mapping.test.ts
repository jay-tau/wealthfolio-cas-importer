// The mapping from casparser's JSON to Wealthfolio import rows, on made-up statements.
// Cases that need Wealthfolio's own duplicate check belong with the import screen (#11).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import type { ActivityDetails, ActivityImport, ActivityType } from "@wealthfolio/addon-sdk";
import { abs, add, cmp, dec, format, mul, neg, sub } from "../src/cas/decimal.ts";
import { closedScheme, mapStatement, type MappedTransaction, type Mapping, type MappingInput, type MappingWarning, withoutClosed, withReadableNames } from "../src/cas/mapping.ts";
import { fundRef, indexActivities, planImport, RECORD_PREFIX, rowsOf } from "../src/cas/plan.ts";
import type { CasData, CasFolio, CasScheme, CasTransaction, Decimal, TransactionType } from "../src/cas/types.ts";
import { fundKey } from "../src/lib/choices.ts";

const tx = (date: string, type: TransactionType, amount: string | null, units: string | null = null, nav: string | null = null, extra: Partial<CasTransaction> = {}): CasTransaction => ({
  date,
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
const charge = (date: string, type: TransactionType, amount: string | null) => tx(date, type, amount);
const BONUS_NOTE = "A bonus allotment, imported at ₹0 with no cash: for tax, bonus units cost nothing and are held from their allotment.";
const verifyPair = (trade: string) => `This ${trade} matches the reversal by units and amount, so neither row is imported. Check in the PDF that the reversal undoes this ${trade}. It may undo a trade on an earlier statement.`;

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
  valuation: { date: "2025-03-31", nav: "10", cost: null, value: "0" },
  transactions,
  ...extra,
});

const statement = (...schemes: CasScheme[]): CasData => ({
  statement_period: { from: "01-Apr-2023", to: "31-Mar-2025" },
  folios: [{ folio: "F1", amc: "Made-up Mutual Fund", name: null, PAN: null, KYC: null, PANKYC: null, schemes }],
  investor_info: { name: "", email: "", address: "", mobile: "" },
  cas_type: "DETAILED",
  file_type: "CAMS",
  parse_warnings: [],
});

const input = (overrides: Partial<MappingInput> = {}): MappingInput => ({
  target: (folio, s) => ({
    accountId: `account-${folio.folio}`,
    asset: { symbol: s.isin ?? s.rta_code, exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY" },
    openingCovered: true,
  }),
  alreadyImported: () => false,
  ...overrides,
});

const map = (data: CasData, overrides?: Partial<MappingInput>) => {
  const mapping = mapStatement(data, input(overrides));
  for (const transaction of mapping.transactions) checkRows(transaction);
  // Each transaction, a gift's or merger's too, has its first row's folio's fund house.
  for (const { folio, row, transaction } of mapping.outcomes) if (transaction?.rows[0] === row) assert.equal(transaction.amc, folio.amc);
  return mapping;
};

/**
 * #435: the folio and problem of each transaction `planImport` leaves out, on a Wealthfolio with
 * `existing` activities and Wealthfolio's check passing every row: those it could link wrongly with
 * another transfer the import may send.
 */
const leftOutByPlan = (mapping: Mapping, existing: ActivityDetails[] = []) =>
  planImport(mapping, existing, rowsOf(mapping).map((row) => ({ ...row })), new Map())
    .filter((t) => t.problem)
    .map((t) => [t.transaction.folio, t.problem]);

/** What Wealthfolio's import would keep, and that each pair nets to zero. */
// Mapping emits decimal strings and ISO dates; the SDK also allows numbers and Date.
function checkRows({ rows, activity, cash, bank, arriving, receiving, standIns }: MappedTransaction) {
  if (arriving) return checkConversion(activity, arriving.activity, cash, bank);
  if (activity.activityType.startsWith("TRANSFER_")) return checkGift(activity, receiving?.activity, cash, bank);
  // Bonus units cost ₹0 for tax, so their ₹0 is no stand-in.
  if (rows[0].type === "BONUS") {
    assert.equal(standIns, undefined);
    return checkZeroPurchase(activity, cash, bank);
  }
  if (standIns) return checkSegregation(activity, cash, bank, standIns);
  for (const row of [activity, cash, bank].filter(Boolean)) {
    for (const key of ["activityType", "currency", "date", "symbol", "isDraft", "isValid"] as const) assert.ok(key in row!, key);
    assert.equal(row!.currency, "INR");
    assert.match(row!.date as string, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(row!.isDraft, false);
    assert.equal(row!.isValid, true);
    assert.equal(row!.assetId, undefined);
    assert.equal(row!.comment, undefined);
    for (const key of ["amount", "quantity", "unitPrice", "tax"] as const) {
      if (key in row! && row![key] !== undefined) assert.equal(typeof row![key], "string", key);
    }
    assert.ok(cmp(dec((row!.amount) as Decimal), dec("0")) >= 0, "Wealthfolio stores amount magnitudes");
    if (row!.symbol) {
      assert.ok(row!.quoteCcy);
      assert.ok(row!.instrumentType);
    }
  }
  checkCharges(activity);
  for (const row of [cash, bank].filter(Boolean)) assert.equal(row!.charges, undefined, "cash rows have no charges");
  let effect = dec((activity.amount) as Decimal);
  if (activity.activityType === "BUY" || activity.activityType === "SELL") {
    // Wealthfolio replaces an amount near quantity × unit price ± charges with that figure.
    const value = mul(dec((activity.quantity) as Decimal), dec((activity.unitPrice) as Decimal));
    const tax = dec((activity.tax ?? "0") as Decimal);
    const expected = activity.activityType === "BUY" ? add(value, tax) : sub(value, tax);
    assert.equal(cmp(dec((activity.amount) as Decimal), expected), 0, "amount is Wealthfolio's final cash");
    effect = activity.activityType === "BUY" ? neg(expected) : expected;
  }
  if (activity.subtype === "DRIP") {
    assert.equal(cash, undefined);
    assert.equal(bank, undefined);
    return;
  }
  const into = activity.activityType === "BUY";
  assert.equal(cash!.activityType, bank ? (into ? "TRANSFER_IN" : "TRANSFER_OUT") : into ? "DEPOSIT" : "WITHDRAWAL");
  assert.equal(cash!.accountId, activity.accountId);
  assert.equal(cash!.date, activity.date);
  assert.equal(cash!.symbol, "");
  assert.equal(cash!.amount, activity.amount, "the pair nets to zero");
  if (bank) {
    assert.equal(bank.activityType, into ? "TRANSFER_OUT" : "TRANSFER_IN");
    assert.notEqual(bank.accountId, cash!.accountId);
    for (const key of ["date", "symbol", "amount", "currency"] as const) assert.equal(bank[key], cash![key], key);
  }
  const cashEffect = into ? dec((cash!.amount) as Decimal) : neg(dec((cash!.amount) as Decimal));
  assert.equal(cmp(add(effect, cashEffect), dec("0")), 0, "signed host cash nets to zero");
}

/** Wealthfolio 3.13.0 rejects a row whose fee and tax lines don't add up to its `fee` and `tax`. */
function checkCharges(activity: ActivityImport) {
  if (activity.tax === undefined) return assert.equal(activity.charges, undefined, "no tax, no lines");
  assert.ok(activity.charges!.length > 0, "a row with tax has its lines");
  let sum = dec("0");
  for (const line of activity.charges!) {
    assert.deepEqual(Object.keys(line), ["category", "label", "amount"]);
    assert.equal(line.category, "tax");
    assert.ok(["Stamp duty", "STT", "TDS"].includes(line.label), line.label);
    assert.equal(typeof line.amount, "string");
    assert.ok(cmp(dec((line.amount) as Decimal), dec("0")) > 0, "positive lines");
    sum = add(sum, dec((line.amount) as Decimal));
  }
  assert.equal(cmp(sum, dec((activity.tax) as Decimal)), 0, "the lines add up to the tax");
  assert.equal(new Set(activity.charges!.map((line) => line.label)).size, activity.charges!.length, "one line per kind");
}

/** Wealthfolio's rule for a conversion: one group, one account and day, two assets, units on both, no charges or cash. */
function checkConversion(leaving: ActivityImport, arriving: ActivityImport, cash?: ActivityImport, bank?: ActivityImport) {
  assert.equal(cash, undefined);
  assert.equal(bank, undefined);
  for (const [row, subtype] of [[leaving, "CONVERSION_OUT"], [arriving, "CONVERSION_IN"]] as const) {
    assert.equal(row.activityType, "ADJUSTMENT");
    assert.equal(row.subtype, subtype);
    assert.equal(row.currency, "INR");
    assert.equal(row.isDraft, false);
    assert.equal(row.isValid, true);
    assert.equal(row.assetId, undefined);
    assert.ok(row.quoteCcy && row.instrumentType);
    assert.ok(cmp(dec((row.quantity) as Decimal), dec("0")) > 0, "units on both rows");
    for (const key of ["amount", "unitPrice", "fee", "tax", "charges", "comment"] as const) assert.equal(row[key], undefined, key);
  }
  assert.match(leaving.sourceGroupId!, /^cas-importer-merger:[0-9a-f]{64}$/);
  for (const key of ["sourceGroupId", "accountId", "date"] as const) assert.equal(arriving[key], leaving[key], key);
  assert.notEqual(arriving.symbol, leaving.symbol);
}

/**
 * A gift's transfer: positive units at a positive NAV, no amount or cash. On its own it's external;
 * with its other side, Wealthfolio links the two by account, day, symbol and units × NAV.
 */
function checkGift(activity: ActivityImport, receiving: ActivityImport | undefined, cash?: ActivityImport, bank?: ActivityImport) {
  assert.equal(cash, undefined);
  assert.equal(bank, undefined);
  for (const row of [activity, receiving].filter(Boolean)) {
    assert.ok(["TRANSFER_IN", "TRANSFER_OUT"].includes(row!.activityType));
    assert.equal(row!.currency, "INR");
    assert.match((row!.date) as string, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(row!.isDraft, false);
    assert.equal(row!.isValid, true);
    assert.ok(row!.symbol && row!.quoteCcy && row!.instrumentType);
    assert.ok(cmp(dec((row!.quantity) as Decimal), dec("0")) > 0, "positive units");
    assert.ok(cmp(dec((row!.unitPrice) as Decimal), dec("0")) > 0, "positive NAV");
    for (const key of ["amount", "fee", "tax", "charges", "comment", "assetId", "sourceGroupId", "subtype"] as const) assert.equal(row![key], undefined, key);
  }
  if (!receiving) return assert.equal(activity.isExternal, true);
  assert.equal(activity.activityType, "TRANSFER_OUT");
  assert.equal(receiving.activityType, "TRANSFER_IN");
  assert.notEqual(receiving.accountId, activity.accountId);
  for (const key of ["date", "symbol", "exchangeMic", "quantity", "unitPrice"] as const) assert.equal(receiving[key], activity[key], key);
  for (const row of [activity, receiving]) assert.equal(row.isExternal, undefined, "Wealthfolio marks a linked pair internal");
}

/**
 * A segregated portfolio's units: a purchase with a zero total, no unit price, which Wealthfolio would
 * save as a manual fund's NAV, and no cash. The ₹0 stands in for their cost.
 */
function checkSegregation(activity: ActivityImport, cash: ActivityImport | undefined, bank: ActivityImport | undefined, standIns: MappedTransaction["standIns"]) {
  assert.deepEqual(standIns, ["amount"]);
  checkZeroPurchase(activity, cash, bank);
}

/** A purchase with a zero total, no unit price and no cash. */
function checkZeroPurchase(activity: ActivityImport, cash?: ActivityImport, bank?: ActivityImport) {
  assert.equal(cash, undefined);
  assert.equal(bank, undefined);
  assert.equal(activity.activityType, "BUY");
  assert.equal(activity.amount, "0");
  assert.equal(activity.currency, "INR");
  assert.match((activity.date) as string, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(activity.isDraft, false);
  assert.equal(activity.isValid, true);
  assert.ok(activity.symbol && activity.quoteCcy && activity.instrumentType);
  assert.ok(cmp(dec((activity.quantity) as Decimal), dec("0")) > 0, "positive units");
  for (const key of ["unitPrice", "fee", "tax", "charges", "comment", "assetId", "subtype", "isExternal", "sourceGroupId"] as const) assert.equal(activity[key], undefined, key);
}

const summary = ({ transactions, warnings }: Mapping) => ({
  rows: transactions.map(({ activity, cash }) => [
    activity.activityType,
    activity.subtype ?? "",
    activity.quantity ?? "",
    activity.amount,
    activity.tax ?? "",
    cash?.activityType ?? "",
  ]),
  warnings: warnings.map((w) => w.message),
});

describe("amounts and charges", () => {
  test("a purchase costs units × NAV plus stamp duty, whichever way the amount is printed", () => {
    for (const printed of ["1000.00", "1001.00"]) {
      const mapping = map(
        statement(scheme("A", [tx("2024-01-10", "PURCHASE", printed, "100.000", "10.0000"), charge("2024-01-10", "STAMP_DUTY_TAX", "1.00")])),
      );
      const [{ activity, cash, rows }] = mapping.transactions;
      assert.equal(rows.length, 2);
      assert.deepEqual(
        [activity.activityType, activity.quantity, activity.unitPrice, activity.amount, activity.tax],
        ["BUY", "100.000", "10.0000", "1001", "1"],
        printed,
      );
      assert.equal(cash!.amount, "1001");
      assert.deepEqual(mapping.warnings, []);
    }
  });

  test("a redemption pays units × NAV less STT, whichever way the amount is printed", () => {
    for (const printed of ["-100000.00", "-99999.00"]) {
      const mapping = map(
        statement(scheme("A", [tx("2024-01-10", "REDEMPTION", printed, "-10000.000", "10.0000"), charge("2024-01-10", "STT_TAX", "1.00")])),
      );
      assert.deepEqual(summary(mapping), { rows: [["SELL", "", "10000.000", "99999", "1", "WITHDRAWAL"]], warnings: [] }, printed);
    }
  });

  test("units and NAV keep every printed place", () => {
    const mapping = map(statement(scheme("A", [tx("2024-01-10", "PURCHASE", "1524.15", "12.3456", "123.45678901")])));
    const [{ activity }] = mapping.transactions;
    assert.deepEqual([activity.quantity, activity.unitPrice, activity.amount], ["12.3456", "123.45678901", "1524.148134401856"]);
    assert.deepEqual(mapping.warnings, []);
  });

  test("a printed amount further from units × NAV than the units' rounding is a caveat", () => {
    // Half of 0.001 units at ₹3,000 is ₹1.50, so ₹9,999.50 matches 3.333 units either way.
    const close = map(
      statement(scheme("A", [tx("2024-01-10", "PURCHASE", "9999.50", "3.333", "3000.0000"), charge("2024-01-10", "STAMP_DUTY_TAX", "0.50")])),
    );
    assert.deepEqual(summary(close), { rows: [["BUY", "", "3.333", "9999.5", "0.5", "DEPOSIT"]], warnings: [] });

    const far = map(
      statement(scheme("A", [tx("2024-01-10", "PURCHASE", "1200.00", "100.000", "10.0000"), charge("2024-01-10", "STAMP_DUTY_TAX", "1.00")])),
    );
    assert.deepEqual(summary(far).rows, [["BUY", "", "100.000", "1001", "1", "DEPOSIT"]]);
    assert.deepEqual(
      far.warnings.map((w) => [w.message, w.leftOut, w.rows.length]),
      [
        [
          "The statement's ₹1,200 differs from 100.000 units × NAV 10.0000, with or without the ₹1 stamp duty, by more than the units' rounding. It's imported at ₹1,001 using the printed units and NAV.",
          false,
          2,
        ],
      ],
    );

    // The allowance follows the units' printed places.
    const coarse = (units: string) => map(statement(scheme("A", [tx("2024-01-10", "PURCHASE", "1000.40", units, "10.0000")]))).warnings.length;
    assert.equal(coarse("100.0"), 0);
    assert.equal(coarse("100.000"), 1);
  });

  test("a caveat writes rupees as the Review screen does, and the NAV and what's imported keep every place", () => {
    for (const [printed, units, stamp, imported, message] of [
      // Sub-paisa: 2.425 × 4123.4567 + 0.50 = 9999.8824975.
      [
        "15000.00", "2.425", "0.50", "9999.8824975",
        "The statement's ₹15,000 differs from 2.425 units × NAV 4123.4567, with or without the ₹0.50 stamp duty, by more than the units' rounding. It's imported at ₹9,999.88 using the printed units and NAV.",
      ],
      // Lakhs: 242.500 × 4123.4567 + 75 = 1000013.24975.
      [
        "1500000.00", "242.500", "75.00", "1000013.24975",
        "The statement's ₹15,00,000 differs from 242.500 units × NAV 4123.4567, with or without the ₹75 stamp duty, by more than the units' rounding. It's imported at ₹10,00,013.25 using the printed units and NAV.",
      ],
    ] as const) {
      const mapping = map(statement(scheme("A", [tx("2024-01-10", "PURCHASE", printed, units, "4123.4567"), charge("2024-01-10", "STAMP_DUTY_TAX", stamp)])));
      const [{ activity, cash }] = mapping.transactions;
      assert.deepEqual([activity.quantity, activity.unitPrice, activity.amount, activity.tax, cash!.amount], [units, "4123.4567", imported, format(dec(stamp)), imported]);
      assert.deepEqual(summary(mapping).warnings, [message]);
    }
  });

  test("a caveat writes units as the Review screen does, and the units compared and imported keep every place", () => {
    const purchase = (printed: string, units: string, nav: string) => [tx("2024-01-10", "PURCHASE", printed, units, nav)];
    const NOTE = "by more than the units' rounding. It's imported at";
    for (const [rows, row, caveat] of [
      // Thousands, grouped: 1000.000 × 10 = 10000.
      [
        purchase("12000.00", "1000.000", "10.0000"), ["BUY", "", "1000.000", "10000", "", "DEPOSIT"],
        `The statement's ₹12,000 differs from 1,000.000 units × NAV 10.0000 ${NOTE} ₹10,000 using the printed units and NAV.`,
      ],
      // Half of 0.001 units at ₹10 plus a paisa is ₹0.015, so ₹10,000.01 matches.
      [purchase("10000.01", "1000.000", "10.0000"), ["BUY", "", "1000.000", "10000", "", "DEPOSIT"], undefined],
      // Lakhs, padded to three decimals: 125000.5 × 10 = 1250005.
      [
        purchase("1300000.00", "125000.5", "10.0000"), ["BUY", "", "125000.5", "1250005", "", "DEPOSIT"],
        `The statement's ₹13,00,000 differs from 1,25,000.500 units × NAV 10.0000 ${NOTE} ₹12,50,005 using the printed units and NAV.`,
      ],
      // The printed tenth of a unit allows ₹0.50 plus a paisa, so ₹12,50,005.51 still matches.
      [purchase("1250005.51", "125000.5", "10.0000"), ["BUY", "", "125000.5", "1250005", "", "DEPOSIT"], undefined],
      // A fourth decimal kept: 1000.0005 × 10.1234 = 10123.4050617.
      [
        purchase("12000.00", "1000.0005", "10.1234"), ["BUY", "", "1000.0005", "10123.4050617", "", "DEPOSIT"],
        `The statement's ₹12,000 differs from 1,000.0005 units × NAV 10.1234 ${NOTE} ₹10,123.41 using the printed units and NAV.`,
      ],
      // Half of 0.0001 units at ₹10.1234 plus a paisa is ₹0.01050617, so ₹10,123.41 matches.
      [purchase("10123.41", "1000.0005", "10.1234"), ["BUY", "", "1000.0005", "10123.4050617", "", "DEPOSIT"], undefined],
      // A redemption's units without their sign: 10000.000 × 10 - 1 = 99999.
      [
        [tx("2024-01-10", "REDEMPTION", "-90000.00", "-10000.000", "10.0000"), charge("2024-01-10", "STT_TAX", "1.00")],
        ["SELL", "", "10000.000", "99999", "1", "WITHDRAWAL"],
        `The statement's ₹90,000 differs from 10,000.000 units × NAV 10.0000, with or without the ₹1 STT, ${NOTE} ₹99,999 using the printed units and NAV.`,
      ],
    ] satisfies [CasTransaction[], string[], string | undefined][]) {
      const mapping = map(statement(scheme("A", rows)));
      assert.deepEqual(summary(mapping), { rows: [row], warnings: caveat ? [caveat] : [] }, rows[0].amount!);
      assert.deepEqual(mapping.transactions.map(({ activity }) => activity.unitPrice), [rows![0].nav]);
      assert.deepEqual(mapping.warnings.map((w) => w.leftOut), caveat ? [false] : []);
    }
  });

  test("the cross-check includes a paisa and accepts the exact tolerance", () => {
    for (const [printed, caveat] of [["1000.015", false], ["1000.0151", true], ["1001.015", false], ["1001.0151", true]] as const) {
      const mapping = map(statement(scheme("A", [
        tx("2024-01-10", "PURCHASE", printed, "100.000", "10.0000"),
        charge("2024-01-10", "STAMP_DUTY_TAX", "1.00"),
      ])));
      assert.equal(mapping.transactions[0].activity.amount, "1001");
      assert.deepEqual(mapping.warnings.map((w) => w.leftOut), caveat ? [false] : [], printed);
    }
  });

  test("an IDCW payout pays out the gross dividend less TDS, printed either way", () => {
    for (const printed of ["2000.00", "1800.00"]) {
      const mapping = map(
        statement(
          scheme("A", [
            tx("2023-06-01", "PURCHASE", "10000.00", "1000.000", "10.0000", { balance: "1000.000" }),
            tx("2023-12-28", "DIVIDEND_PAYOUT", printed, null, null, { dividend_rate: "2.00" }),
            charge("2023-12-28", "TDS_TAX", "200.00"),
          ]),
        ),
      );
      assert.deepEqual(summary(mapping).rows[1], ["DIVIDEND", "", "", "1800", "200", "WITHDRAWAL"], printed);
      assert.deepEqual(mapping.warnings, []);
    }
  });

  test("a payout that matches the dividend rate neither way is left out", () => {
    const mapping = map(
      statement(
        scheme("A", [
          tx("2023-06-01", "PURCHASE", "10000.00", "1000.000", "10.0000", { balance: "1000.000" }),
          tx("2023-12-28", "DIVIDEND_PAYOUT", "1500.00", null, null, { dividend_rate: "2.00" }),
          charge("2023-12-28", "TDS_TAX", "200.00"),
        ]),
      ),
    );
    assert.equal(mapping.transactions.length, 1);
    assert.deepEqual(summary(mapping).warnings, [
      "₹1,500 doesn't match the dividend rate and the units held, with or without the ₹200 TDS.",
    ]);
  });

  test("a payout left out over its TDS writes rupees as the Review screen does", () => {
    for (const [printed, rate, tds, message] of [
      ["1125.00", "2.00", "112.50", "₹1,125 doesn't match the dividend rate and the units held, with or without the ₹112.50 TDS."],
      ["125000.00", "200.00", "12500.00", "₹1,25,000 doesn't match the dividend rate and the units held, with or without the ₹12,500 TDS."],
      ["1250.00", null, "125.00", "Can't tell whether ₹1,250 is before or after the ₹125 TDS: the dividend rate is missing."],
      // 1000 units × 0.100005 = ₹100.005, within a paisa of ₹100 and of ₹100.01.
      ["100.00", "0.100005", "0.01", "Can't tell whether ₹100 is before or after the ₹0.01 TDS: both fit the dividend rate and the units held."],
    ] as const) {
      const mapping = map(
        statement(
          scheme("A", [
            tx("2023-06-01", "PURCHASE", "10000.00", "1000.000", "10.0000", { balance: "1000.000" }),
            tx("2023-12-28", "DIVIDEND_PAYOUT", printed, null, null, { dividend_rate: rate }),
            charge("2023-12-28", "TDS_TAX", tds!),
          ]),
        ),
      );
      assert.equal(mapping.transactions.length, 1, printed);
      assert.deepEqual(summary(mapping).warnings, [message]);
    }
  });

  test("payout holdings include movements after the last known balance", () => {
    for (const balance of [null, "100.000"]) {
      const mapping = map(statement(scheme("A", [
        tx("2023-06-01", "PURCHASE", "1000.00", "100.000", "10", { balance }),
        tx("2023-07-01", "PURCHASE", "500.00", "50.000", "10"),
        tx("2023-08-01", "REDEMPTION", "-200.00", "-20.000", "10"),
        tx("2023-12-28", "DIVIDEND_PAYOUT", "260.00", null, null, { dividend_rate: "2" }),
        charge("2023-12-28", "TDS_TAX", "26.00"),
      ])));
      assert.deepEqual(mapping.warnings, []);
      assert.deepEqual(summary(mapping).rows.at(-1), ["DIVIDEND", "", "", "234", "26", "WITHDRAWAL"]);
    }
  });

  test("charges exceeding sale proceeds leave the pair out", () => {
    const mapping = map(statement(scheme("A", [
      tx("2024-01-10", "REDEMPTION", "-1.00", "-0.100", "10"),
      charge("2024-01-10", "STT_TAX", "2.00"),
    ])));
    assert.deepEqual(mapping.transactions, []);
    assert.match(mapping.warnings[0].message, /charges exceed/);
    assert.equal(mapping.warnings[0].rows.length, 2);
  });

  test("a trade without a positive NAV is left out", () => {
    for (const nav of [null, "0.0000"]) {
      const mapping = map(statement(scheme("A", [tx("2024-01-10", "PURCHASE", "1000.00", "100.000", nav)])));
      assert.deepEqual(summary(mapping), { rows: [], warnings: ["This row has no NAV."] }, String(nav));
    }
  });

  test("same-day charges that could belong to more than one transaction leave them all out", () => {
    const mapping = map(
      statement(
        scheme("A", [
          tx("2024-01-10", "PURCHASE_SIP", "1000.00", "100.000", "10.0000"),
          tx("2024-01-10", "PURCHASE", "2000.00", "200.000", "10.0000"),
          charge("2024-01-10", "STAMP_DUTY_TAX", "0.05"),
          charge("2024-01-10", "STAMP_DUTY_TAX", "0.10"),
        ]),
      ),
    );
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(
      mapping.warnings.map((w) => [w.rows.map((row) => row.amount), w.message]),
      [
        [["1000.00", "0.05", "0.10"], "Can't tell which of the 2 transactions on this day the ₹0.05 stamp duty belongs to."],
        [["2000.00", "0.05", "0.10"], "Can't tell which of the 2 transactions on this day the ₹0.05 stamp duty belongs to."],
      ],
    );
  });

  test("equal same-day transactions with one equal charge of each kind each get one, in the statement's order", () => {
    // #262: two equal purchases, each followed by its own stamp duty, or listed before both.
    const purchase = (description = "Purchase - Online") => tx("2023-05-05", "PURCHASE", "5000.00", "499.975", "10.0000", { description });
    const stamp = (description: string) => tx("2023-05-05", "STAMP_DUTY_TAX", "0.25", null, null, { description });
    const owners = (mapping: Mapping) => mapping.transactions.map(({ rows, activity }) => [rows.map((row: CasTransaction) => row.description), activity.charges]);
    const line = [{ category: "tax", label: "Stamp duty", amount: "0.25" }];
    for (const rows of [
      [purchase("first"), stamp("first's"), purchase("second"), stamp("second's")],
      [purchase("first"), purchase("second"), stamp("first's"), stamp("second's")],
    ]) {
      const mapping = map(statement(scheme("A", rows)));
      assert.deepEqual(summary(mapping), {
        rows: Array(2).fill(["BUY", "", "499.975", "5000", "0.25", "DEPOSIT"]),
        warnings: [],
      });
      assert.deepEqual(owners(mapping), [
        [["first", "first's"], line],
        [["second", "second's"], line],
      ]);
      assert.notEqual(mapping.transactions[0].activity.sourceRecordId, mapping.transactions[1].activity.sourceRecordId);
    }

    // A reinvested dividend's stamp duty and TDS: one of each per transaction.
    const reinvest = () => tx("2023-09-25", "DIVIDEND_REINVEST", "1312.46", "84.054", "15.6145", { dividend_rate: "0.40" });
    const reinvested = map(
      statement(
        scheme("A", [
          reinvest(),
          charge("2023-09-25", "STAMP_DUTY_TAX", "0.07"),
          charge("2023-09-25", "TDS_TAX", "131.25"),
          reinvest(),
          charge("2023-09-25", "STAMP_DUTY_TAX", "0.07"),
          charge("2023-09-25", "TDS_TAX", "131.25"),
        ]),
      ),
    );
    assert.deepEqual(
      reinvested.transactions.map(({ rows, activity }) => [rows.map((row) => row.type), activity.tax]),
      Array(2).fill([["DIVIDEND_REINVEST", "STAMP_DUTY_TAX", "TDS_TAX"], "131.32"]),
    );
    assert.deepEqual(reinvested.warnings, []);
  });

  test("equal candidates compare decimal values and allow different NAVs and missing dividend units", () => {
    const purchases = map(statement(scheme("A", [
      tx("2023-05-05", "PURCHASE", "5000.00", "499.975", "10.0000"),
      charge("2023-05-05", "STAMP_DUTY_TAX", "0.25"),
      tx("2023-05-05", "PURCHASE", "5e3", "499.9750", "10.00001"),
      charge("2023-05-05", "STAMP_DUTY_TAX", "0.250"),
    ])));
    assert.deepEqual(summary(purchases), {
      rows: [
        ["BUY", "", "499.975", "5000", "0.25", "DEPOSIT"],
        ["BUY", "", "499.9750", "5000.00499975", "0.25", "DEPOSIT"],
      ],
      warnings: [],
    });

    const payouts = map(statement(scheme("A", [
      tx("2023-06-01", "PURCHASE", "1000", "100", "10"),
      tx("2023-12-28", "DIVIDEND_PAYOUT", "10.00", null, null, { dividend_rate: "0.10" }),
      charge("2023-12-28", "TDS_TAX", "1.00"),
      tx("2023-12-28", "DIVIDEND_PAYOUT", "10", null, null, { dividend_rate: "0.10" }),
      charge("2023-12-28", "TDS_TAX", "1"),
    ])));
    assert.deepEqual(summary(payouts), {
      rows: [
        ["BUY", "", "100", "1000", "", "DEPOSIT"],
        ["DIVIDEND", "", "", "9", "1", "WITHDRAWAL"],
        ["DIVIDEND", "", "", "9", "1", "WITHDRAWAL"],
      ],
      warnings: [],
    });
  });

  test("each charge kind uses its own candidates even when another kind pairs", () => {
    const reinvest = () => tx("2023-09-25", "DIVIDEND_REINVEST", "1312.46", "84.054", "15.6145");
    const first = reinvest(), second = reinvest();
    const stamp1 = charge("2023-09-25", "STAMP_DUTY_TAX", "0.07"), stamp2 = { ...stamp1 };
    const sale = tx("2023-09-25", "REDEMPTION", "-100", "-10", "10");
    const tds = charge("2023-09-25", "TDS_TAX", "1");
    const mapping = map(statement(scheme("A", [first, stamp1, second, stamp2, sale, tds])));
    const message = "Can't tell which of the 3 transactions on this day the ₹1 TDS belongs to.";
    assert.deepEqual(summary(mapping), { rows: [], warnings: [message, message, message] });
    assert.deepEqual(mapping.warnings.map(({ rows }) => rows), [[first, stamp1, tds], [second, stamp2, tds], [sale, tds]]);
    assert.deepEqual(mapping.outcomes.map(({ row, leftOut }) => [row, leftOut!.reason]), [[first, message], [second, message], [sale, message]]);
  });

  test("same-day transactions that differ, or whose charges differ or don't come one each, are still left out", () => {
    const purchase = (type: TransactionType = "PURCHASE", amount = "5000.00", units = "499.975") => tx("2023-05-05", type, amount, units, "10.0000");
    const stamp = (amount: string | null = "0.25") => charge("2023-05-05", "STAMP_DUTY_TAX", amount);
    const unclear = (amount: string, name = "stamp duty") => `Can't tell which of the 2 transactions on this day the ${amount} ${name} belongs to.`;
    const cases: [string, CasTransaction[], string][] = [
      ["another type", [purchase(), stamp(), purchase("PURCHASE_SIP"), stamp()], unclear("₹0.25")],
      ["other units", [purchase(), stamp(), purchase("PURCHASE", "5000.00", "499.976"), stamp()], unclear("₹0.25")],
      ["another amount", [purchase(), stamp(), purchase("PURCHASE", "5000.01"), stamp()], unclear("₹0.25")],
      ["unequal charges", [purchase(), stamp(), purchase(), stamp("0.30")], unclear("₹0.25")],
      ["a missing charge", [purchase(), stamp(), purchase()], unclear("₹0.25")],
      ["an extra charge", [purchase(), stamp(), purchase(), stamp(), stamp()], unclear("₹0.25")],
      ["no positive charge", [purchase(), stamp("0.00"), purchase(), stamp("0.00")], unclear("₹0")],
      ["no charge amount", [purchase(), stamp(null), purchase(), stamp(null)], "Can't tell which of the 2 transactions on this day the stamp duty belongs to."],
      [
        "a kind with a charge for only one",
        [
          tx("2023-09-25", "DIVIDEND_REINVEST", "1312.46", "84.054", "15.6145", { dividend_rate: "0.40" }),
          charge("2023-09-25", "STAMP_DUTY_TAX", "0.07"),
          charge("2023-09-25", "TDS_TAX", "131.25"),
          tx("2023-09-25", "DIVIDEND_REINVEST", "1312.46", "84.054", "15.6145", { dividend_rate: "0.40" }),
          charge("2023-09-25", "STAMP_DUTY_TAX", "0.07"),
        ],
        unclear("₹131.25", "TDS"),
      ],
    ];
    for (const [name, rows, message] of cases) {
      const mapping = map(statement(scheme("A", rows)));
      assert.deepEqual(summary(mapping), { rows: [], warnings: [message, message] }, name);
    }
  });

  test("same-day charges of different kinds go to the transaction each can belong to", () => {
    const mapping = map(
      statement(
        scheme("A", [
          tx("2024-01-10", "REDEMPTION", "-10000.00", "-1000.000", "10.0000"),
          charge("2024-01-10", "STT_TAX", "0.10"),
          tx("2024-01-10", "PURCHASE_SIP", "999.95", "99.995", "10.0000"),
          charge("2024-01-10", "STAMP_DUTY_TAX", "0.05"),
        ]),
      ),
    );
    assert.deepEqual(summary(mapping), {
      rows: [
        ["SELL", "", "1000.000", "9999.9", "0.1", "WITHDRAWAL"],
        ["BUY", "", "99.995", "1000", "0.05", "DEPOSIT"],
      ],
      warnings: [],
    });
  });

  test("each charge is a tax line labelled as the statement's row, adding up to the row's tax", () => {
    const lines = (rows: CasTransaction[]) => map(statement(scheme("A", rows))).transactions.map(({ activity }) => [activity.activityType, activity.tax, activity.charges]);
    assert.deepEqual(
      lines([tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000"), charge("2024-01-10", "STAMP_DUTY_TAX", "0.050")]),
      [["BUY", "0.05", [{ category: "tax", label: "Stamp duty", amount: "0.05" }]]],
    );
    // A non-resident's redemption: STT, then TDS on the gain.
    assert.deepEqual(
      lines([
        tx("2024-01-10", "REDEMPTION", "-10000.00", "-1000.000", "10.0000"),
        charge("2024-01-10", "STT_TAX", "0.10"),
        charge("2024-01-10", "TDS_TAX", "125.00"),
      ]),
      [["SELL", "125.1", [{ category: "tax", label: "STT", amount: "0.1" }, { category: "tax", label: "TDS", amount: "125" }]]],
    );
    assert.deepEqual(
      lines([
        tx("2023-06-01", "PURCHASE", "10000.00", "1000.000", "10.0000", { balance: "1000.000" }),
        tx("2023-12-28", "DIVIDEND_PAYOUT", "1800.00", null, null, { dividend_rate: "2.00" }),
        charge("2023-12-28", "TDS_TAX", "200.00"),
      ]),
      [["BUY", undefined, undefined], ["DIVIDEND", "200", [{ category: "tax", label: "TDS", amount: "200" }]]],
    );
    assert.deepEqual(
      lines([
        tx("2023-09-25", "DIVIDEND_REINVEST", "1312.46", "84.054", "15.6145", { dividend_rate: "0.40" }),
        charge("2023-09-25", "STAMP_DUTY_TAX", "0.07"),
        charge("2023-09-25", "TDS_TAX", "131.25"),
      ]),
      [["DIVIDEND", "131.32", [{ category: "tax", label: "Stamp duty", amount: "0.07" }, { category: "tax", label: "TDS", amount: "131.25" }]]],
    );
  });

  test("a second charge of the same kind, or a charge with no transaction, is a warning", () => {
    const mapping = map(
      statement(
        scheme("A", [
          tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000"),
          charge("2024-01-10", "STAMP_DUTY_TAX", "0.05"),
          charge("2024-01-10", "STAMP_DUTY_TAX", "0.05"),
          charge("2024-02-10", "STT_TAX", "0.05"),
        ]),
      ),
    );
    assert.deepEqual(summary(mapping), {
      rows: [],
      warnings: ["More than one stamp duty row follows this transaction.", "There's no transaction on this day to add this STT to."],
    });
  });
});

test("a reinvested dividend's stamp duty is dividend tax, not purchase cost", () => {
  const mapping = map(
    statement(
      scheme("A", [
        tx("2023-09-25", "DIVIDEND_REINVEST", "1312.46", "84.054", "15.6145", { dividend_rate: "0.40" }),
        charge("2023-09-25", "STAMP_DUTY_TAX", "0.07"),
      ]),
    ),
  );
  const [{ activity, cash }] = mapping.transactions;
  assert.equal(cash, undefined);
  assert.deepEqual(
    [activity.activityType, activity.subtype, activity.quantity, activity.unitPrice, activity.amount, activity.tax],
    ["DIVIDEND", "DRIP", "84.054", "15.6145", "1312.461183", "0.07"],
  );
  // Wealthfolio splits it (compile.rs `expand`): dividend income with the row's amount and tax,
  // then a purchase of the same amount at the unit price, without charges.
  assert.equal(format(add(dec((activity.amount) as Decimal), dec((activity.tax) as Decimal))), "1312.531183", "gross dividend income");
  const purchaseCost = mul(dec((activity.quantity) as Decimal), dec((activity.unitPrice) as Decimal));
  assert.equal(cmp(purchaseCost, dec((activity.amount) as Decimal)), 0, "the purchase uses all of the dividend");
});

describe("opening balance", () => {
  const data = statement(
    scheme("A", [tx("2024-01-10", "REDEMPTION", "-500.00", "-50.000", "10.0000")], { open: "100.000" }),
  );

  test("without earlier history the scheme is left out", () => {
    const mapping = map(data, { target: (folio, s) => ({ ...input().target(folio, s)!, openingCovered: false }) });
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(
      mapping.warnings.map((w) => [w.scheme, w.rows, w.leftOut]),
      [["A", [], true]],
    );
    assert.match(mapping.warnings[0].message, /starts with 100\.000 units bought before 01-Apr-2023/);
  });

  test("with earlier history the scheme is imported", () => {
    assert.deepEqual(summary(map(data)).rows, [["SELL", "", "50.000", "500", "", "WITHDRAWAL"]]);
  });

  test("a scheme with no account or fund chosen is left out", () => {
    const mapping = map(data, { target: () => undefined });
    assert.deepEqual(summary(mapping), {
      rows: [],
      warnings: ["No Wealthfolio account or fund is chosen for this scheme, so its transactions are left out."],
    });
  });
});

test("a switch sells one fund and buys the other, each with its own cash", () => {
  const mapping = map(
    statement(
      scheme("A", [tx("2024-06-20", "SWITCH_OUT", "-100000.00", "-10000.000", "10.0000"), charge("2024-06-20", "STT_TAX", "1.00")]),
      scheme("B", [tx("2024-06-20", "SWITCH_IN", "99994.00", "4999.700", "20.0000"), charge("2024-06-20", "STAMP_DUTY_TAX", "5.00")]),
    ),
  );
  assert.deepEqual(summary(mapping), {
    rows: [
      ["SELL", "", "10000.000", "99999", "1", "WITHDRAWAL"],
      ["BUY", "", "4999.700", "99999", "5", "DEPOSIT"],
    ],
    warnings: [],
  });
  assert.deepEqual(
    mapping.transactions.map((t) => t.activity.symbol),
    ["INF-A", "INF-B"],
  );
});

test("equal purchases of two funds on one day keep both purchases and both deposits", () => {
  const purchase = () => [tx("2024-01-10", "PURCHASE_SIP", "999.95", "99.995", "10.0000"), charge("2024-01-10", "STAMP_DUTY_TAX", "0.05")];
  const mapping = map(statement(scheme("A", purchase()), scheme("B", purchase())));
  const [a, b] = mapping.transactions;
  assert.notEqual(a.activity.symbol, b.activity.symbol);
  // Equal but for their IDs, which Wealthfolio 3.13.0 tells apart. Older versions' duplicate check
  // matches them; #11 lets the user import both.
  const { lineNumber: first, sourceRecordId: firstId, ...deposit } = a.cash!;
  const { lineNumber: second, sourceRecordId: secondId, ...otherDeposit } = b.cash!;
  assert.deepEqual(deposit, otherDeposit);
  assert.notEqual(first, second);
  assert.notEqual(firstId, secondId);
});

describe("row IDs", () => {
  const purchase = (extra: Partial<CasTransaction> = {}) => tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000", extra);
  const later = tx("2024-02-10", "PURCHASE", "500.00", "50.000", "10.0000");
  const folio = (number: string, ...schemes: CasScheme[]) => ({ folio: number, amc: "Made-up Mutual Fund", name: null, PAN: "ABCDE1234F", KYC: null, PANKYC: null, schemes });
  const folios = (...list: CasFolio[]) => ({ ...statement(), folios: list });
  const banked = (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, bankAccountId: "bank-1" });
  const idsOf = (mapping: Mapping) => mapping.transactions.map((t: MappedTransaction) => t.activity.sourceRecordId);

  test("each activity carries its row's ID and what the statement says about the row", () => {
    const row = purchase({ description: "Purchase - via Internet" });
    const mapping = map(statement(scheme("A", [row, charge("2024-01-10", "STAMP_DUTY_TAX", "0.05")])), { target: banked });
    const [{ activity, cash, bank }] = mapping.transactions;
    assert.match(activity.sourceRecordId!, /^[0-9a-f]{64}$/);
    // The fund account's cash shares the trade's account; Wealthfolio matches IDs per account.
    assert.deepEqual([cash!.sourceRecordId, bank!.sourceRecordId], [`${activity.sourceRecordId}:cash`, `${activity.sourceRecordId}:bank`]);
    for (const r of [activity, cash, bank]) {
      assert.deepEqual(r!.metadata, { folio: "F1", registrar: "CAMS", casparserType: "PURCHASE", description: "Purchase - via Internet" });
    }
    // The trade keeps its charge lines beside them.
    assert.deepEqual(activity.charges, [{ category: "tax", label: "Stamp duty", amount: "0.05" }]);
  });

  test("a row keeps its ID on an overlapping statement, in another order, and whatever casparser calls it", () => {
    const other = tx("2024-01-10", "PURCHASE", "1000.00", "50.000", "20.0000");
    const first = folios(folio("12345678 / 90", scheme("A", [purchase(), later]), scheme("B", [other])));
    const [a, aLater, b] = idsOf(map(first));
    assert.equal(new Set([a, aLater, b]).size, 3);
    // A later statement from another day lists the funds the other way round, the folio without
    // spaces, an earlier row, the purchase as a SIP, and the decimals with other trailing zeros.
    const second = folios(folio("12345678/90",
      scheme("B", [other]),
      scheme("A", [tx("2023-12-10", "PURCHASE", "100.00", "10.000", "10.0000"), purchase({ type: "PURCHASE_SIP" as const satisfies TransactionType, description: "SIP Purchase", units: "100.0000", amount: "1000" }), later]),
    ));
    second.statement_period = { from: "01-Dec-2023", to: "31-Mar-2024" };
    const ids = idsOf(map(second));
    assert.deepEqual([ids[0], ...ids.slice(2)], [b, a, aLater]);
    assert.ok(![a, aLater, b].includes(ids[1]));
    // One that starts after the first purchase lists the later one first.
    const third = folios(folio("12345678 / 90", scheme("A", [later])));
    third.statement_period = { from: "01-Feb-2024", to: "31-Mar-2025" };
    assert.deepEqual(idsOf(map(third)), [aLater]);
  });

  test("equal rows have different IDs, the same on every statement that lists them", () => {
    const twice = (...before: CasTransaction[]) => statement(scheme("A", [...before, purchase(), purchase({ description: "Purchase - via Distributor" })]));
    const ids = idsOf(map(twice()));
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual(idsOf(map(twice(tx("2023-12-10", "PURCHASE", "1000.00", "100.000", "10.0000")))).slice(1), ids);
    // Another folio's equal row has its own ID. So has another fund's in the same folio, which only
    // the same units and amount on one day make equal: the count tells them apart.
    const others = idsOf(map(folios(
      folio("F1", scheme("A", [purchase()])),
      folio("F2", scheme("A", [purchase()])),
      folio("F1", scheme("B", [purchase()])),
    )));
    assert.equal(new Set(others).size, 3);
    assert.equal(others[0], ids[0]);
    assert.equal(others[2], ids[1]);
    // Each folio's own, even for one scheme listed in both.
    const shared = scheme("A", [purchase()]);
    assert.deepEqual(idsOf(map(folios(folio("F1", shared), folio("F2", shared)))), others.slice(0, 2));
  });

  test("each ID field distinguishes a row on its own statement, and the fund isn't one", () => {
    const id = (row: Partial<CasTransaction> = {}, fund: Partial<CasScheme> = {}, number = "F1") =>
      idsOf(map(folios(folio(number, scheme("A", [purchase(row)], fund)))))[0];
    const first = id();
    for (const changed of [id({ date: "2024-01-11" }), id({ units: "101" }), id({ amount: "1001" }), id({}, {}, "F2")]) {
      assert.notEqual(changed, first);
    }
    for (const fund of [{ isin: "INF-B" }, { isin: null }, { isin: null, rta: "KFINTECH" }, { isin: null, rta_code: "B" }]) {
      assert.equal(id({}, fund), first, JSON.stringify(fund));
    }
  });

  test("a row keeps its ID on a statement that omits its fund's ISIN or prints another registrar code", () => {
    // Confirmed as the same Wealthfolio fund either way.
    const target = (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, asset: { symbol: "INF-A", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY" } });
    const read = (extra: Partial<CasScheme> = {}) => map(folios(folio("F1", scheme("A", [purchase(), later], extra))), { target }).transactions
      .flatMap((t) => [t.activity.sourceRecordId, t.cash!.sourceRecordId]);
    const withIsin = read();
    for (const extra of [{ isin: null }, { isin: null, rta: "KFINTECH", rta_code: "OTHER" }]) {
      assert.deepEqual(read(extra), withIsin, JSON.stringify(extra));
    }
  });

  test("metadata leaves out PANs", () => {
    const mapping = map(folios(folio("F1", scheme("A", [purchase({ description: "Purchase ABCDE1234F/pqrst6789z ABCDE12345" })]))));
    assert.equal(mapping.transactions[0].activity.metadata!.description, "Purchase [PAN]/[PAN] ABCDE12345");
    const [{ activity, cash }] = mapping.transactions;
    assert.doesNotMatch(JSON.stringify([activity, cash]), /ABCDE1234F/i);
  });
});

describe("reversals", () => {
  const purchase = tx("2024-01-10", "PURCHASE_SIP", "999.95", "99.995", "10.0000");
  const reversal = tx("2024-01-15", "REVERSAL", "-999.95", "-99.995", "10.0000", { description: "Purchase SIP Cheque Dishonoured" });
  const bounced = { ...reversal, description: "Trxn reversed based on Inst. from your Bank" };
  const banked = (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, bankAccountId: "bank-1" });
  const indexed = (rows: readonly ActivityImport[]) => {
    const funds = new Map(rows.filter((row: ActivityImport) => row.symbol).map((row: ActivityImport) => [row.symbol!, fundRef(row.symbol!, row.exchangeMic)]));
    const existing = rows.map((row: ActivityImport, i: number) => ({
      ...row,
      id: `saved-${i}`,
      assetId: row.symbol || null,
      sourceRecordId: row.sourceRecordId && `${RECORD_PREFIX}${row.sourceRecordId}`,
    }));
    const { has, hasRecord } = indexActivities(existing as unknown as ActivityDetails[], funds); // Fake host activities omit unused fields.
    return { alreadyImported: has, hasRecord };
  };

  test("a reversed purchase is left out with its reversal", () => {
    const mapping = map(statement(scheme("A", [purchase, charge("2024-01-10", "STAMP_DUTY_TAX", "0.05"), reversal])));
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(
      mapping.warnings.map((w) => [w.rows.map((row) => row.type), w.message]),
      [[["PURCHASE_SIP", "STAMP_DUTY_TAX", "REVERSAL"], verifyPair("purchase")]],
    );
  });

  test("a reversed purchase imported earlier needs correcting", () => {
    for (const bankAccountId of [undefined, "bank-1"]) {
      const asked: ActivityType[] = [];
      const mapping = map(statement(scheme("A", [purchase, reversal])), {
        target: (folio, s) => ({ ...input().target(folio, s)!, bankAccountId }),
        alreadyImported: (activity) => (asked.push(activity.activityType), activity.activityType === "BUY"),
      });
      // casparser 1.4.1 already recognized this wording, so only the purchase could have been imported.
      assert.deepEqual(asked, ["BUY"]);
      assert.deepEqual(mapping.transactions, []);
      assert.match(mapping.warnings[0].message, /Check in the PDF that the reversal undoes this purchase\. It may undo a trade on an earlier statement\. Wealthfolio has a possible match for the purchase or its cash\. Delete saved rows only after confirming the fund and checking that those rows came from an earlier import of this trade\./);
      assert.match(mapping.warnings[0].message, /If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer\. Delete the bank account's side only if it belongs to the same import\. Keep any row from your bank statement\.$/);
    }
  });

  test("a reversal without its purchase, or with more than one candidate, is a warning", () => {
    assert.deepEqual(summary(map(statement(scheme("A", [reversal])))).warnings, [
      "No matching purchase was found in the statement, so the reversal isn't imported. Find in the PDF which purchase it reverses. Delete saved trade and cash rows only after checking that they belong to that trade and fund. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.",
    ]);
    const twice = summary(map(statement(scheme("A", [purchase, { ...purchase, date: "2024-01-11" }, reversal]))));
    assert.equal(twice.rows.length, 2);
    assert.match(twice.warnings[0], /^2 purchases in the statement could be the one this reverses/);
    assert.match(twice.warnings[0], /Find in the PDF which purchase it reverses\. After importing, delete saved trade and cash rows only after checking that they belong to that trade and fund\. If that cash is a transfer/);
  });

  test("a later reversal of a purchase that an earlier reversal is matched with names both, and the pair names it", () => {
    const cleanup = "Find in the PDF which purchase it reverses. Delete saved trade and cash rows only after checking that they belong to that trade and fund. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.";
    const again = { ...reversal, date: "2024-01-20" };
    const third = { ...reversal, date: "2024-01-25" };
    const label = (date: string) => `on ${date} 2024 (“Purchase SIP Cheque Dishonoured”)`;
    const opening = { target: (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, openingCovered: false }) };
    for (const overrides of [undefined, opening]) {
      // Units from before the statement leave the fund out whole unless Wealthfolio has them.
      const mapping = map(statement(scheme("A", [purchase, reversal, again], { open: "100" })), overrides);
      const warnings = overrides ? mapping.warnings.slice(1) : mapping.warnings;
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(warnings.map((w) => w.rows), [[purchase, reversal], [again]]);
      assert.equal(warnings[0].message, `${verifyPair("purchase")} The later reversal ${label("20 Jan")} also matches this purchase and isn't imported.`);
      assert.equal(
        warnings[1].message,
        `The purchase on 10 Jan 2024 (“PURCHASE_SIP”) has opposite units and amount, but the earlier reversal ${label("15 Jan")} is matched with it, so this reversal isn't imported. ${cleanup}`,
      );
      assert.deepEqual(mapping.outcomes.map((o) => o.leftOut!.kind), overrides ? ["opening", "opening", "opening"] : ["reversal", "reversal", "row"]);
    }
    // A fund with no account or fund chosen gets no reversal warnings, as before.
    const unchosen = map(statement(scheme("A", [purchase, reversal, again])), { target: () => undefined });
    assert.deepEqual(unchosen.warnings.map((w) => w.rows), [[]]);
    const thrice = map(statement(scheme("A", [purchase, reversal, again, third])));
    assert.equal(
      thrice.warnings[0].message,
      `${verifyPair("purchase")} The later reversals ${label("20 Jan")} and ${label("25 Jan")} also match this purchase and aren't imported.`,
    );
    assert.deepEqual(thrice.warnings.slice(1).map((w) => w.message), [1, 2].map(() => thrice.warnings[1].message));
    // Two purchases, each matched with a reversal, and a third reversal.
    const second = { ...purchase, date: "2024-01-16" };
    const both = map(statement(scheme("A", [purchase, reversal, second, again, third])));
    assert.deepEqual(both.warnings.map((w) => w.rows), [[purchase, reversal], [second, again], [third]]);
    for (const pair of both.warnings.slice(0, 2)) assert.match(pair.message, /The later reversal on 25 Jan 2024 \(“Purchase SIP Cheque Dishonoured”\) also matches this purchase and isn't imported\.$/);
    assert.match(both.warnings[2].message, /purchase on 10 Jan 2024 .*earlier reversal on 15 Jan 2024 .*purchase on 16 Jan 2024 .*earlier reversal on 20 Jan 2024/);

    const available = { ...purchase, date: "2024-01-17" };
    const mixed = map(statement(scheme("A", [purchase, reversal, second, available, third])));
    assert.match(mixed.warnings.find((w) => w.rows.includes(third))!.message, /2 purchases in the statement could be the one this reverses.*purchase on 10 Jan 2024 .*earlier reversal on 15 Jan 2024/);
    assert.match(mixed.warnings[0].message, /The later reversal on 25 Jan 2024/);
    const unique = map(statement(scheme("A", [purchase, reversal, second, third])));
    assert.deepEqual(unique.warnings.map((w) => w.rows), [[purchase, reversal], [second, third]]);
    assert.deepEqual(unique.warnings.map((w) => w.message), [verifyPair("purchase"), verifyPair("purchase")]);
  });

  test("a reversal with contradictory or missing amounts does not cancel a purchase", () => {
    for (const amount of ["-2000.00", null]) {
      const mapping = map(statement(scheme("A", [purchase, { ...reversal, amount }])));
      assert.equal(mapping.transactions.length, 1);
      assert.equal(mapping.transactions[0].rows[0], purchase);
      assert.match(mapping.warnings[0].message, /^No matching purchase was found/);
    }
  });

  // Franklin Templeton's wound-up schemes print "Payment - Units Extinguished-Reversed", which casparser 1.4.1
  // returned as a purchase, and 1.5.0 as a reversal. A row with other words is still a purchase.
  const extinguished = tx("2021-03-30", "REDEMPTION", "-5126.75", "-171.447", "29.9028", { description: "Payment - Units Extinguished" });
  const restored = tx("2021-04-05", "PURCHASE", "5126.75", "171.447", "29.9028", { description: "Payment - Units Extinguished-Reversed" });
  const putBack = { ...restored, type: "REVERSAL" as const satisfies TransactionType };
  const repaid = { ...extinguished, date: "2021-04-20" };

  test("a reversal that puts units back is left out with the redemption it reverses", () => {
    const mapping = map(statement(scheme("A", [extinguished, charge("2021-03-30", "STT_TAX", "0.05"), putBack, repaid], { open: "171.447" })));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[repaid]]);
    assert.deepEqual(
      mapping.warnings.map((w) => [w.rows.map((row) => row.type), w.message]),
      [[["REDEMPTION", "STT_TAX", "REVERSAL"], verifyPair("redemption")]],
    );
    assert.deepEqual(mapping.outcomes.filter((o) => o.leftOut).map((o) => [o.row.type, o.leftOut!.kind]), [["REDEMPTION", "reversal"], ["REVERSAL", "reversal"]]);
  });

  test("a reversed redemption imported earlier needs correcting", () => {
    const sale = statement(scheme("A", [extinguished], { open: "171.447" }));
    const reversed = statement(scheme("A", [extinguished, putBack], { open: "171.447" }));
    const prior = rowsOf(map(sale, { target: banked }));
    assert.deepEqual(prior.map((r) => r.activityType), ["SELL", "TRANSFER_OUT", "TRANSFER_IN"]);
    const [trade, ...cash] = prior;
    const withTrade = map(reversed, { target: banked, ...indexed([{ ...trade, amount: "1" }]) });
    assert.deepEqual(withTrade.transactions, []);
    assert.match(summary(withTrade).warnings[0], /Check in the PDF that the reversal undoes this redemption.*Delete saved rows only after/);
    assert.match(summary(withTrade).warnings[0], /possible match for the sale or its cash\. Delete saved rows only after confirming the fund and checking that those rows came from an earlier import of this trade\./);
    for (const old of cash) {
      const mapping = map(reversed, { target: banked, ...indexed([{ ...old, amount: "1" }]) });
      assert.deepEqual(mapping.transactions, []);
      assert.match(summary(mapping).warnings[0], /possible match for the sale or its cash\. Delete saved rows only after confirming the fund and checking that those rows came from an earlier import of this trade\. If that cash is a transfer, unlink it first/);
    }
    for (const { sourceRecordId: _, ...old } of prior) {
      const [warning] = summary(map(reversed, { target: banked, ...indexed([old]) })).warnings;
      // A matching bank row from a bank statement need not belong to this sale.
      if (old.accountId === "bank-1") assert.equal(warning, verifyPair("redemption"));
      else assert.match(warning, /possible match for the sale or its cash\. Delete saved rows only after confirming the fund/);
    }
    const mapping = map(statement(scheme("A", [{ ...extinguished, nav: null }, putBack], { open: "171.447" })));
    assert.deepEqual(mapping.transactions, []);
    assert.equal(
      mapping.warnings[0].message,
      `${verifyPair("redemption")} If Wealthfolio has the sale from an earlier import, delete it and its cash only after confirming the fund and checking that those rows came from that trade. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.`,
    );
  });

  test("each stored side of a retyped reversal can flag an earlier import to verify", () => {
    const switchBack = { ...bounced, description: "Switch In - Reversed" };
    for (const [row, earlierType, original, word] of [
      [bounced, "REDEMPTION", purchase, "sale"],
      [putBack, "PURCHASE", extinguished, "purchase"],
      [switchBack, "SWITCH_OUT", { ...purchase, type: "SWITCH_IN" as const satisfies TransactionType }, "sale"],
    ] as const) {
      const legacy = rowsOf(map(statement(scheme("A", [{ ...row, type: earlierType }])), { target: banked }));
      assert.equal(legacy.length, earlierType === "SWITCH_OUT" ? 2 : 3);
      for (const old of legacy) {
        // The ID is stable even if the user edited the amount or changed the cash type.
        const mapping = map(statement(scheme("A", [original, row])), { target: banked, ...indexed([{ ...old, amount: "1" }]) });
        assert.deepEqual(mapping.transactions, []);
        const [warning] = summary(mapping).warnings;
        assert.match(warning, new RegExp(`A saved Wealthfolio row may be the ${word} or cash from an earlier import of this reversal\\.`));
        assert.equal([...warning.matchAll(/unlink it first/g)].length, 1);
        const orphan = map(statement(scheme("A", [row])), { target: banked, ...indexed([old]) });
        assert.match(summary(orphan).warnings[0], /^No matching .* A saved Wealthfolio row may be the/);
        assert.equal([...summary(orphan).warnings[0].matchAll(/unlink it first/g)].length, 1);
      }
    }
  });

  test("a switch reversal that names an IDCW reinvestment scheme still undoes its switch", () => {
    const switchIn = { ...purchase, type: "SWITCH_IN" as const satisfies TransactionType, description: "Switch In - From Fictiva Fund IDCW Reinvestment" };
    const undone = { ...reversal, description: "Switch In - From Fictiva Fund IDCW Reinvestment - Reversed" };
    const mapping = map(statement(scheme("A", [switchIn, undone])));
    assert.deepEqual(mapping.transactions, []);
    assert.match(summary(mapping).warnings[0], /^This switch in matches the reversal by units and amount/);
  });

  test("a reversal of a paid redemption can name an IDCW reinvestment option", () => {
    const undone = { ...putBack, description: "Redemption - Fictiva Fund IDCW Reinvestment Option - Reversed" };
    const mapping = map(statement(scheme("A", [extinguished, undone], { open: "171.447" })));
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.message]), [[[extinguished, undone], verifyPair("redemption")]]);
  });

  test("a reversal casparser 1.4.1 typed as a switch, which has no bank side, isn't matched by a saved bank row", () => {
    const switchBack = { ...bounced, description: "Switch In - Reversed" };
    const bankOnly = { alreadyImported: () => false, hasRecord: (accountId: string, id: string) => accountId === "bank-1" && id.endsWith(":bank") };
    const mapping = map(statement(scheme("A", [switchBack])), { target: banked, ...bankOnly });
    assert.doesNotMatch(summary(mapping).warnings[0], /A saved Wealthfolio row/);
    // A redemption has one, so the same bank row is a possible match for it.
    const redemption = map(statement(scheme("A", [bounced])), { target: banked, ...bankOnly });
    assert.match(summary(redemption).warnings[0], /A saved Wealthfolio row may be the sale or cash/);
  });

  test("a pre-ID trade or fund cash amount matches with its old charges and needs verification", () => {
    const stt = charge(bounced.date, "STT_TAX", "1.00");
    const legacy = rowsOf(map(statement(scheme("A", [{ ...bounced, type: "REDEMPTION" as const satisfies TransactionType }, stt]))));
    assert.deepEqual(legacy.map((row) => [row.activityType, row.amount]), [["SELL", "998.95"], ["WITHDRAWAL", "998.95"]]);
    for (const { sourceRecordId: _, ...old } of legacy) {
      const mapping = map(statement(scheme("A", [purchase, bounced, stt])), { target: banked, ...indexed([old]) });
      assert.deepEqual(mapping.transactions, []);
      assert.match(summary(mapping).warnings[0], /Wealthfolio has a sale or cash matching this reversal\. Delete those rows only after confirming the fund/);
    }
  });

  test("a merger reversal can match a trade or cash row from before conversions had IDs", () => {
    const sell = { ...bounced, type: "SWITCH_OUT_MERGER" as const satisfies TransactionType, description: "Switch In Merger - Reversed" };
    const buy = { ...purchase, type: "SWITCH_IN_MERGER" as const satisfies TransactionType, date: sell.date, description: "Switch Out Merger - Reversed" };
    const [conversion] = map(statement(scheme("A", [sell]), scheme("B", [buy]))).transactions;
    const reversed = { ...sell, type: "REVERSAL" as const satisfies TransactionType };
    const savedConversion = map(statement(scheme("A", [reversed])), { target: banked, ...indexed([conversion.activity]) });
    const twoSided = /may be an earlier import.*Verify the fund and both sides/;
    assert.match(summary(savedConversion).warnings[0], twoSided);
    // v1.2.0 imported this pair as trades and cash, without IDs.
    const blocked = (folio: CasFolio, s: CasScheme) => ({ ...banked(folio, s), openingCovered: false });
    const first = { ...purchase, type: "SWITCH_IN_MERGER" as const satisfies TransactionType };
    const second = { ...first, date: "2024-01-11" };
    for (const row of [reversed, { ...reversed, description: "Merger - Reversed" }]) {
      const data = statement(scheme("A", [row], { open: "200" }));
      const ambiguous = statement(scheme("A", [first, second, row]));
      for (const old of conversion.earlier!.slice(0, 2)) {
        for (const mapping of [map(data, { target: blocked, ...indexed([old]) }), map(ambiguous, indexed([old]))]) {
          const warning = mapping.warnings.find((w) => w.rows.includes(row))!.message;
          assert.match(warning, twoSided, row.description);
          assert.doesNotMatch(warning, /delete|unlink/i);
        }
      }
    }
    // casparser 1.4.1 typed "Merger - Reversed" as a redemption, which an earlier import saved with
    // its row IDs: each of its trade, cash and bank rows is still matched as a merger.
    const named = { ...reversed, description: "Merger - Reversed" };
    const legacy = rowsOf(map(statement(scheme("A", [{ ...named, type: "REDEMPTION" as const satisfies TransactionType }])), { target: banked }));
    assert.equal(legacy.length, 3);
    for (const old of legacy) {
      const warning = summary(map(statement(scheme("A", [named])), { target: banked, ...indexed([old]) })).warnings[0];
      assert.match(warning, twoSided, old.activityType);
      assert.doesNotMatch(warning, /delete|unlink/i, old.activityType);
    }
  });

  test("an equal charge follows each of two equal trades that casparser used to type alike", () => {
    const sale = { ...bounced, type: "REDEMPTION" as const satisfies TransactionType, description: "Ordinary redemption" };
    const first = charge(bounced.date, "STT_TAX", "1.00");
    const second = { ...first };
    const mapping = map(statement(scheme("A", [purchase, bounced, first, sale, second], { open: "99.995" })));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[sale, second]]);
    assert.equal(mapping.transactions[0].rows[1], second);
    assert.deepEqual(mapping.warnings.map((w) => w.rows), [[purchase, bounced, first]]);
    assert.equal(mapping.warnings[0].rows[2], first);
  });

  test("reclassified rows preserve the old positions of equal trade IDs", () => {
    for (const [row, earlierType] of [
      [bounced, "REDEMPTION"],
      [reversal, "REVERSAL"],
      [putBack, "PURCHASE"],
      [{ ...putBack, type: "BONUS" as const satisfies TransactionType, description: "Bonus" }, "PURCHASE"],
      // casparser 1.4.1 looked for reversal words only in rows with fewer units.
      [{ ...putBack, description: "Redemption Reversal" }, "PURCHASE"],
      [{ ...putBack, type: "TRANSMISSION_IN" as const satisfies TransactionType, description: "Transmission In" }, "PURCHASE"],
      [{ ...bounced, type: "TRANSMISSION_OUT" as const satisfies TransactionType, description: "Transmission Out" }, "REDEMPTION"],
    ] as const) {
      const trade = { ...row, type: row.units!.startsWith("-") ? "REDEMPTION" as const : "PURCHASE" as const, description: "Ordinary trade" } satisfies CasTransaction;
      const earlierRows = earlierType === "REVERSAL" ? [] : [{ ...row, type: earlierType }];
      const legacy = map(statement(scheme("A", earlierRows), scheme("B", [trade])), { target: banked });
      const old = legacy.transactions.at(-1);
      const current = map(statement(scheme("A", [row]), scheme("B", [trade])), { target: banked, ...indexed(rowsOf({ transactions: [old] } as Mapping)) }); // Only transactions are read.
      // A transmission is imported now, as a transfer, with an ID of its own.
      const moved = row.type.startsWith("TRANSMISSION_");
      assert.equal(current.transactions.length, moved ? 2 : 1, row.type);
      assert.deepEqual(rowsOf({ transactions: [current.transactions.at(-1)!] } as Mapping).map((r) => r.sourceRecordId), rowsOf({ transactions: [old] } as Mapping).map((r) => r.sourceRecordId), row.type);
      if (moved) assert.ok(!rowsOf(legacy).some((r) => r.sourceRecordId === current.transactions[0].activity.sourceRecordId), row.type);
      for (const warning of summary(current).warnings) assert.doesNotMatch(warning, /earlier import/, row.type);
    }
  });

  test("a reversal undoes a switch too, which casparser 1.4.1 typed as the opposite switch", () => {
    const switchIn = tx("2024-03-01", "SWITCH_IN", "5000.00", "500.000", "10.0000", { description: "Switch In - From Fictiva Bonus Plan" });
    const switchOut = tx("2024-03-01", "SWITCH_OUT", "-5000.00", "-500.000", "10.0000", { description: "Switch Out - To Fictiva Flexi Cap Fund" });
    const flip = (figure: string) => (figure.startsWith("-") ? figure.slice(1) : `-${figure}`);
    for (const [row, word, open] of [[switchIn, "switch in", "0"], [switchOut, "switch out", "500.000"]] as const) {
      const undone = { ...row, date: "2024-03-04", type: "REVERSAL" as const satisfies TransactionType, amount: flip(row.amount!), units: flip(row.units!), description: `${row.description} - Reversed` };
      const trade = { ...row, type: word === "switch in" ? "PURCHASE" as const : "REDEMPTION" as const, description: "Ordinary bank trade" };
      const mapping = map(statement(scheme("A", [trade, row, undone], { open })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[trade]]);
      assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.message]), [[[row, undone], verifyPair(word)]]);
      const later = { ...undone, date: "2024-03-05" };
      const repeated = map(statement(scheme("A", [trade, row, undone, later], { open })));
      assert.deepEqual(repeated.transactions.map((t) => t.rows), [[trade]]);
      assert.deepEqual(repeated.warnings.map((w) => w.rows), [[row, undone], [later]]);
      assert.match(repeated.warnings[0].message, /The later reversal on 5 Mar 2024/);
      assert.match(repeated.warnings[1].message, /on 1 Mar 2024 .*earlier reversal on 4 Mar 2024/);
      const unrelated = map(statement(scheme("A", [trade, undone], { open })));
      assert.deepEqual(unrelated.transactions.map((t) => t.rows), [[trade]]);
      assert.match(summary(unrelated).warnings[0], new RegExp(`^No matching ${word} was found`));
      const ambiguous = map(statement(scheme("A", [row, { ...row, date: "2024-03-02" }, undone], { open })));
      assert.match(summary(ambiguous).warnings[0], new RegExp(`^2 switches ${word.endsWith("in") ? "in" : "out"} in the statement`));
    }
  });

  test("an explicit bank-trade reversal passes over a switch with the same figures", () => {
    const switchIn = { ...purchase, type: "SWITCH_IN" as const satisfies TransactionType };
    const switchOut = { ...extinguished, type: "SWITCH_OUT" as const satisfies TransactionType };
    for (const [row, undone, word] of [
      [switchIn, bounced, "purchase"],
      [switchIn, { ...bounced, description: "Systematic Investment-Reversed" }, "purchase"],
      [switchIn, { ...bounced, description: "Sys. Invest-Reversed" }, "purchase"],
      [switchIn, { ...bounced, description: "Systematic Invest-Reversed" }, "purchase"],
      [switchIn, { ...bounced, description: "Instalment No 12 - Rejection" }, "purchase"],
      [switchIn, { ...bounced, description: "Payment not received" }, "purchase"],
      [switchIn, { ...bounced, description: "Insufficient balance" }, "purchase"],
      [switchIn, { ...bounced, description: "Cheque Dishonoured" }, "purchase"],
      [switchIn, { ...bounced, description: "Purchase Reversed - Fictiva Merger Arbitrage Fund" }, "purchase"],
      [switchOut, putBack, "redemption"],
      [switchOut, { ...putBack, description: "Systematic Withdrawal Instalment No 12-Reversed" }, "redemption"],
      [switchOut, { ...putBack, description: "SWP Instalment No 12-Reversed" }, "redemption"],
    ] as const) {
      const mapping = map(statement(scheme("A", [row, undone], { open: "171.447" })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[row]], undone.description);
      assert.match(summary(mapping).warnings[0], new RegExp(`^No matching ${word} was found`));
    }
  });

  test("an unnamed second reversal leaves a lookalike trade for import and names the earlier reversal", () => {
    const bought = { ...restored, description: "Purchase" };
    const undone = { ...repaid, type: "REVERSAL" as const satisfies TransactionType, description: "Transaction Reversed" };
    const mapping = map(statement(scheme("A", [extinguished, putBack, bought, undone], { open: "171.447" })));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[bought]]);
    const warning = mapping.warnings.find((w) => w.rows.includes(undone));
    assert.match(warning!.message, /5 Apr 2021.*Payment - Units Extinguished-Reversed.*Check both reversals against the PDF/);
  });

  test("a named reversal can undo an earlier named reversal with the opposite figures", () => {
    const description = "Purchase Reversal";
    const earlier = { ...purchase, date: "2024-01-11", type: "REVERSAL" as const satisfies TransactionType, description };
    const undone = { ...reversal, description };
    const mapping = map(statement(scheme("A", [purchase, earlier, undone])));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[purchase]]);
    const warning = mapping.warnings.find((w) => w.rows.includes(undone));
    assert.deepEqual(warning!.rows, [undone]);
    assert.match(warning!.message, /11 Jan 2024.*Purchase Reversal.*Check both reversals against the PDF/);
  });

  test("a known bounced purchase description cannot be imported or reverse a later purchase as a sale", () => {
    const bounce = { ...extinguished, description: "Account Closed OR Transferred" };
    const bought = { ...restored, description: "Purchase" };
    assert.deepEqual(map(statement(scheme("A", [bounce], { open: "171.447" }))).transactions, []);
    const mapping = map(statement(scheme("A", [bounce, bought, putBack], { open: "171.447" })));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[bought]]);
    assert.match(mapping.warnings.find((w) => w.rows.includes(bounce))!.message, /may record a failed purchase/);
  });

  test("a bounced SIP casparser types as a redemption is left out with the purchase it undoes", () => {
    const sip = tx("2023-10-02", "PURCHASE_SIP", "500.00", "10.000", "50.0000", { description: "SIP Purchase" });
    const bounce = tx("2023-10-09", "REDEMPTION", "-500.00", "-10.000", "50.0000", { description: "Account Closed OR Transferred" });
    const mapping = map(statement(scheme("A", [sip, bounce])));
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(mapping.warnings.map((w) => w.rows), [[sip, bounce]]);
    assert.match(mapping.warnings[0].message, /^This purchase matches the reversal by units and amount, so neither row is imported\./);
    // With two such purchases, each is held, naming the bounce.
    const again = { ...sip, date: "2023-10-03" };
    const two = map(statement(scheme("A", [sip, again, bounce])));
    assert.deepEqual(two.transactions, []);
    for (const row of [sip, again]) {
      assert.match(two.warnings.find((w) => w.rows.includes(row))!.message, /^The row on 9 Oct 2023 \(“Account Closed OR Transferred”\) may record this purchase failing/);
    }
    // Add-on 3.4.0 imported the bounce as a sale, with its row ID.
    const legacy = rowsOf(map(statement(scheme("A", [{ ...bounce, description: "Redemption" }]))));
    const saved = map(statement(scheme("A", [sip, bounce])), indexed([{ ...legacy[0], amount: "1" }]));
    assert.match(saved.warnings[0].message, /A saved Wealthfolio row may be the sale or cash from an earlier import of this row\./);
  });

  test("a bounced payment does not release a redemption that an equal purchase row may undo", () => {
    const restore = { ...restored, description: "Reinstatement of units" };
    const bounce = { ...repaid, description: "Account Closed OR Transferred" };
    const mapping = map(statement(scheme("A", [extinguished, restore, bounce], { open: "171.447" })));
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(mapping.warnings.map((w) => w.rows), [[extinguished, restore], [bounce]]);
    assert.match(mapping.warnings[1].message, /5 Apr 2021.*Reinstatement of units.*30 Mar 2021.*Payment - Units Extinguished.*Check all three rows/);
  });

  test("a reversal worded as a failed payment names a purchase whichever way its units go", () => {
    // With more units it moves the same way as a purchase, so it can't cancel an unrelated redemption.
    for (const description of ["Payment not received - Reversed", "Cheque Dishonoured", "Insufficient balance"]) {
      const undone = { ...putBack, description };
      const mapping = map(statement(scheme("A", [extinguished, undone], { open: "171.447" })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[extinguished]], description);
      assert.match(mapping.warnings.find((w) => w.rows.includes(undone))!.message, /move in the same direction as the named trade/, description);
    }
  });

  test("a reversal that names a sale of IDCW reinvestment or bonus units is a trade's", () => {
    // A sale of reinvested-dividend units, put back: matched with the redemption, not held as a dividend.
    const sale = { ...extinguished, description: "Redemption of IDCW Reinvestment units" };
    const putSaleBack = { ...putBack, description: "Redemption of IDCW Reinvestment units - Reversed" };
    const matched = map(statement(scheme("A", [sale, putSaleBack], { open: "171.447" })));
    assert.deepEqual(matched.transactions, []);
    assert.match(matched.warnings[0].message, /^This redemption matches the reversal by units and amount/);
    // A reversal with fewer units that names a sale of bonus units undoes bonus units moving in, not a trade.
    const undone = { ...bounced, description: "Redemption of Bonus Units - Reversal" };
    const held = map(statement(scheme("A", [purchase, undone])));
    assert.deepEqual(held.transactions.map((t) => t.rows), [[purchase]]);
    assert.deepEqual(summary(held).warnings, ["This reversal of a unit movement isn't imported. Check both rows against the PDF."]);
  });

  test("a switch reversal that names its direction after the plan's name in brackets is read by it", () => {
    const switchIn = { ...purchase, type: "SWITCH_IN" as const satisfies TransactionType, description: "S T P (Systematic Transfer Plan) In" };
    const undone = { ...reversal, description: "S T P (Systematic Transfer Plan) Out - Reversal" };
    // It names a switch out and moves the same way, so it can't cancel the switch in.
    const mapping = map(statement(scheme("A", [switchIn, undone])));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[switchIn]]);
    assert.match(mapping.warnings.find((w) => w.rows.includes(undone))!.message, /move in the same direction as the named trade/);
  });

  test("a credit that may undo an earlier bounced payment is held with the redemption it might undo", () => {
    const sale = tx("2023-10-02", "REDEMPTION", "-500.00", "-10.000", "50.0000", { description: "Redemption" });
    const sip = tx("2023-10-05", "PURCHASE_SIP", "500.00", "10.000", "50.0000", { description: "SIP Purchase" });
    const bounce = tx("2023-10-09", "REDEMPTION", "-500.00", "-10.000", "50.0000", { description: "Account Closed OR Transferred" });
    const credit = tx("2023-10-12", "REVERSAL", "500.00", "10.000", "50.0000", { description: "Transaction Reversed" });
    const mapping = map(statement(scheme("A", [sale, sip, bounce, credit], { open: "10.000" })));
    assert.deepEqual(mapping.transactions, []);
    assert.match(mapping.warnings.find((w) => w.rows.includes(credit))!.message, /^An earlier bounced payment on 9 Oct 2023 \(“Account Closed OR Transferred”\) has opposite units and amount/);
    // The redemption is held too: here the SIP could also put it back, so that warning comes first.
    assert.ok(mapping.warnings.some((w) => w.rows.includes(sale)));
    // With no SIP between, the credit's possible redemption is held, naming both.
    const direct = map(statement(scheme("A", [sale, bounce, credit], { open: "20.000" })));
    assert.deepEqual(direct.transactions, []);
    assert.match(direct.warnings.find((w) => w.rows.includes(sale))!.message, /may undo this redemption or the bounced payment/);
    // Without a bounce, the credit is matched with the redemption as before.
    const plain = map(statement(scheme("A", [sale, credit], { open: "10.000" })));
    assert.deepEqual(plain.warnings.map((w) => w.rows), [[sale, credit]]);
  });

  test("a switch-out reversal still matches its switch when an equal bounced payment precedes it", () => {
    const switchOut = tx("2023-10-02", "SWITCH_OUT", "-500.00", "-10.000", "50.0000", { description: "S T P (Systematic Transfer Plan) Out" });
    const bounce = tx("2023-10-09", "REDEMPTION", "-500.00", "-10.000", "50.0000", { description: "Account Closed OR Transferred" });
    const undone = tx("2023-10-12", "REVERSAL", "500.00", "10.000", "50.0000", { description: "S T P (Systematic Transfer Plan) Out - Reversal" });
    const mapping = map(statement(scheme("A", [switchOut, bounce, undone], { open: "20.000" })));
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(mapping.warnings.map((w) => w.rows), [[bounce], [switchOut, undone]]);
    assert.equal(mapping.warnings[1].message, verifyPair("switch out"));
  });

  test("an IDCW reinvestment reversal leaves an equal switch alone", () => {
    const dividend = { ...purchase, type: "DIVIDEND_REINVEST" as const satisfies TransactionType, description: "IDCW Reinvestment @ Rs.1.00 per unit", dividend_rate: "1" };
    const switchIn = { ...purchase, type: "SWITCH_IN" as const satisfies TransactionType, description: "Switch In" };
    const undone = { ...reversal, description: "IDCW Reinvestment Reversed" };
    const mapping = map(statement(scheme("A", [dividend, switchIn, undone])));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[dividend], [switchIn]]);
    assert.deepEqual(mapping.warnings.map((w) => w.rows), [[undone]]);
    assert.match(mapping.warnings[0].message, /reversal of a reinvested dividend isn't imported/);
  });

  test("a reversal moving the same way as its named switch leaves unrelated switches alone", () => {
    const switchIn = { ...purchase, type: "SWITCH_IN" as const satisfies TransactionType, description: "Switch In - From Fictiva Liquid Fund" };
    const switchOut = { ...extinguished, type: "SWITCH_OUT" as const satisfies TransactionType, description: "S T P Out (To Fictiva Liquid Fund)" };
    for (const [unrelated, undone] of [
      [switchIn, { ...reversal, description: `${switchOut.description}-Reversed` }],
      [switchOut, { ...putBack, description: `${switchIn.description}-Reversed` }],
      [switchIn, { ...reversal, description: "Switch-Out - To Fictiva Liquid Fund-Reversed" }],
      [switchOut, { ...putBack, description: "Switch-In - From Fictiva Liquid Fund-Reversed" }],
      [switchOut, { ...putBack, description: "Systematic Transfer Plan In - From Fictiva Liquid Fund-Reversed" }],
    ] as const) {
      const mapping = map(statement(scheme("A", [unrelated, undone], { open: "171.447" })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[unrelated]], undone.description);
      assert.match(summary(mapping).warnings[0], /move in the same direction as the named trade/);
    }
  });

  test("a bonus, transmission or segregated credit reversal never cancels an equal paid trade", () => {
    const movement = "This reversal of a unit movement isn't imported. Check both rows against the PDF.";
    // A bonus reversal is matched only with a bonus allotment, without a payment.
    const paid = "This bonus reversal lists -₹999.95, which reversing bonus units allotted without a payment doesn't have, so it isn't imported. Check it and the allotment it undoes against the PDF.";
    // #426: a segregated credit's reversal only with a credit, without a payment; a transmission's only with a transmission.
    const paidCredit = "This reversal of segregated units lists -₹999.95, which reversing units credited without a payment doesn't have, so it isn't imported. Check it and the credit it undoes against the PDF.";
    const noTransmission = "No earlier transmission in has the opposite units and amount, so this reversal isn't imported. Check the PDF for a partial or combined reversal or a transmission on an earlier statement. When Wealthfolio has the transfer it undoes, correct or delete that transfer there. If that transfer is linked with one in another account, deleting either deletes both, so check both folios against the PDF first.";
    for (const [description, message] of [
      ["Bonus Reversal", paid], ["SIP Bonus Reversal", paid], ["Purchase - Bonus Units - Reversed", paid],
      ["Creation of units - Segregated Portfolio-Reversed", paidCredit],
      ["Transmission In Reversal", noTransmission], ["Purchase Transmission In-Reversed", noTransmission], ["Reversal of Purchase Transmission In", noTransmission],
    ] as const) {
      const undone = { ...reversal, description };
      const mapping = map(statement(scheme("A", [purchase, undone])));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[purchase]], description);
      assert.deepEqual(summary(mapping).warnings, [message], description);
    }
    // A no-payment reversal ignores regular purchases and SIPs of the opposite units.
    for (const amount of [null, "0.00"]) {
      const undone = { ...reversal, amount, description: "Bonus Reversal" };
      for (const type of ["PURCHASE", "PURCHASE_SIP"] as const) {
        for (const paid of [purchase.amount, amount]) {
          const trade = { ...purchase, type, amount: paid };
          const mapping = map(statement(scheme("A", [trade, undone])));
          assert.deepEqual(mapping.transactions.map((t) => t.rows), paid === purchase.amount ? [[trade]] : []);
          assert.match(mapping.warnings.find((w) => w.rows.includes(undone))!.message,
            /^No earlier bonus allotment has the opposite units, so this reversal isn't imported\./);
        }
      }
    }
    for (const [description, message] of [
      ["Redemption Transmission Out - Reversed", noTransmission.replace("transmission in", "transmission out")],
      ["Bonus Reversal", movement],
      ["Creation of units - Segregated Portfolio-Reversed", movement],
    ] as const) {
      const undone = { ...putBack, description };
      const mapping = map(statement(scheme("A", [extinguished, undone], { open: "171.447" })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[extinguished]], description);
      assert.deepEqual(mapping.warnings.filter((w) => w.leftOut).map((w) => w.message), [message], description);
    }
  });

  test("an unnamed reversal holds a possible switch match for review without suppressing the switch", () => {
    const switchIn = { ...purchase, type: "SWITCH_IN" as const satisfies TransactionType, description: "Switch In - From Fictiva Liquid Fund" };
    const switchOut = { ...extinguished, type: "SWITCH_OUT" as const satisfies TransactionType, description: "Switch Out - To Fictiva Liquid Fund" };
    for (const [trade, switched, undone, open] of [
      [purchase, switchIn, { ...reversal, description: "Reversal" }, "0"],
      [purchase, switchIn, { ...reversal, description: "Name Mismatch" }, "0"],
      [extinguished, switchOut, { ...putBack, description: "Reversal" }, "171.447"],
    ] as const) {
      const mapping = map(statement(scheme("A", [switched, undone], { open })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[switched]], undone.description);
      assert.deepEqual(mapping.warnings.map((w) => w.rows), [[undone]]);
      assert.ok(mapping.warnings[0].message.includes(switched.description));
      assert.match(mapping.warnings[0].message, /Check both rows and any other possible matches against the PDF/);
      const both = map(statement(scheme("A", [trade, switched, undone], { open })));
      assert.deepEqual(both.transactions.map((t) => t.rows), [[switched]], undone.description);
      assert.deepEqual(both.warnings.map((w) => w.rows), [[trade, undone]]);
    }
  });

  test("an equal charge follows each of two equal SIP purchases or switches in, one of which casparser 1.5.0 retypes", () => {
    for (const [type, description] of [["PURCHASE_SIP", "SIP Purchase-Reversed"], ["SWITCH_IN", "Switch Out-Reversed"]] as const) {
      const trade = { ...restored, type };
      const retyped = { ...restored, type: "REVERSAL" as const satisfies TransactionType, description };
      const first = charge(restored.date, "STAMP_DUTY_TAX", "0.25");
      const mapping = map(statement(scheme("A", [trade, first, retyped, { ...first }])));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[trade, first]], description);
    }
  });

  test("a retyped credit can match a zero-cost segregated purchase saved without an ID", () => {
    const credit = tx("2024-02-16", "SEGREGATION", null, "100.000", null, { description: "Creation of units - Segregated Portfolio-Reversed" });
    const [legacy] = rowsOf(map(statement(scheme("A", [credit]))));
    assert.equal(legacy.amount, "0");
    const data = statement(scheme("A", [{ ...credit, type: "REVERSAL" as const satisfies TransactionType }]));
    const mapping = map(data, indexed([{ ...legacy, sourceRecordId: undefined }]));
    assert.match(summary(mapping).warnings[0], /Wealthfolio has a purchase or cash matching this reversal/);
  });

  test("a reversed sale of bonus units cancels the paid redemption", () => {
    const sale = { ...extinguished, description: "Redemption of Bonus Units" };
    const undone = { ...putBack, description: "Redemption of Bonus Units-Reversed" };
    const mapping = map(statement(scheme("A", [sale, undone], { open: "171.447" })));
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.message]), [
      [[sale, undone], verifyPair("redemption")],
    ]);
  });

  test("an opposite reversal of a named redemption leaves unrelated purchases alone", () => {
    const unrelated = { ...purchase, date: "2021-03-29", amount: putBack.amount, units: putBack.units, nav: putBack.nav };
    for (const description of [putBack.description, "Redemption - Instalment No 12-Reversed"]) {
      const undoRefund = { ...putBack, date: repaid.date, units: extinguished.units, amount: extinguished.amount, description };
      const mapping = map(statement(scheme("A", [unrelated, extinguished, putBack, undoRefund], { open: "171.447" })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[unrelated]], description);
      const warning = mapping.warnings.find((w) => w.rows.includes(undoRefund));
      assert.match(warning!.message, /move in the same direction as the named trade.*Check whether it undoes an earlier reversal/);
    }
  });

  test("a reversed trade in a fund left out whole gets the warning it gets elsewhere, as Wealthfolio can have it from an earlier import", () => {
    const blocked = (alreadyImported: MappingInput["alreadyImported"] = () => false) => ({ target: (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, openingCovered: false }), alreadyImported });
    const read = (options: Partial<MappingInput>) => map(statement(scheme("A", [purchase, reversal], { open: "10.000" })), options);
    const pairOf = (mapping: Mapping) => mapping.warnings.find((w: MappingWarning) => w.rows.length);
    for (const saved of [false, true]) {
      const alreadyImported = (activity: ActivityImport) => saved && activity.activityType === "BUY";
      const mapping = read(blocked(alreadyImported));
      assert.deepEqual(mapping.transactions, []);
      assert.ok(mapping.warnings.some((w) => !w.rows.length && /starts with 10\.000 units/.test(w.message)));
      const pair = pairOf(mapping);
      assert.deepEqual(pair!.rows, [purchase, reversal]);
      // The same text as in a fund that's read: Wealthfolio's rows are checked here too.
      assert.equal(pair!.message, pairOf(read({ alreadyImported }))!.message, String(saved));
    }
    assert.match(pairOf(read(blocked((activity: ActivityImport) => activity.activityType === "BUY")))!.message, /Wealthfolio has a possible match for the purchase or its cash\./);
    // Found by its row ID alone, as an earlier import of the purchase saved it.
    const saved = indexed(rowsOf(map(statement(scheme("A", [purchase])))));
    const byId = { target: (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, openingCovered: false }), ...saved };
    assert.match(pairOf(read(byId))!.message, /Wealthfolio has a possible match for the purchase or its cash\./);
  });

  test("an unbuildable reversed purchase gets the same cleanup advice when the fund is left out whole", () => {
    const stamp = charge(purchase.date, "STAMP_DUTY_TAX", "0.05");
    const blocked = (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, openingCovered: false });
    for (const rows of [[purchase, stamp, { ...stamp }, reversal], [{ ...purchase, nav: null }, reversal]]) {
      const data = statement(scheme("A", rows, { open: "10.000" }));
      const warning = (mapping: Mapping) => mapping.warnings.find((w: MappingWarning) => w.rows.includes(reversal))!.message;
      const message = warning(map(data, { target: blocked }));
      assert.match(message, /If Wealthfolio has the purchase from an earlier import/);
      assert.equal(message, warning(map(data)));
    }
  });

  test("a possible redemption reversal checks the bank row by ID even when the fund is left out whole", () => {
    const open = "171.447";
    const [sale] = map(statement(scheme("A", [extinguished], { open })), { target: banked }).transactions;
    const data = statement(scheme("A", [extinguished, restored], { open }));
    const blocked = (folio: CasFolio, s: CasScheme) => ({ ...banked(folio, s), openingCovered: false });
    for (const target of [banked, blocked]) {
      const warning = (saved: ActivityImport) => map(data, { target, ...indexed([saved]) }).warnings.find((w) => w.rows.includes(restored))!.message;
      assert.match(warning(sale.bank!), /Delete saved sale and cash rows only after confirming this is a reversal/);
      assert.doesNotMatch(warning({ ...sale.bank!, sourceRecordId: undefined }), /Delete saved sale and cash rows/);
    }
  });

  test("an unmatched reversal in a fund left out whole keeps its own warning, with no saved match", () => {
    const blocked = { target: (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, openingCovered: false }) };
    const mapping = map(statement(scheme("A", [putBack], { open: "10.000" })), blocked);
    assert.deepEqual(mapping.transactions, []);
    assert.ok(mapping.warnings.some((w) => !w.rows.length && /starts with 10\.000 units/.test(w.message)));
    const own = mapping.warnings.find((w) => w.rows.includes(putBack));
    assert.match(own?.message ?? "", /^No matching redemption was found in the statement/);
  });

  test("a reversal with more units that names a purchase leaves an unrelated redemption alone", () => {
    for (const description of ["Purchase SIP - Reversed", "Systematic Investment Purchase-Reversed"]) {
      const redoPurchase = { ...putBack, description };
      const mapping = map(statement(scheme("A", [extinguished, redoPurchase], { open: "171.447" })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[extinguished]], description);
      const warning = mapping.warnings.find((w) => w.rows.includes(redoPurchase));
      assert.match(warning!.message, /move in the same direction as the named trade.*Check whether it undoes an earlier reversal/, description);
    }
  });

  test("a reversal that puts units back without its redemption, or with more than one candidate, is a warning", () => {
    assert.deepEqual(summary(map(statement(scheme("A", [putBack])))).warnings, [
      "No matching redemption was found in the statement, so the reversal isn't imported. Find in the PDF which redemption it reverses. Delete saved trade and cash rows only after checking that they belong to that trade and fund. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.",
    ]);
    const twice = summary(map(statement(scheme("A", [extinguished, { ...extinguished, date: "2021-03-31" }, putBack], { open: "342.894" }))));
    assert.equal(twice.rows.length, 2);
    assert.match(twice.warnings[0], /^2 redemptions in the statement could be the one this reverses, so the reversal isn't imported\. Find in the PDF which redemption it reverses\. After importing, delete saved trade and cash rows only after checking that they belong to that trade and fund\. If that cash is a transfer/);
  });

  test("a reversal undoes only a row the other way: fewer units a purchase, more units a redemption", () => {
    const bought = { ...restored, type: "PURCHASE_SIP" as const satisfies TransactionType };
    const undone = { ...extinguished, type: "REVERSAL" as const satisfies TransactionType, date: "2021-04-20", description: "Reversal" };
    // A reversal with fewer units passes over an earlier redemption, and one with more an earlier purchase.
    for (const rows of [[extinguished, undone], [bought, { ...putBack, date: "2021-04-20" }]]) {
      const mapping = map(statement(scheme("A", rows, { open: "171.447" })));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[rows[0]]]);
      assert.match(mapping.warnings[0].message, /^No matching (trade|redemption) was found/);
    }
    // A reversal comes before the purchase that may put a redemption back.
    const mapping = map(statement(scheme("A", [extinguished, putBack, { ...restored, date: "2021-04-20" }], { open: "171.447" })));
    assert.deepEqual(mapping.transactions.map((t) => t.rows[0].date), ["2021-04-20"]);
    assert.equal(mapping.warnings[0].message, verifyPair("redemption"));
  });

  test("a later row with opposite units and amount is left out as a possible redemption reversal", () => {
    const mapping = map(statement(scheme("A", [extinguished, charge("2021-03-30", "STT_TAX", "0.05"), restored, repaid], { open: "171.447" })));
    assert.deepEqual(summary(mapping).rows, [["SELL", "", "171.447", "5126.7453516", "", "WITHDRAWAL"]]);
    assert.equal(mapping.transactions[0].rows[0], repaid);
    assert.deepEqual(
      mapping.warnings.map((w) => [w.rows.map((row) => row.type), w.message]),
      [[["REDEMPTION", "STT_TAX", "PURCHASE"], "A later row has the opposite units and amount to this redemption. This could be a reversal or a new purchase, so neither row is imported. Check the statement and handle these rows by hand."]],
    );
  });

  test("an earlier import needs review before deleting a possible reversed redemption", () => {
    for (const existing of ["SELL", "WITHDRAWAL", "TRANSFER_OUT"]) {
      const asked: ActivityType[] = [];
      const cashType = existing === "TRANSFER_OUT" ? "TRANSFER_OUT" : "WITHDRAWAL";
      const mapping = map(statement(scheme("A", [extinguished, restored], { open: "171.447" })), {
        target: (folio, s) => ({ ...input().target(folio, s)!, bankAccountId: existing === "TRANSFER_OUT" ? "bank-1" : undefined }),
        alreadyImported: (activity) => (asked.push(activity.activityType), activity.activityType === existing),
      });
      assert.deepEqual(asked, existing === "SELL" ? ["SELL"] : ["SELL", cashType]);
      assert.deepEqual(mapping.transactions, []);
      assert.match(mapping.warnings[0].message, /could be a reversal or a new purchase/);
      assert.match(mapping.warnings[0].message, /Delete saved sale and cash rows only after confirming this is a reversal and checking that those rows belong to the sale and fund it reverses\./);
      assert.match(mapping.warnings[0].message, /If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer\. Delete the bank account's side only if it belongs to the same import\. Keep any row from your bank statement\.$/);
    }
    const mapping = map(statement(scheme("A", [{ ...extinguished, nav: null }, restored], { open: "171.447" })));
    assert.deepEqual(mapping.transactions, []);
    assert.match(mapping.warnings[0].message, /Delete saved sale and cash rows only after confirming this is a reversal and checking that those rows belong to the sale and fund it reverses\./);
    assert.match(mapping.warnings[0].message, /If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer\. Delete the bank account's side only if it belongs to the same import\. Keep any row from your bank statement\.$/);
  });

  test("an explicit purchase reversal takes priority over a possible redemption reversal, which holds the redemption", () => {
    for (const type of ["PURCHASE", "PURCHASE_SIP"] as const) {
      const bought = { ...restored, type, description: type === "PURCHASE" ? "Purchase" : "SIP Purchase" };
      const undone = { ...repaid, type: "REVERSAL" as const satisfies TransactionType, description: "Purchase Reversal" };
      const mapping = map(statement(scheme("A", [extinguished, bought, undone], { open: "171.447" })));
      // The reversal may undo a purchase on an earlier statement, and this purchase put the redemption back.
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(mapping.warnings.map((w) => w.rows), [[extinguished], [bought, undone]]);
      assert.match(
        mapping.warnings[0].message,
        new RegExp(`^The purchase on 5 Apr 2021 \\(“${bought.description}”\\) has opposite units and amount and may put this redemption's units back, and the reversal on 20 Apr 2021 \\(“Purchase Reversal”\\) may undo that purchase, so this redemption isn't imported\\. Check all three rows against the PDF\\.`),
      );
      assert.equal(mapping.warnings[1].message, verifyPair("purchase"));
      // A redemption with other figures is imported.
      const other = { ...extinguished, amount: "-5000.14", units: "-167.213" };
      const kept = map(statement(scheme("A", [other, bought, undone], { open: "167.213" })));
      assert.deepEqual(kept.transactions.map((t) => t.rows), [[other]]);
      assert.deepEqual(kept.warnings.map((w) => w.rows), [[bought, undone]]);
    }
  });

  test("a redemption a claimed purchase may put back keeps its other problem and doesn't block a later pairing", () => {
    const bought = { ...restored, description: "Purchase" };
    const undone = { ...repaid, type: "REVERSAL" as const satisfies TransactionType, description: "Purchase Reversal" };
    const heldNote = "The purchase on 5 Apr 2021 (“Purchase”) has opposite units and amount and may put this redemption's units back, and the reversal on 20 Apr 2021 (“Purchase Reversal”) may undo that purchase, so this redemption isn't imported. Check all three rows against the PDF.";
    // A same-day redemption and one STT leave the charge unclear: both problems are named.
    const other = tx("2021-03-30", "REDEMPTION", "-1495.14", "-50.000", "29.9028", { description: "Redemption" });
    const stt = charge("2021-03-30", "STT_TAX", "0.10");
    const charged = map(statement(scheme("A", [extinguished, other, stt, bought, undone], { open: "221.447" })));
    assert.deepEqual(charged.transactions, []);
    assert.equal(
      charged.warnings.find((w) => w.rows[0] === extinguished)!.message,
      `Can't tell which of the 2 transactions on this day the ₹0.10 STT belongs to. ${heldNote}`,
    );
    // A later equal purchase still pairs with the redemption, with its usual warning.
    const again = { ...restored, date: "2021-04-25", description: "Purchase" };
    const paired = map(statement(scheme("A", [extinguished, bought, undone, again], { open: "171.447" })));
    const alone = map(statement(scheme("A", [extinguished, again], { open: "171.447" })));
    assert.deepEqual(paired.transactions, []);
    assert.deepEqual(paired.warnings.map((w) => w.rows), [[bought, undone], [extinguished, again]]);
    assert.equal(paired.warnings[1].message, alone.warnings[0].message);
  });

  test("a fund left out for its opening units still names a redemption a claimed purchase may put back", () => {
    const bought = { ...restored, description: "Purchase" };
    const undone = { ...repaid, type: "REVERSAL" as const satisfies TransactionType, description: "Purchase Reversal" };
    const rows = [extinguished, bought, undone];
    const imported = map(statement(scheme("A", rows, { open: "171.447" })));
    const held = map(statement(scheme("A", rows, { open: "171.447" })), {
      target: (folio, s) => ({ ...input().target(folio, s)!, openingCovered: false }),
    });
    assert.deepEqual(held.transactions, []);
    assert.deepEqual(held.warnings.map((w) => w.rows), [[], [extinguished], [bought, undone]]);
    assert.match(held.warnings[0].message, /^The statement starts with 171\.447 units bought before/);
    assert.deepEqual(held.warnings.slice(1).map((w) => w.message), imported.warnings.map((w) => w.message));
    assert.deepEqual(held.outcomes.map((o) => o.leftOut!.kind), ["opening", "opening", "opening"]);
    const unchosen = map(statement(scheme("A", rows)), { target: () => undefined });
    assert.deepEqual(unchosen.warnings.map((w) => w.rows), [[]]);
    const unbalanced = map(statement(scheme("A", rows, { open: "171.447", close: "999", close_calculated: "171.447" })));
    assert.equal(unbalanced.warnings[0].unbalanced, true);
    assert.equal(unbalanced.warnings.find((w) => w.rows.includes(extinguished))!.message, imported.warnings[0].message);
    // Only the note: the redemption's own problems are the fund's to report.
    const other = tx("2021-03-30", "REDEMPTION", "-1495.14", "-50.000", "29.9028", { description: "Redemption" });
    const charged = map(statement(scheme("A", [extinguished, other, charge("2021-03-30", "STT_TAX", "0.10"), bought, undone], { open: "221.447" })), {
      target: (folio, s) => ({ ...input().target(folio, s)!, openingCovered: false }),
    });
    assert.deepEqual(charged.warnings.map((w) => w.rows), [[], [extinguished, charge("2021-03-30", "STT_TAX", "0.10")], [bought, undone]]);
    assert.equal(charged.warnings[1].message, imported.warnings[0].message);
  });

  test("a redemption can be paired only once", () => {
    const bought = { ...restored, type: "PURCHASE_SIP" as const satisfies TransactionType, date: "2021-04-10" };
    const mapping = map(statement(scheme("A", [extinguished, restored, bought], { open: "171.447" })));
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[bought]]);
    assert.deepEqual(mapping.warnings.map((w) => w.rows), [[extinguished, restored]]);
  });

  test("opposite unit movements without payment keep their separate warnings", () => {
    for (const amount of [null, "0.00"]) {
      for (const type of ["PURCHASE", "PURCHASE_SIP"] as const) {
        const removed = { ...extinguished, amount };
        const added = { ...restored, type, amount };
        const mapping = map(statement(scheme("A", [removed, added], { open: "171.447" })));
        assert.deepEqual(mapping.transactions, []);
        assert.deepEqual(mapping.warnings.map((w) => w.rows), [[removed], [added]]);
        assert.deepEqual(summary(mapping).warnings, [
          "Units removed without a payment, such as a transmission or a move to another folio, aren't imported yet.",
          "This purchase row adds units without a payment and doesn't say why, so it isn't imported. Check it against the PDF.",
        ]);
      }
    }
  });

  test("a purchase reverses no redemption unless exactly one earlier redemption has the same units and amount", () => {
    const cases = [
      [restored, extinguished],
      [extinguished, { ...restored, amount: "5000.00" }],
      [extinguished, { ...restored, units: "171.446" }],
      [extinguished, { ...extinguished, date: "2021-03-31" }, restored],
    ];
    for (const rows of cases) {
      const mapping = map(statement(scheme("A", rows, { open: "342.894" })));
      assert.equal(mapping.transactions.length, rows.length);
      assert.ok(mapping.warnings.every((w) => !w.leftOut));
    }
  });
});

describe("mergers", () => {
  const out = tx("2024-08-01", "SWITCH_OUT_MERGER", "-1000.00", "-100.000", "10.0000");
  const into = tx("2024-08-01", "SWITCH_IN_MERGER", "1000.00", "50.000", "20.0000");
  const group = (mapping: Mapping) => mapping.transactions.find((t: MappedTransaction) => t.arriving)!.activity.sourceGroupId;

  test("a matched merger is a fund conversion, with no cash", () => {
    const mapping = map(statement(scheme("A", [out]), scheme("B", [into])));
    assert.deepEqual(mapping.warnings, []);
    assert.equal(mapping.transactions.length, 1);
    const [{ scheme: name, rows, activity, arriving, earlier }] = mapping.transactions;
    assert.deepEqual([name, rows, arriving!.scheme, arriving!.rows], ["A", [out], "B", [into]]);
    assert.deepEqual(
      [activity, arriving!.activity].map((r) => [r.subtype, r.symbol, r.quantity, r.date, r.symbolName]),
      [
        ["CONVERSION_OUT", "INF-A", "100.000", "2024-08-01", "A"],
        ["CONVERSION_IN", "INF-B", "50.000", "2024-08-01", "B"],
      ],
    );
    // What v1.2.0 and earlier imported instead.
    assert.deepEqual(
      earlier!.map((r) => [r.activityType, r.symbol, r.quantity ?? "", r.amount]),
      [
        ["SELL", "INF-A", "100.000", "1000"],
        ["WITHDRAWAL", "", "", "1000"],
        ["BUY", "INF-B", "50.000", "1000"],
        ["DEPOSIT", "", "", "1000"],
      ],
    );
  });

  test("a reversal of either side leaves the whole merger out, even without a payment", () => {
    const leaving = { ...out, amount: "0" };
    const arriving = { ...into, amount: "0" };
    for (const [side, units, kind] of [["A", "100.000", "sale"], ["B", "-50.000", "purchase"]] as const) {
      const undone = tx("2024-08-02", "REVERSAL", null, units, null, { description: "Switch Merger - Reversed" });
      const mapping = map(statement(scheme("A", side === "A" ? [leaving, undone] : [leaving]), scheme("B", side === "B" ? [arriving, undone] : [arriving])));
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(mapping.outcomes.map((row) => row.leftOut!.kind).sort(), ["reversal", "reversal", "row"]);
      assert.deepEqual(summary(mapping).warnings.sort(), [
        `${verifyPair(`merger ${kind}`)} Review both sides of the merger against the PDF. In Wealthfolio, check the conversion or any trades and cash from an older import.`,
        "A reversal matches the other half of this merger, so neither half is imported.",
      ].sort());
      const later = { ...undone, date: "2024-08-03" };
      const repeated = map(statement(scheme("A", side === "A" ? [leaving, undone, later] : [leaving]), scheme("B", side === "B" ? [arriving, undone, later] : [arriving])));
      assert.deepEqual(repeated.transactions, []);
      assert.deepEqual(repeated.outcomes.map((row) => row.leftOut!.kind).sort(), ["reversal", "reversal", "row", "row"]);
      assert.match(repeated.warnings.find((w) => w.rows.includes(undone))!.message, /The later reversal on 3 Aug 2024/);
      assert.match(repeated.warnings.find((w) => w.rows.includes(later))!.message, /earlier reversal on 2 Aug 2024/);
      assert.match(repeated.warnings.find((w) => w.rows.includes(side === "A" ? arriving : leaving))!.message, /A reversal matches the other half/);
    }
  });

  test("an unmatched reversal formerly read as a same-day merger leg keeps the conversion out", () => {
    const undone = tx(out.date, "REVERSAL", "999.00", "100.000", null, { description: "Switch Out Merger - Reversed" });
    for (const rows of [[out, undone], [{ ...undone, amount: "1000.00" }, out]]) {
      const mapping = map(statement(scheme("A", rows), scheme("B", [into])));
      assert.deepEqual(mapping.transactions, []);
      for (const leg of [out, into]) {
        assert.match(mapping.warnings.find((w) => w.rows.includes(leg))!.message, /Switch Out Merger - Reversed.*could affect this conversion/);
      }
    }
    const otherDay = map(statement(scheme("A", [out, { ...undone, date: "2024-08-02" }]), scheme("B", [into])));
    assert.equal(otherDay.transactions.length, 1);
  });

  test("an unmatched merger reversal with more units holds a conversion through its outgoing leg, and one with fewer through its incoming leg", () => {
    // A positive "Merger - Reversed" that casparser 1.4.1 read as a purchase, and a negative
    // "Switch In Merger - Reversal" it read as a reversal: neither was a merger leg to it.
    const puts = tx(out.date, "REVERSAL", "999.00", "100.000", null, { description: "Merger - Reversed" });
    const takes = tx(out.date, "REVERSAL", "-999.00", "-50.000", null, { description: "Switch In Merger - Reversal" });
    for (const data of [statement(scheme("A", [out, puts]), scheme("B", [into])), statement(scheme("A", [out]), scheme("B", [into, takes]))]) {
      const mapping = map(data);
      assert.deepEqual(mapping.transactions, []);
      for (const leg of [out, into]) {
        assert.match(mapping.warnings.find((w) => w.rows.includes(leg))!.message, /could affect this conversion/);
      }
    }
  });

  test("an unmatched reversal naming a merger holds both same-day legs when it could undo one", () => {
    const undone = tx(out.date, "REVERSAL", "-1000.00", "-50.000", null, { description: "Merger - Reversed" });
    const matching = map(statement(scheme("A", [out]), scheme("B", [undone, into])));
    assert.deepEqual(matching.transactions, []);
    for (const leg of [out, into]) {
      assert.match(matching.warnings.find((w) => w.rows.includes(leg))!.message, /Merger - Reversed.*could affect this conversion/);
    }
    for (const data of [
      statement(scheme("A", [out]), scheme("B", [into]), scheme("C", [undone])),
      statement(scheme("A", [undone, out]), scheme("B", [into])),
      statement(scheme("A", [out]), scheme("B", [{ ...undone, description: "Merger Out - Reversed" }, into])),
    ]) {
      const unrelated = map(data);
      assert.equal(unrelated.transactions.length, 1);
      assert.ok(unrelated.transactions[0].arriving);
    }
  });

  test("an unmatched or ambiguous merger reversal directs users to both sides of the conversion", () => {
    const undone = tx("2024-08-03", "REVERSAL", "1000.00", "100.000", null, { description: "Switch Merger - Reversed" });
    for (const [rows, expected] of [
      [[undone], /^No matching merger sale was found/],
      [[out, { ...out, date: "2024-08-02" }, undone], /^2 merger sales in the statement could be the one this reverses/],
    ] satisfies [CasTransaction[], RegExp][]) {
      const mapping = map(statement(scheme("A", rows)));
      const warning = mapping.warnings.find((w) => w.rows.includes(undone))!.message;
      assert.match(warning, expected);
      assert.match(warning, /Review both sides of the merger against the PDF\. In Wealthfolio, check the conversion or any trades and cash from an older import\.$/);
    }
  });

  test("a reversal that names only a merger leaves an unrelated ordinary switch alone", () => {
    const regular = { ...out, type: "SWITCH_OUT" as const satisfies TransactionType };
    const undone = tx("2024-08-03", "REVERSAL", "1000.00", "100.000", null, { description: "Merger - Reversed" });
    const open = { open: "200" };
    const data = statement(scheme("A", [regular, out, undone], open), scheme("B", [into]));
    const read = map(data);
    assert.deepEqual(read.transactions.map((t) => t.rows), [[regular]]);
    const warning = (mapping: Mapping) => mapping.warnings.find((w: MappingWarning) => w.rows.includes(undone));
    assert.deepEqual(warning(read)!.rows, [out, undone]);
    const blocked = map(data, { target: (folio, s) => ({ ...input().target(folio, s)!, openingCovered: s.scheme !== "A" }) });
    assert.deepEqual(blocked.transactions, []);
    assert.equal(warning(blocked)!.message, warning(read)!.message);
    const unmatched = map(statement(scheme("A", [regular, undone], open)));
    assert.deepEqual(unmatched.transactions.map((t) => t.rows), [[regular]]);
    assert.match(warning(unmatched)!.message, /^No matching merger sale was found/);
  });

  test("a reversal moving the same way as its named merger leaves an unrelated conversion alone", () => {
    for (const description of ["Switch In Merger - Reversed", "Merger In - Reversed"]) {
      const undone = tx("2024-08-02", "REVERSAL", "1000.00", "100.000", null, { description });
      const mapping = map(statement(scheme("A", [out, undone]), scheme("B", [into])));
      assert.equal(mapping.transactions.length, 1);
      assert.ok(mapping.transactions[0].arriving);
      const [warning] = summary(mapping).warnings;
      assert.match(warning, /move in the same direction.*Review both sides of the merger against the PDF/);
    }
  });

  test("an explicit switch direction takes priority over an earlier merger phrase", () => {
    const undone = tx("2024-08-02", "REVERSAL", "1000.00", "100.000", null, { description: "Merger in Fictiva Growth Fund - Switch Out Reversed" });
    const mapping = map(statement(scheme("A", [out, undone]), scheme("B", [into])));
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(mapping.warnings.find((w) => w.rows.includes(undone))!.rows, [out, undone]);
  });

  test("a conversion needs no amount or NAV, but keeps known fields to check earlier imports", () => {
    const mapping = map(statement(scheme("A", [{ ...out, nav: null }]), scheme("B", [into])));
    assert.equal(mapping.transactions.length, 1);
    assert.equal(mapping.transactions[0].earlier!.length, 4);
    assert.deepEqual(mapping.transactions[0].earlier!.map((r) => r.activityType), ["SELL", "WITHDRAWAL", "BUY", "DEPOSIT"]);
    assert.equal(mapping.transactions[0].earlier![0].unitPrice, undefined);
    assert.equal(mapping.transactions[0].earlier![0].amount, undefined);
  });

  test("a merger's group is the same on every statement that lists it, and different for each merger", () => {
    const first = group(map(statement(scheme("A", [out]), scheme("B", [into]))));
    assert.equal(group(map(statement(scheme("A", [out]), scheme("B", [into])))), first);
    // Both statement issuers can print different codes or omit the same fund's ISIN.
    for (const rta of ["KARVY", "KFIN", "KFINTECH"]) {
      const kfin = statement(
        scheme("A", [out], { isin: null, rta, rta_code: "OLD-A" }),
        scheme("B", [into], { isin: null, rta, rta_code: "NEW-B" }),
      );
      kfin.file_type = "KFINTECH";
      const target = (folio: CasFolio, s: CasScheme) => input().target(folio, { ...s, isin: `INF-${s.scheme}` })!;
      assert.equal(group(map(kfin, { target })), first);
    }
    // An overlapping statement: another period, other rows, the folio number spaced differently.
    const overlapping = statement(
      scheme("A", [tx("2024-06-10", "PURCHASE", "1000.00", "100.000", "10.0000"), out]),
      scheme("B", [into, tx("2024-09-10", "PURCHASE", "1000.00", "50.000", "20.0000")]),
    );
    overlapping.statement_period = { from: "01-Apr-2024", to: "31-Mar-2026" };
    overlapping.folios[0].folio = " F 1 ";
    assert.equal(group(map(overlapping, { target: (folio, s) => ({ ...input().target(folio, s)!, accountId: "account-F1" }) })), first);
    assert.ok(!first!.includes("F1"));

    // The same folio imported into another account is another conversion: Wealthfolio's groups span accounts.
    assert.notEqual(
      group(map(statement(scheme("A", [out]), scheme("B", [into])), { target: (folio, s) => ({ ...input().target(folio, s)!, accountId: "account-2" }) })),
      first,
    );
    // The same merger in two folios of one account is two conversions.
    const twoFolios = statement(scheme("A", [out]), scheme("B", [into]));
    twoFolios.folios.push({ ...twoFolios.folios[0], folio: "F2" });
    const mapping = map(twoFolios, { target: (folio, s) => ({ ...input().target(folio, s)!, accountId: "account-1" }) });
    const groups = mapping.transactions.map((t) => t.activity.sourceGroupId);
    assert.equal(groups.length, 2);
    assert.notEqual(groups[0], groups[1]);
    // Another day, or other funds, is another merger.
    assert.notEqual(group(map(statement(scheme("A", [{ ...out, date: "2024-08-02" }]), scheme("B", [{ ...into, date: "2024-08-02" }])))), first);
    assert.notEqual(group(map(statement(scheme("A", [out]), scheme("C", [into])))), first);
  });

  test("a merger without its other half is left out", () => {
    const counted = (counts: string) => `Can't match this merger with its other half: the folio has ${counts} on this day.`;
    for (const [schemes, counts] of [
      [[scheme("A", [out])], "1 merger sale and 0 merger purchases"],
      [[scheme("B", [into])], "0 merger sales and 1 merger purchase"],
      [[scheme("A", [out]), scheme("C", [out]), scheme("B", [into])], "2 merger sales and 1 merger purchase"],
      [[scheme("A", [out]), scheme("B", [into]), scheme("D", [into])], "1 merger sale and 2 merger purchases"],
    ] as const) {
      assert.deepEqual(summary(map(statement(...schemes))), {
        rows: [],
        warnings: schemes.map(() => counted(counts)),
      });
    }
  });

  test("when one half can't be imported, neither is", () => {
    for (const omitted of ["A", "B"]) {
      const mapping = map(statement(scheme("A", [out]), scheme("B", [into])), {
        target: (folio, s) => (s.scheme === omitted ? undefined : input().target(folio, s)!),
      });
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(
        mapping.warnings.map((w) => w.message),
        ["A", "B"].map((name) => name === omitted
          ? "No Wealthfolio account or fund is chosen for this scheme, so its transactions are left out."
          : "The other half of this merger can't be imported, so neither half is."),
      );
    }
  });

  test("a merger a conversion can't record is left out, both halves", () => {
    const stamped = map(statement(scheme("A", [out]), scheme("B", [into, charge("2024-08-01", "STAMP_DUTY_TAX", "0.05")])));
    const sameFund = map(statement(scheme("A", [out]), scheme("B", [into])), {
      target: (folio, s) => ({ ...input().target(folio, s)!, asset: { ...input().target(folio, s)!.asset, symbol: "inf-a" } }),
    });
    const twoAccounts = map(statement(scheme("A", [out]), scheme("B", [into])), {
      target: (folio, s) => ({ ...input().target(folio, s)!, accountId: `account-${s.scheme}` }),
    });
    const noUnits = map(statement(scheme("A", [out]), scheme("B", [{ ...into, units: "0" }])));
    for (const [mapping, message] of [
      [stamped, "This merger lists stamp duty, which a fund conversion in Wealthfolio can't carry, so neither half is imported."],
      [sameFund, "Both funds of this merger are confirmed as the same Wealthfolio asset, so neither half is imported. Choose Change beside each and confirm each scheme's own fund."],
      [twoAccounts, "This merger's funds go to different Wealthfolio accounts, and a fund conversion stays in one, so neither half is imported."],
      [noUnits, "This row has no units, or units with the wrong sign."],
    ] as const) {
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(
        mapping.warnings.map((w: MappingWarning) => [w.scheme, w.leftOut]),
        [["A", true], ["B", true]],
      );
      assert.ok(mapping.warnings.some((w: MappingWarning) => w.message === message), message);
    }
  });

  test("each half of a conversion has its own row's ID; the rows earlier versions imported have none", () => {
    const [{ activity, arriving, earlier }] = map(statement(scheme("A", [out]), scheme("B", [into]))).transactions;
    assert.match(activity.sourceRecordId!, /^[0-9a-f]{64}$/);
    assert.match(arriving!.activity.sourceRecordId!, /^[0-9a-f]{64}$/);
    assert.notEqual(activity.sourceRecordId, arriving!.activity.sourceRecordId);
    assert.deepEqual([activity, arriving!.activity].map((r) => r.metadata!.casparserType), ["SWITCH_OUT_MERGER", "SWITCH_IN_MERGER"]);
    assert.ok(earlier!.every((r) => r.sourceRecordId === undefined && r.metadata === undefined));
  });
});

describe("gifts", () => {
  // Descriptions as in casparser 1.4.1's tests; the folios are made up.
  const GIVER = "11111111 / 22";
  const RECEIVER = "33333333";
  const giftOut = (extra: Partial<CasTransaction> = {}) =>
    tx("2024-06-03", "GIFT_OUT", "-50000.00", "-1000.000", "50.0000", {
      description: "Gifting of units-TO Folio No: 33333333",
      gift_folio: "33333333",
      ...extra,
    });
  const giftIn = (extra: Partial<CasTransaction> = {}) =>
    tx("2024-06-03", "GIFT_IN", "50000.00", "1000.000", "50.0000", {
      description: "Gifting of units - From Folio No.11111111",
      gift_folio: "11111111",
      ...extra,
    });
  const folio = (number: string, ...schemes: CasScheme[]) => ({ folio: number, amc: "Made-up Mutual Fund", name: null, PAN: null, KYC: null, PANKYC: null, schemes });
  const twoFolios = (out: CasTransaction[], into: CasTransaction[], outExtra: Partial<CasScheme> = {}, inExtra: Partial<CasScheme> = {}) => ({
    ...statement(),
    folios: [folio(GIVER, scheme("A", out, outExtra)), folio(RECEIVER, scheme("A", into, inExtra))],
  });
  const purchase = tx("2024-01-10", "PURCHASE", "40000.00", "1000.000", "40.0000");
  const messages = (mapping: Mapping) => mapping.warnings.map((w: MappingWarning) => [w.folio, w.leftOut, w.message]);
  const RECEIVED =
    "Imported at NAV 50.0000, the units' value on the day of the gift: Wealthfolio counts their cost and holding period from that day. For tax, a gift keeps the giver's cost and purchase dates, which the statement doesn't show.";
  const LINKED =
    "A gift to folio 33333333: Wealthfolio links this transfer out with that folio's transfer in, so the units keep the costs and purchase dates Wealthfolio has for them here.";
  const OTHER_SIDE = "The other side of this gift can't be imported, so neither side is.";
  const RIVAL =
    "Wealthfolio's import could link this gift with another gift the other way on this day, with the same symbol and value, that may not be its other side, so it isn't imported. Check these gifts against the PDF, and enter by hand any that Wealthfolio doesn't have.";
  const RIVAL_PAIR =
    "Wealthfolio's import could link a side of this gift with another gift the other way on this day, with the same symbol and value, that isn't its other side, so neither side is imported. Check these gifts against the PDF, and enter by hand any that Wealthfolio doesn't have.";

  test("a gift received on its own is an external transfer in at the day's NAV, with no cash", () => {
    const mapping = map(statement(scheme("A", [giftIn()])));
    assert.deepEqual(
      mapping.transactions.map(({ activity: a }) => [a.activityType, a.accountId, a.date, a.symbol, a.quantity, a.unitPrice, a.isExternal]),
      [["TRANSFER_IN", "account-F1", "2024-06-03", "INF-A", "1000.000", "50.0000", true]],
    );
    assert.deepEqual(messages(mapping), [["F1", false, RECEIVED]]);
  });

  test("a gift given on its own is an external transfer out of positive units", () => {
    const mapping = map(statement(scheme("A", [purchase, giftOut()])));
    assert.deepEqual(
      mapping.transactions.map(({ activity: a }) => [a.activityType, a.quantity, a.unitPrice ?? "", a.isExternal ?? ""]),
      [["BUY", "1000.000", "40.0000", ""], ["TRANSFER_OUT", "1000.000", "50.0000", true]],
    );
    assert.deepEqual(mapping.warnings, []);
  });

  test("a printed amount further from units × NAV than the units' rounding is a caveat", () => {
    for (const [amount, shown] of [["50001", "₹50,001"], ["0", "₹0"]] as const) {
      const off = map(statement(scheme("A", [giftIn({ amount })])));
      assert.deepEqual(messages(off), [
        ["F1", false, `${RECEIVED} The statement's ${shown} differs from 1,000.000 units × NAV 50.0000 by more than the units' rounding. It's imported at NAV 50.0000.`],
      ]);
    }
    for (const amount of ["50000.03", null]) {
      assert.deepEqual(messages(map(statement(scheme("A", [giftIn({ amount })])))), [["F1", false, RECEIVED]], String(amount));
    }
  });

  test("a gift's caveat writes units as the Review screen does, and the units compared and imported keep every place", () => {
    for (const [units, amount, caveat] of [
      // Lakhs: 125000.000 × 50 = 6250000.
      ["125000.000", "6000000.00", "The statement's ₹60,00,000 differs from 1,25,000.000 units × NAV 50.0000"],
      // Padded to three decimals: 1000.5 × 50 = 50025. Half a tenth of a unit at ₹50 is ₹2.50, so ₹50,027.51 matches.
      ["1000.5", "50000.00", "The statement's ₹50,000 differs from 1,000.500 units × NAV 50.0000"],
      ["1000.5", "50027.51", undefined],
      // A fourth decimal kept: 1000.0005 × 50 = 50000.025. Half of 0.0001 units at ₹50 plus a paisa is ₹0.0125.
      ["1000.0005", "50001.00", "The statement's ₹50,001 differs from 1,000.0005 units × NAV 50.0000"],
      ["1000.0005", "50000.03", undefined],
    ] as const) {
      const mapping = map(statement(scheme("A", [giftIn({ units, amount })])));
      assert.deepEqual(
        mapping.transactions.map(({ activity: a }) => [a.activityType, a.quantity, a.unitPrice, a.isExternal]),
        [["TRANSFER_IN", units, "50.0000", true]],
        amount,
      );
      const note = caveat && ` ${caveat} by more than the units' rounding. It's imported at NAV 50.0000.`;
      assert.deepEqual(messages(mapping), [["F1", false, `${RECEIVED}${note ?? ""}`]], amount);
    }
  });

  test("gifts require signed nonzero units and a positive NAV", () => {
    for (const make of [giftIn, giftOut]) {
      for (const change of [
        ...[null, "0", make === giftIn ? "-1000" : "1000"].map((units) => ({ units })),
        ...[null, "0", "-50"].map((nav) => ({ nav })),
      ]) {
        const mapping = map(statement(scheme("A", [make(change)])));
        assert.deepEqual(mapping.transactions, [], JSON.stringify(change));
        assert.equal(mapping.warnings.length, 1);
        assert.equal(mapping.warnings[0].leftOut, true);
        assert.match(mapping.warnings[0].message, (change as Partial<CasTransaction>).units !== undefined ? /no units|wrong sign/ : /no NAV/);
      }
    }
  });

  test("a gift without a NAV or with a charge on its day is left out", () => {
    const noNav = map(statement(scheme("A", [giftIn({ nav: null })])));
    assert.deepEqual(noNav.transactions, []);
    assert.deepEqual(messages(noNav), [["F1", true, "This gift has no NAV, so its value on the day isn't known and it isn't imported."]]);
    const stamped = map(statement(scheme("A", [giftIn(), charge("2024-06-03", "STAMP_DUTY_TAX", "0.15")])));
    assert.deepEqual(stamped.transactions, []);
    assert.deepEqual(stamped.warnings.map((w) => w.rows.map((row) => row.type)), [["GIFT_IN", "STAMP_DUTY_TAX"]]);
    // A charge that could be the gift's or a purchase's keeps both out, as for two purchases.
    const sameDay = map(statement(scheme("A", [{ ...purchase, date: "2024-06-03" }, giftIn(), charge("2024-06-03", "STAMP_DUTY_TAX", "2.00")])));
    assert.deepEqual(sameDay.transactions, []);
    assert.deepEqual(
      sameDay.warnings.map((w) => w.message),
      Array(2).fill("Can't tell which of the 2 transactions on this day the ₹2 stamp duty belongs to."),
    );
  });

  test("both sides in different accounts are one transfer, which Wealthfolio links", () => {
    for (const [out, into] of [[giftOut(), giftIn()], [giftOut(), giftIn({ gift_folio: null })], [giftOut({ gift_folio: null }), giftIn()]] as const) {
      const mapping = map(twoFolios([purchase, out], [into]));
      const gift = mapping.transactions.find((t) => t.receiving);
      assert.ok(gift);
      assert.equal(mapping.transactions.length, 2);
      assert.deepEqual([gift.folio, gift.rows, gift.receiving!.folio, gift.receiving!.scheme, gift.receiving!.rows], [GIVER, [out], RECEIVER, "A", [into]]);
      assert.deepEqual(
        [gift.activity, gift.receiving!.activity].map((a) => [a.activityType, a.accountId, a.quantity, a.unitPrice]),
        [
          ["TRANSFER_OUT", `account-${GIVER}`, "1000.000", "50.0000"],
          ["TRANSFER_IN", `account-${RECEIVER}`, "1000.000", "50.0000"],
        ],
      );
      assert.deepEqual(messages(mapping), [[GIVER, false, LINKED]]);
    }
  });

  test("gifts that only look alike aren't paired, and stay out when Wealthfolio could link them", () => {
    // Neither names the other's folio, or one names a third folio.
    // #435: `planImport` leaves them out because the import could send both.
    for (const [out, into] of [[giftOut({ gift_folio: null }), giftIn({ gift_folio: null })], [giftOut({ gift_folio: "99999999" }), giftIn()]] as const) {
      const mapping = map(twoFolios([purchase, out], [into]));
      assert.deepEqual(mapping.transactions.map((t) => [t.activity.activityType, !!t.receiving]), [["BUY", false], ["TRANSFER_OUT", false], ["TRANSFER_IN", false]]);
      assert.deepEqual(mapping.warnings.filter((w) => w.leftOut), []);
      assert.deepEqual(leftOutByPlan(mapping), [[GIVER, RIVAL], [RECEIVER, RIVAL]]);
    }
    // In one account the import links nothing, so each is a gift on its own.
    const oneAccount = map(twoFolios([purchase, giftOut({ gift_folio: null })], [giftIn({ gift_folio: null })]), {
      target: (f, s) => ({ ...input().target(f, s)!, accountId: "account-1" }),
    });
    assert.deepEqual(oneAccount.transactions.map((t) => [t.activity.activityType, t.activity.isExternal ?? ""]), [
      ["BUY", ""],
      ["TRANSFER_OUT", true],
      ["TRANSFER_IN", true],
    ]);
    // Another day or fund isn't the other side, and couldn't be linked with it.
    for (const [out, into] of [[giftOut(), giftIn({ date: "2024-06-04" })], [giftOut(), giftIn({ units: "999.000" })]] as const) {
      const data = twoFolios([purchase, out], [into]);
      if (into.units === "999.000") data.folios[1].schemes[0] = scheme("B", [into]);
      const mapping = map(data);
      assert.deepEqual(mapping.transactions.map((t) => [t.activity.activityType, t.activity.isExternal ?? ""]), [
        ["BUY", ""],
        ["TRANSFER_OUT", true],
        ["TRANSFER_IN", true],
      ]);
    }
  });

  test("two gifts of different sizes between the same folios on one day pair by their units", () => {
    const small = (gift: typeof giftOut) => gift({ amount: gift === giftOut ? "-10000.00" : "10000.00", units: gift === giftOut ? "-200.000" : "200.000" });
    for (const into of [[giftIn(), small(giftIn)], [small(giftIn), giftIn()]]) {
      const mapping = map(twoFolios([purchase, giftOut(), small(giftOut)], into));
      assert.deepEqual(mapping.warnings.filter((w) => w.leftOut), []);
      assert.deepEqual(
        mapping.transactions.filter((t) => t.receiving).map((t) => [t.activity.quantity, t.receiving!.activity.quantity, t.receiving!.rows[0].units]),
        [["1000.000", "1000.000", "1000.000"], ["200.000", "200.000", "200.000"]],
      );
    }
  });

  test("an excluded exact counterpart neither hides a selected disagreement nor makes a pair ambiguous", () => {
    for (const units of ["200.000", "1000.000"]) {
      const data = twoFolios([purchase, giftOut({ gift_folio: null })], [giftIn()]);
      data.folios.push(folio("55555555", scheme("A", [giftIn({ units, amount: null })])));
      for (const folios of [data.folios, [...data.folios].reverse()]) {
        const mapping = map({ ...data, folios }, {
          target: (f, s) => f.folio === RECEIVER ? undefined : input().target(f, s)!,
        });
        const gifts = mapping.transactions.filter((t) => t.activity.activityType.startsWith("TRANSFER_"));
        assert.equal(gifts.length, units === "1000.000" ? 1 : 0);
        if (gifts.length) assert.equal(gifts[0].receiving!.folio, "55555555");
        else assert.equal(mapping.warnings.filter((w) => /don't have opposite units/.test(w.message)).length, 2);
      }
    }
  });

  test("a named other side with other units or NAV, or none, keeps both out", () => {
    for (const into of [
      ...["999.000", null, "0", "-1000.000"].map((units) => giftIn({ units })),
      ...["50.0100", null, "0", "-50"].map((nav) => giftIn({ nav })),
    ]) {
      const mapping = map(twoFolios([purchase, giftOut()], [into]));
      assert.deepEqual(mapping.transactions.map((t) => t.activity.activityType), ["BUY"]);
      const misread = (other: string) => `This gift and its other side, in folio ${other}, don't have opposite units and the same NAV, so neither side is imported. Check both rows against the PDF.`;
      assert.deepEqual(messages(mapping), [[GIVER, true, misread(RECEIVER)], [RECEIVER, true, misread(GIVER)]]);
    }
    // With the other side's folio or fund left out, the one chosen is a gift on its own.
    const alone = map(twoFolios([purchase, giftOut()], [giftIn({ units: "999.000" })]), {
      target: (f, s) => (f.folio === RECEIVER ? undefined : input().target(f, s)!),
    });
    assert.deepEqual(alone.transactions.map((t) => [t.activity.activityType, t.activity.isExternal ?? ""]), [["BUY", ""], ["TRANSFER_OUT", true]]);
  });

  test("two pairs with the same values are left out, as the import could link them crosswise", () => {
    const data = {
      ...statement(),
      folios: [
        folio(GIVER, scheme("A", [purchase, giftOut()])),
        folio(RECEIVER, scheme("A", [giftIn()])),
        folio("55555555", scheme("A", [purchase, giftOut({ gift_folio: "77777777" })])),
        folio("77777777", scheme("A", [giftIn({ gift_folio: "55555555" })])),
      ],
    };
    const mapping = map(data);
    assert.deepEqual(mapping.transactions.map((t) => [t.folio, t.activity.activityType, t.receiving?.folio ?? ""]), [
      [GIVER, "BUY", ""], [GIVER, "TRANSFER_OUT", RECEIVER], ["55555555", "BUY", ""], ["55555555", "TRANSFER_OUT", "77777777"],
    ]);
    assert.deepEqual(leftOutByPlan(mapping), [[GIVER, RIVAL_PAIR], ["55555555", RIVAL_PAIR]]);
  });

  test("the import's symbol-only key can link unrelated gifts on different exchanges", () => {
    const data = twoFolios([purchase, giftOut({ gift_folio: null })], [giftIn({ gift_folio: null })]);
    data.folios[1].schemes[0] = scheme("B", [giftIn({ gift_folio: null })]);
    const mapping = map(data, {
      target: (f, s) => ({
        ...input().target(f, s)!,
        asset: { ...input().target(f, s)!.asset, symbol: "SHARED", exchangeMic: f.folio === GIVER ? "XBOM" : "XNSE" },
      }),
    });
    assert.deepEqual(mapping.transactions.map((t) => t.activity.activityType), ["BUY", "TRANSFER_OUT", "TRANSFER_IN"]);
    assert.deepEqual(leftOutByPlan(mapping), [[GIVER, RIVAL], [RECEIVER, RIVAL]]);
  });

  test("ambiguous candidates remain standalone when excluded, and are left out when both folios are chosen", () => {
    const data = twoFolios([purchase, giftOut(), giftOut()], [giftIn(), giftIn()]);
    const excluded = map(data, { target: (f, s) => (f.folio === RECEIVER ? undefined : input().target(f, s)!) });
    const gifts = excluded.transactions.filter((t) => t.activity.activityType.startsWith("TRANSFER_"));
    assert.equal(gifts.length, 2);
    assert.ok(gifts.every((t) => t.activity.isExternal && !t.receiving));
    assert.ok(!excluded.warnings.some((w) => w.message === RIVAL));
    // #426: in one account, or two, the add-on can't tell which sides pair up. External transfers in one
    // account would replace the units' costs and dates, so none goes in.
    const AMBIGUOUS = "The add-on can't tell which of the gifts between these folios on this day with these units and NAV are each other's sides, so this gift isn't imported. Enter these gifts in Wealthfolio by hand.";
    for (const target of [undefined, (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, accountId: "account-1" })]) {
      const mapping = map(data, target && { target });
      assert.deepEqual(mapping.transactions.map((t) => t.activity.activityType), ["BUY"]);
      assert.deepEqual(messages(mapping).map(([, out, message]) => [out, message]), Array(4).fill([true, AMBIGUOUS]));
    }
  });

  test("a folio cannot be its own gift counterpart", () => {
    const data = { ...statement(), folios: [folio(GIVER, scheme("A", [purchase, giftOut({ gift_folio: "11111111" }), giftIn()]))] };
    const mapping = map(data);
    assert.deepEqual(mapping.transactions.map((t) => [t.activity.activityType, t.activity.isExternal ?? ""]), [
      ["BUY", ""], ["TRANSFER_OUT", true], ["TRANSFER_IN", true],
    ]);
    assert.ok(mapping.transactions.every((t) => !t.receiving));
  });

  test("both sides in one account are left out: the units stay there", () => {
    const oneAccount = { target: (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, accountId: "account-1" }) };
    const mapping = map(twoFolios([purchase, giftOut()], [giftIn()]), oneAccount);
    assert.deepEqual(mapping.transactions.map((t) => t.activity.activityType), ["BUY"]);
    const message = "Both sides of this gift go to the same Wealthfolio account, so its units stay there and neither side is imported.";
    assert.deepEqual(messages(mapping), [[GIVER, true, message], [RECEIVER, true, message]]);
    // A side Wealthfolio has, imported before or entered by hand, changed the units' cost and dates.
    for (const type of ["TRANSFER_IN", "TRANSFER_OUT"]) {
      const entered = map(twoFolios([purchase, giftOut()], [giftIn()]), { ...oneAccount, entered: (activity) => activity.activityType === type });
      assert.deepEqual(messages(entered).map(([, , m]) => m), Array(2).fill(
        `${message} Wealthfolio has a transfer or trade of these units on this day, which may be one of these rows entered another way, and which changes their cost and purchase dates. Check it against the PDF, and delete it, with its other side or cash, only after confirming its fund, folio and figures.`,
      ));
    }
  });

  test("when the user leaves one side out, the other is a gift on its own", () => {
    const withoutReceiver = map(twoFolios([purchase, giftOut()], [giftIn()]), {
      target: (f, s) => (f.folio === RECEIVER ? undefined : input().target(f, s)!),
    });
    assert.deepEqual(withoutReceiver.transactions.map((t) => [t.activity.activityType, t.activity.isExternal ?? ""]), [["BUY", ""], ["TRANSFER_OUT", true]]);
    const withoutGiver = map(twoFolios([purchase, giftOut()], [giftIn()]), {
      target: (f, s) => (f.folio === GIVER ? undefined : input().target(f, s)!),
    });
    assert.deepEqual(withoutGiver.transactions.map((t) => [t.activity.activityType, t.activity.isExternal]), [["TRANSFER_IN", true]]);
    assert.deepEqual(messages(withoutGiver).slice(1), [[RECEIVER, false, RECEIVED]]);
  });

  test("when one side can't be imported, neither is", () => {
    const stamped = map(twoFolios([purchase, giftOut()], [giftIn(), charge("2024-06-03", "STAMP_DUTY_TAX", "0.15")]));
    const noHistory = map(twoFolios([giftOut()], [giftIn()], { open: "1000" }), {
      target: (f, s) => ({ ...input().target(f, s)!, openingCovered: f.folio !== GIVER }),
    });
    for (const mapping of [stamped, noHistory]) {
      assert.ok(!mapping.transactions.some((t) => t.activity.activityType.startsWith("TRANSFER_")));
      assert.equal(mapping.warnings.filter((w) => w.message === OTHER_SIDE).length, 1);
    }
  });

  test("a gift with a side whose rows don't add up is held back whole, for each such side's answer", () => {
    const gift = (mapping: Mapping) => mapping.transactions.find((t: MappedTransaction) => t.activity.activityType === "TRANSFER_OUT");
    const heldBy = (mapping: Mapping) => gift(mapping)!.held?.map(({ folio, scheme }) => [folio.folio, scheme.scheme]);
    const both = twoFolios([purchase, giftOut()], [giftIn()], { close: "1" }, { close: "1" });
    const one = twoFolios([purchase, giftOut()], [giftIn()], {}, { close: "1" });
    assert.deepEqual(heldBy(map(one)), [[RECEIVER, "A"]]);
    assert.ok(gift(map(one))!.receiving);
    assert.equal(map(one).warnings.filter((w) => w.message === OTHER_SIDE).length, 0);
    assert.deepEqual(heldBy(map(both)), [[GIVER, "A"], [RECEIVER, "A"]]);
    // Imported with the difference on one side, it waits for the other's answer.
    const answered = (folio: string) => ({ target: (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, importUnbalanced: f.folio === folio }) });
    assert.deepEqual(heldBy(map(both, answered(GIVER))), [[RECEIVER, "A"]]);
    assert.equal(heldBy(map(one, answered(RECEIVER))), undefined);
  });

  test("both sides confirmed as different Wealthfolio funds are left out", () => {
    const message = "The two sides of this gift are confirmed as different Wealthfolio assets, so neither side is imported. Choose Change beside each and confirm the same fund for both.";
    for (const oneAccount of [false, true]) {
      const mapping = map(twoFolios([purchase, giftOut()], [giftIn()]), {
        target: (f, s) => {
          const t = input().target(f, s)!;
          return {
            ...t,
            accountId: oneAccount ? "account-1" : t.accountId,
            asset: f.folio === RECEIVER ? { ...t.asset, symbol: "OTHER" } : t.asset,
          };
        },
      });
      assert.deepEqual(mapping.transactions.map((t) => t.activity.activityType), ["BUY"]);
      assert.deepEqual(messages(mapping), [[GIVER, true, message], [RECEIVER, true, message]]);
    }
  });

  test("each side of a gift has its own row's ID and folio", () => {
    const [{ activity, receiving }] = map(twoFolios([giftOut()], [giftIn()])).transactions;
    assert.notEqual(activity.sourceRecordId, receiving!.activity.sourceRecordId);
    assert.deepEqual(
      [activity, receiving!.activity].map((r) => [r.metadata!.folio, r.metadata!.casparserType, r.metadata!.description]),
      [[GIVER, "GIFT_OUT", "Gifting of units-TO Folio No: 33333333"], [RECEIVER, "GIFT_IN", "Gifting of units - From Folio No.11111111"]],
    );
  });
});

describe("segregated portfolios", () => {
  // As casparser 1.4.1 reads a CAMS statement's segregated portfolio (codereverser/casparser#46).
  const credit = (units: string | null = "100.000", extra: Partial<CasTransaction> = {}) =>
    tx("2024-02-16", "SEGREGATION", null, units, null, { description: "Creation of units - Segregated Portfolio", ...extra });
  const MAIN = "Made-up Credit Risk Fund - Direct Plan - Growth";
  const SEGREGATED = "Made-up Credit Risk Fund - Segregated Portfolio 1 - Direct Plan - Growth";
  const pair = (main: CasTransaction[], segregated: CasTransaction[]) =>
    statement(scheme("M", main, { scheme: MAIN }), scheme("S", segregated, { scheme: SEGREGATED }));
  const bought = tx("2023-05-08", "PURCHASE", "1000.00", "100.000", "10.0000");
  const NOTE =
    "Units credited in a segregated portfolio, imported at a stand-in cost of ₹0 with no cash. For tax, they cost the main portfolio units' cost × the segregated assets' NAV ÷ the whole portfolio's NAV just before segregation, and the main portfolio units' cost goes down by as much, but the statement doesn't give these NAVs. Wealthfolio can't move part of a holding's cost to another fund, so the main fund keeps its whole cost there: unless that share is zero, each fund's cost and later gains in Wealthfolio differ from those for tax. Wealthfolio also counts these units' holding period from this day; for tax, they're held from when the main portfolio's units were bought.";
  const PAYOUT =
    "A payout from a segregated portfolio: Wealthfolio counts its gain against the cost it has for these units, a stand-in ₹0 if the add-on imported them. For tax, they cost a share of the main portfolio units' cost and are held from when those were bought.";
  const payout = tx("2024-09-20", "REDEMPTION", "-30.00", "-50.000", "0.6000", { description: "Payment - Units Extinguished" });
  const messages = (mapping: Mapping) => mapping.warnings.map((w: MappingWarning) => [w.scheme, w.rows.map((row) => row.type), w.leftOut, w.message] as const);
  // Every scheme confirmed as the main fund's asset.
  const sameAsset = (data: CasData) => map(data, {
    target: (folio, s) => ({ ...input().target(folio, s)!, asset: { ...input().target(folio, s)!.asset, symbol: "INF-M" } }),
  });
  const confirmedAs = (main: string) =>
    `This segregated portfolio is confirmed as the same Wealthfolio asset as ${main}, so its transactions are left out. Choose Change on its fund and confirm the segregated portfolio's own fund: search its ISIN or AMFI scheme code.`;
  /** A made-up name as printed, in upper case and in lower case. */
  const cases = (name: string) => [name, name.toUpperCase(), name.toLowerCase()];

  test("a reversal in a segregated portfolio left out as its main fund's asset isn't compared with that fund's activities", () => {
    const undone = tx("2024-09-25", "REVERSAL", "30.00", "50.000", "0.6000", { description: "Payment - Units Extinguished-Reversed" });
    for (const open of ["0", "100.000"]) {
      const data = statement(scheme("M", [bought], { scheme: MAIN }), scheme("S", [payout, undone], { scheme: SEGREGATED, open }));
      const asked: ActivityImport[] = [];
      const mapping = map(data, {
        target: (folio, s) => {
          const target = input().target(folio, s)!;
          return { ...target, openingCovered: s.scheme === MAIN || open === "0", asset: { ...target.asset, symbol: "INF-M" } };
        },
        alreadyImported: (activity) => (asked.push(activity), true),
      });
      assert.equal(mapping.warnings.length, 1);
      if (open === "0") assert.equal(mapping.warnings[0].message, confirmedAs(MAIN));
      else assert.match(mapping.warnings[0].message, /^The statement starts with 100\.000 units/);
      assert.deepEqual(asked, []);
    }
  });

  test("a retyped credit still identifies a segregated portfolio without a name marker", () => {
    const reversal = { ...credit(), type: "REVERSAL" as const satisfies TransactionType, description: "Creation of units - Segregated Portfolio-Reversed" };
    const data = statement(scheme("M", [bought], { scheme: MAIN }), scheme("S", [reversal, payout]));
    const mapping = sameAsset(data);
    assert.deepEqual(mapping.transactions.map((t) => t.rows), [[bought]]);
    assert.deepEqual(messages(mapping), [["S", [], true, confirmedAs(MAIN)]]);
  });

  test("units credited are a purchase of the segregated portfolio's own fund with a zero total and no cash", () => {
    const mapping = map(pair([bought], [credit()]));
    assert.deepEqual(
      mapping.transactions.map(({ scheme: name, activity: a, standIns }) => [name, a.activityType, a.date, a.symbol, a.quantity, a.amount, standIns ?? null]),
      [
        [MAIN, "BUY", "2023-05-08", "INF-M", "100.000", "1000", null],
        [SEGREGATED, "BUY", "2024-02-16", "INF-S", "100.000", "0", ["amount"]],
      ],
    );
    assert.deepEqual(messages(mapping), [[SEGREGATED, ["SEGREGATION"], false, NOTE]]);
  });

  test("each row of a day is its own purchase, equal ones too, and a printed NAV changes nothing", () => {
    const mapping = map(pair([bought], [credit("99.987"), credit("0.013", { nav: "0.5000" })]));
    assert.deepEqual(mapping.transactions.slice(1).map(({ activity: a }) => [a.quantity, a.unitPrice, a.amount]), [
      ["99.987", undefined, "0"],
      ["0.013", undefined, "0"],
    ]);
    assert.equal(mapping.warnings.length, 2);
    // The import's duplicate check, not the mapping, decides about equal rows (#11).
    const equal = map(pair([bought], [credit("50.000"), credit("50.000")]));
    assert.deepEqual(equal.transactions.slice(1).map(({ activity: a }) => [a.quantity, a.lineNumber]), [["50.000", 3], ["50.000", 4]]);
  });

  test("a row with an amount, or without positive units, is left out", () => {
    for (const [row, message] of [
      [credit("100.000", { amount: "50.00" }), "This segregated portfolio row lists ₹50, which units credited without a payment don't have, so it isn't imported. Check it against the PDF."],
      [credit(null), "This row has no units, or units with the wrong sign."],
      [credit("0.000"), "This row has no units, or units with the wrong sign."],
      [credit("-100.000"), "This row has no units, or units with the wrong sign."],
    ] as const) {
      const mapping = map(pair([bought], [row]));
      assert.deepEqual(messages(mapping), [[SEGREGATED, ["SEGREGATION"], true, message]], message);
      assert.equal(mapping.transactions.length, 1);
    }
    // A zero amount is no amount.
    assert.equal(map(pair([bought], [credit("100.000", { amount: "0.00" })])).transactions.length, 2);
  });

  test("a charge that is or may be the credit's keeps it out, and other funds' charges stay theirs", () => {
    for (const type of ["STAMP_DUTY_TAX", "STT_TAX", "TDS_TAX"] as const) {
      const mapping = map(pair([bought], [credit(), charge("2024-02-16", type, "0.05")]));
      assert.equal(mapping.transactions.length, 1, type);
      const name = { STAMP_DUTY_TAX: "stamp duty", STT_TAX: "STT", TDS_TAX: "TDS" }[type];
      assert.deepEqual(messages(mapping), [
        [SEGREGATED, ["SEGREGATION", type], true, `This segregated portfolio credit has ${name} on its day, which a purchase at ₹0 can't carry without a cash movement the statement doesn't show, so it isn't imported.`],
      ]);
    }
    // STT on a day with a credit and a payout could be either's.
    const both = map(pair([bought], [credit(), { ...payout, date: "2024-02-16" }, charge("2024-02-16", "STT_TAX", "0.01")]));
    assert.equal(both.transactions.length, 1);
    assert.deepEqual(messages(both).map(([, rows, leftOut, message]) => [rows, leftOut, message]), [
      [["SEGREGATION", "STT_TAX"], true, "Can't tell which of the 2 transactions on this day the ₹0.01 STT belongs to."],
      [["REDEMPTION", "STT_TAX"], true, "Can't tell which of the 2 transactions on this day the ₹0.01 STT belongs to."],
    ]);
    // The main fund's purchase that day keeps its stamp duty, and the credit goes in.
    const main = map(pair([{ ...bought, date: "2024-02-16" }, charge("2024-02-16", "STAMP_DUTY_TAX", "0.05")], [credit()]));
    assert.deepEqual(summary(main).rows.map((row) => row.slice(0, 5)), [["BUY", "", "100.000", "1000.05", "0.05"], ["BUY", "", "100.000", "0", ""]]);
  });

  test("its payouts are sales at its NAV, with a caveat on their gain, on a later statement too", () => {
    const sameStatement = map(pair([bought], [credit(), payout]));
    assert.deepEqual(messages(sameStatement), [[SEGREGATED, ["SEGREGATION"], false, NOTE], [SEGREGATED, ["REDEMPTION"], false, PAYOUT]]);
    // A statement that starts after the credit, by the scheme's name.
    const covered = map(statement(scheme("M", [bought], { scheme: MAIN }), scheme("S", [payout], { scheme: SEGREGATED, open: "100.000" })));
    assert.deepEqual(summary(covered).rows.at(-1), ["SELL", "", "50.000", "30", "", "WITHDRAWAL"]);
    assert.deepEqual(messages(covered), [[SEGREGATED, ["REDEMPTION"], false, PAYOUT]]);
    const uncovered = map(statement(scheme("M", [bought], { scheme: MAIN }), scheme("S", [payout], { scheme: SEGREGATED, open: "100.000" })), {
      target: (folio, s) => ({ ...input().target(folio, s)!, openingCovered: s.scheme !== SEGREGATED }),
    });
    assert.deepEqual(messages(uncovered), [[SEGREGATED, [], true, "The statement starts with 100.000 units bought before 01-Apr-2023. Import that earlier history, or add the units with their original costs and dates, before this scheme's transactions."]]);
  });

  test("a KFintech payout put back is left out with its reversal, as for any redemption", () => {
    const putBack = tx("2024-09-25", "PURCHASE", "30.00", "50.000", "0.6000", { description: "Payment - Units Extinguished-Reversed" });
    const mapping = map(pair([bought], [credit(), payout, putBack]));
    assert.deepEqual(summary(mapping).rows.map((row) => row.slice(0, 4)), [["BUY", "", "100.000", "1000"], ["BUY", "", "100.000", "0"]]);
    assert.deepEqual(messages(mapping).map(([, rows, leftOut]) => [rows, leftOut]), [[["SEGREGATION"], false], [["REDEMPTION", "PURCHASE"], true]]);
    assert.match(messages(mapping)[1][3], /^A later row has the opposite units and amount to this redemption/);
  });

  test("a segregated portfolio confirmed as its main fund is left out, with the payouts it would sell", () => {
    const left = confirmedAs(MAIN);
    const mapping = sameAsset(pair([bought], [credit(), payout]));
    assert.deepEqual(mapping.transactions.map((t) => t.scheme), [MAIN]);
    assert.deepEqual(messages(mapping), [[SEGREGATED, [], true, left]]);
    // A credit identifies the scheme even when its name doesn't say segregated portfolio.
    const rowOnly = pair([bought], [credit(), payout]);
    rowOnly.folios[0].schemes[1].scheme = "Made-up Credit Risk Fund - Series 2";
    const guarded = sameAsset(rowOnly);
    assert.deepEqual(guarded.transactions.map((t) => t.scheme), [MAIN]);
    assert.deepEqual(messages(guarded), [["Made-up Credit Risk Fund - Series 2", [], true, left]]);
    assert.deepEqual(messages(map(rowOnly)).map(([, rows, leftOut, message]) => [rows, leftOut, message]), [
      [["SEGREGATION"], false, NOTE], [["REDEMPTION"], false, PAYOUT],
    ]);
    // A scheme named as a segregated portfolio counts too, even if the statement starts after the credit.
    const later = sameAsset(pair([bought], [payout]));
    assert.deepEqual(messages(later), [[SEGREGATED, [], true, left]]);
    // The same segregated portfolio in two folios is one asset.
    const twice = map({ ...pair([bought], [credit()]), folios: [
      ...pair([bought], [credit()]).folios,
      { ...statement().folios[0], folio: "F2", schemes: [scheme("S", [credit()], { scheme: SEGREGATED })] },
    ] });
    assert.deepEqual(twice.transactions.map((t) => t.activity.quantity), ["100.000", "100.000", "100.000"]);
  });

  test("a main fund whose name counts its segregated portfolios is a main fund", () => {
    const sold = tx("2024-09-20", "REDEMPTION", "-550.00", "-50.000", "11.0000");
    // AMFI's count notes, and singular counts with other spacing or wording.
    const counted = [
      "Fictiva Ultra Short Bond Fund (no. of segregated portfolio-1) - Direct Plan - Growth",
      "Fictiva Ultra Short Bond Fund (No.of Segregated Portfolio-1) - Direct Plan - Growth",
      "Fictiva Credit Risk Fund (Existing Number of Segregated Portfolio - 1) - Regular Plan - Growth",
      "Fictiva Credit Risk Fund (No. of segregated portfolios-3) - Direct Plan - Growth",
      "Fictiva Credit Risk Fund (Existing Number of Segregated Portfolios - 2) - Regular Plan - Growth",
      "Fictiva Short Term Fund (the scheme has 2 segregated portfolios) - Regular Plan - Growth",
    ];
    for (const name of counted.flatMap(cases)) {
      // Its redemption is a plain sale, with no segregated portfolio's payout note.
      const alone = map(statement(scheme("M", [bought, sold], { scheme: name })));
      assert.deepEqual(summary(alone), { rows: [["BUY", "", "100.000", "1000", "", "DEPOSIT"], ["SELL", "", "50.000", "550", "", "WITHDRAWAL"]], warnings: [] }, name);
      // Beside the same fund printed without the note, both confirmed as the same asset, both folios import.
      const plain = name.replace(/ \([^()]*\)/, "");
      const twoFolios = map({ ...statement(), folios: [
        { ...statement().folios[0], schemes: [scheme("M", [bought, sold], { scheme: name })] },
        { ...statement().folios[0], folio: "F2", schemes: [scheme("M", [bought, sold], { scheme: plain })] },
      ] });
      assert.deepEqual(twoFolios.transactions.map((t) => [t.scheme, t.activity.symbol, t.activity.activityType]), [
        [name, "INF-M", "BUY"], [name, "INF-M", "SELL"], [plain, "INF-M", "BUY"], [plain, "INF-M", "SELL"],
      ], name);
      assert.deepEqual(twoFolios.warnings, [], name);
    }
  });

  test("a scheme named with a dated segregated note, as AMFI names UTI's, is a segregated portfolio", () => {
    const main = "Fictiva Credit Risk Fund - Direct Plan - Growth";
    // AMFI's form and its spacing variants, after a plan and option too, and a date with separators.
    const portfolios = [
      "Fictiva Credit Risk Fund (Segregated - 15032020)",
      "Fictiva Credit Risk Fund ( Segregated - 15032020)",
      "Fictiva Credit Risk Fund ( Segregated - 15032020 )",
      "Fictiva Credit Risk Fund (Segregated - 15032020) - Direct Plan - Growth",
      "Fictiva Credit Risk Fund (Segregated - 15-03-2020)",
    ];
    for (const [mainName, portfolio] of portfolios.flatMap((name) => cases(main).map((m, i) => [m, cases(name)[i]]))) {
      // A statement that starts after the credit, so no SEGREGATION row: its payout gets the note.
      const data = statement(scheme("M", [bought], { scheme: mainName }), scheme("S", [payout], { scheme: portfolio, open: "100.000" }));
      assert.deepEqual(messages(map(data)), [[portfolio, ["REDEMPTION"], false, PAYOUT]], portfolio);
      // Confirmed as the same Wealthfolio asset as its main fund, it's left out.
      const left = sameAsset(data);
      assert.deepEqual(left.transactions.map((t) => t.scheme), [mainName], portfolio);
      assert.deepEqual(messages(left), [[portfolio, [], true, confirmedAs(mainName)]], portfolio);
    }
  });

  test("a segregated portfolio's own marker after a note counting its main fund's still makes it one", () => {
    for (const note of ["(no. of segregated portfolio-1)", "(No. of segregated portfolios-3)"]) {
      const mains = cases(`Fictiva Credit Risk Fund ${note} - Direct Plan - Growth`);
      const portfolios = cases(`Fictiva Credit Risk Fund ${note} - Segregated Portfolio 2 - Direct Plan - Growth`);
      for (const [main, portfolio] of mains.map((main, i) => [main, portfolios[i]])) {
        // A statement that starts after the credit, so no SEGREGATION row: its payout gets the note.
        const data = statement(scheme("M", [bought], { scheme: main }), scheme("S", [payout], { scheme: portfolio, open: "100.000" }));
        assert.deepEqual(messages(map(data)), [[portfolio, ["REDEMPTION"], false, PAYOUT]], portfolio);
        // Confirmed as the same Wealthfolio asset as its main fund, it's left out.
        const left = sameAsset(data);
        assert.deepEqual(left.transactions.map((t) => t.scheme), [main], portfolio);
        assert.deepEqual(messages(left), [[portfolio, [], true, confirmedAs(main)]], portfolio);
      }
    }
  });

  test("the made-up statement's segregated portfolio ends at its closing balance, with its payout sold at its NAV", async () => {
    const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas-segregated.json", "utf8"));
    const mapping = map(data);
    assert.deepEqual(summary(mapping).rows, [
      ["BUY", "", "2069.176", "49999.999688", "2.5", "DEPOSIT"],
      ["BUY", "", "998.305", "25000.005166", "1.25", "DEPOSIT"],
      ["SELL", "", "500.000", "13466.35", "", "WITHDRAWAL"],
      ["BUY", "", "3067.468", "0", "", ""],
      ["BUY", "", "0.013", "0", "", ""],
      ["SELL", "", "1533.741", "920.2446", "", "WITHDRAWAL"],
    ]);
    assert.deepEqual(summary(mapping).warnings, [NOTE, NOTE, PAYOUT]);
    for (const s of data.folios[0].schemes) {
      const held = mapping.transactions.filter((t) => t.scheme === s.scheme).reduce((sum, t) => add(sum, units(t.activity)), dec(s.open));
      assert.equal(cmp(held, dec(s.close)), 0, s.scheme);
    }
  });

  test("a reversal of a credit is matched with the one earlier credit of its opposite units, both without a payment", () => {
    // #426: casparser 1.5.0 types the reversal of a credit as a reversal.
    const undo = (units = "-100.000", extra: Partial<CasTransaction> = {}) =>
      tx("2024-03-01", "REVERSAL", null, units, null, { description: "Creation of units - Segregated Portfolio-Reversed", ...extra });
    const PAIR = "This credit of segregated units has the opposite units to the reversal, and neither has a payment, so neither row is imported. Check in the PDF that the reversal undoes this credit. It may undo a credit on an earlier statement.";
    const CLEANUP = "Check the PDF for a partial or combined reversal or a credit on an earlier statement. When you have the affected units in Wealthfolio, lower them in the Activities grid, keeping their dates and ₹0 amounts, or delete a credit the reversal undoes in full. The Buy form needs a positive price. A deleted credit can be offered again when you import another statement that lists it.";
    for (const [given, undone] of [[null, null], ["0.00", null], [null, "-0.00"]] as const) {
      const mapping = map(pair([bought], [credit("100.000", { amount: given }), undo("-100.000", { amount: undone })]));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[bought]]);
      assert.deepEqual(messages(mapping), [[SEGREGATED, ["SEGREGATION", "REVERSAL"], true, PAIR]]);
      assert.deepEqual(mapping.outcomes.map((o) => o.leftOut?.kind), [undefined, "reversal", "reversal"]);
    }
    // Wealthfolio has the credit's ₹0 purchase from an earlier import, by its ID or its values.
    const [saved] = rowsOf(map(pair([], [credit()])));
    for (const rows of [[saved], [{ ...saved, sourceRecordId: undefined }]]) {
      const existing = rows.map((row, i) => ({ ...row, id: `saved-${i}`, assetId: row.symbol, sourceRecordId: row.sourceRecordId && `${RECORD_PREFIX}${row.sourceRecordId}` }));
      const { has, hasRecord } = indexActivities(existing as unknown as ActivityDetails[], new Map([["INF-S", fundRef("INF-S", "XBOM")]])); // Fake host activities omit unused fields.
      const found = map(pair([bought], [credit(), undo()]), { alreadyImported: has, hasRecord });
      assert.deepEqual(messages(found).map(([, , , m]) => m), [
        `${PAIR} Wealthfolio has a possible match for this credit's purchase at ₹0. Delete it only after confirming the fund and checking that it came from an earlier import of this credit.`,
      ]);
    }
    // A partial reversal, or none to match, leaves the credit in.
    const partial = map(pair([bought], [credit(), undo("-40.000")]));
    assert.deepEqual(partial.transactions.map((t) => t.rows), [[bought], [credit()]]);
    assert.deepEqual(messages(partial).filter(([, , out]) => out).map(([, , , m]) => m), [
      `No earlier credit of segregated units has the opposite units, so this reversal isn't imported. It may undo units credited in this statement (100.000 units on 16 Feb 2024 (“Creation of units - Segregated Portfolio”)). ${CLEANUP}`,
    ]);
    const twice = map(pair([bought], [credit(), credit("100.000", { date: "2024-02-20" }), undo()]));
    assert.equal(twice.transactions.length, 3);
    assert.match(messages(twice).find(([, rows]) => rows[0] === "REVERSAL")![3], /^More than one credit of segregated units has the opposite units \(100\.000 units on 16 Feb 2024/);
    // A reversal with an amount or a charge, a credit with a charge, or an earlier reversal of the opposite units, isn't matched.
    assert.match(messages(map(pair([bought], [credit(), undo("-100.000", { amount: "-5.00" })]))).at(-1)![3],
      /^This reversal of segregated units lists -₹5, which reversing units credited without a payment doesn't have/);
    const stt = charge("2024-03-01", "STT_TAX", "0.01");
    assert.match(messages(map(pair([bought], [credit(), undo(), stt]))).at(-1)![3], /^This reversal of segregated units has STT on its day/);
    const stamp = charge("2024-02-16", "STAMP_DUTY_TAX", "0.01");
    assert.equal(messages(map(pair([bought], [credit(), stamp, undo()]))).at(-1)![3],
      "The credit of segregated units on 16 Feb 2024 (“Creation of units - Segregated Portfolio”) has opposite units but isn't imported, as it has stamp duty on its day, so this reversal isn't either. Check both rows against the PDF.");
    const restored = undo("100.000", { date: "2024-02-20", description: "Reversal" });
    assert.match(messages(map(pair([bought], [credit(), restored, undo()]))).at(-1)![3], /^An earlier reversal, on 20 Feb 2024 \(“Reversal”\), has opposite units and no amount either/);
    // A sale that names the segregated portfolio keeps its own route.
    const sold = undo("-50.000", { description: "Redemption - Segregated Portfolio - Reversal" });
    assert.equal(messages(map(pair([bought], [credit(), sold]))).at(-1)![3], "This reversal of a unit movement isn't imported. Check both rows against the PDF.");
  });
});

test("rows #1 leaves for later are warnings; event-only rows are skipped", () => {
  const mapping = map(
    statement(
      scheme("A", [
        tx("2024-01-10", "GIFT_IN", "1000.00", "100.000", "10.0000"),
        charge("2024-01-10", "STAMP_DUTY_TAX", "0.15"),
        tx("2024-03-10", "UNKNOWN", "0.00", "0.000"),
        tx("2024-04-10", "MISC", "50.00"),
        tx("2024-05-10", "MISC", null),
      ]),
    ),
  );
  assert.deepEqual(
    mapping.warnings.map((w) => [w.rows.map((row) => row.type), w.message]),
    [
      [["GIFT_IN", "STAMP_DUTY_TAX"], "This gift has stamp duty on its day, which a transfer can't carry without a cash movement the statement doesn't show, so it isn't imported."],
      [["UNKNOWN"], "casparser couldn't tell what this row is, so it isn't imported."],
      [["MISC"], "casparser couldn't tell what this row is, so it isn't imported."],
    ],
  );
});

test("a row type casparser adds later is left out with UNKNOWN's warning, and doesn't change another row's ID", () => {
  const unsupported = "casparser couldn't tell what this row is, so it isn't imported.";
  // Not a TransactionType, with the units and amount of a purchase on its day.
  const later = tx("2024-01-10", "MADE_UP" as TransactionType, "1000.00", "100.000", "10.0000"); // Unsupported casparser type is deliberate.
  const mapping = map(statement(scheme("A", [later])));
  assert.deepEqual(summary(mapping), { rows: [], warnings: [unsupported] });
  assert.deepEqual(mapping.outcomes.map((o) => o.leftOut), [{ kind: "row", reason: unsupported }]);
  // The purchase's ID counts equal rows before it that make a transaction; neither of these does.
  const bought = tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000");
  const ids = (...rows: CasTransaction[]) => map(statement(scheme("A", rows))).transactions.map((t) => t.activity.sourceRecordId);
  for (const before of [later, { ...later, type: "UNKNOWN" as const satisfies TransactionType }]) assert.deepEqual(ids(before, bought), ids(bought), before.type);
});

test("units moved without a payment are warnings, whatever casparser calls them", () => {
  const mapping = map(
    statement(
      scheme("A", [
        // casparser 1.4.1 typed a bonus row with units but no amount or NAV as a purchase.
        tx("2024-01-10", "PURCHASE", null, "10.000", null, { description: "Bonus" }),
        tx("2024-02-10", "REDEMPTION", "0.00", "-5.000", "10.0000"),
        tx("2024-03-10", "SWITCH_IN", null, "10.000"),
      ], { open: "5.000" }),
    ),
  );
  assert.deepEqual(summary(mapping), {
    rows: [],
    warnings: [
      "This purchase row adds units without a payment and doesn't say why, so it isn't imported. Check it against the PDF.",
      "Units removed without a payment, such as a transmission or a move to another folio, aren't imported yet.",
      "This row has no amount, or one with the wrong sign.",
    ],
  });
});

describe("bonus allotments", () => {
  // casparser 1.5.0's BONUS: units added, with no amount or NAV (codereverser/casparser#88).
  const bonus = (units: string | null = "10.000", extra: Partial<CasTransaction> = {}) => tx("2024-01-10", "BONUS", null, units, null, { description: "Bonus", ...extra });
  const undo = (units: string | null = "-10.000", extra: Partial<CasTransaction> = {}) => tx("2024-02-12", "REVERSAL", null, units, null, { description: "Bonus Reversal", ...extra });
  const banked = (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, bankAccountId: "bank-1" });
  const opening = (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, openingCovered: false });
  const indexed = (rows: readonly ActivityImport[]) => {
    const funds = new Map(rows.filter((row: ActivityImport) => row.symbol).map((row: ActivityImport) => [row.symbol!, fundRef(row.symbol!, row.exchangeMic)]));
    const existing = rows.map((row: ActivityImport, i: number) => ({
      ...row,
      id: `saved-${i}`,
      assetId: row.symbol || null,
      sourceRecordId: row.sourceRecordId && `${RECORD_PREFIX}${row.sourceRecordId}`,
    }));
    const { has, hasRecord } = indexActivities(existing as unknown as ActivityDetails[], funds); // Fake host activities omit unused fields.
    return { alreadyImported: has, hasRecord };
  };
  const ids = (mapping: Mapping) => mapping.transactions.map((t: MappedTransaction) => t.activity.sourceRecordId);
  const PAIR = "This bonus allotment has the opposite units to the reversal, and neither has a payment, so neither row is imported. Check in the PDF that the reversal undoes this allotment. It may undo an allotment on an earlier statement.";
  const CLEANUP = "Check the PDF for a partial or combined reversal or an allotment on an earlier statement. When you have the affected lots in Wealthfolio, lower their units in the Activities grid, keeping their dates and ₹0 amounts, or delete a lot the reversal undoes in full. The Buy form needs a positive price. A deleted allotment can be offered again when you import another statement that lists it.";
  const paidBonus = (shown: string) =>
    `This bonus row lists ${shown}, which bonus units allotted without a payment don't have, so it isn't imported. Check it against the PDF. Unless Wealthfolio has it already, add it there as the PDF shows it: as a purchase, or as bonus units with a ₹0 amount and no price in Wealthfolio's activities.`;

  test("an allotment without a payment is a purchase at ₹0 on its day, with no cash", () => {
    for (const [amount, nav] of [[null, null], ["0.00", null], ["0", "25.1234"]] as const) {
      const row = bonus("10.000", { amount, nav });
      for (const target of [undefined, banked]) {
        const mapping = map(statement(scheme("A", [row], { close: "10.000", close_calculated: "10.000" })), target && { target });
        const [t] = mapping.transactions;
        assert.deepEqual(
          [t.rows, t.activity.activityType, t.activity.date, t.activity.quantity, t.activity.amount, t.activity.unitPrice, t.cash, t.bank, t.standIns],
          [[row], "BUY", "2024-01-10", "10.000", "0", undefined, undefined, undefined, undefined],
          JSON.stringify([amount, nav]),
        );
        assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.leftOut, w.message]), [[[row], false, BONUS_NOTE]]);
        assert.deepEqual(mapping.outcomes.map((o) => o.transaction), [t]);
      }
    }
  });

  test("an allotment's ID reads a blank amount and ₹0 alike, and leaves the IDs of the rows after it as they were", () => {
    const blank = map(statement(scheme("A", [bonus()])));
    assert.deepEqual(ids(map(statement(scheme("A", [bonus("10.000", { amount: "0.00" })])))), ids(blank));
    // Equal allotments of a day each have their own, in the statement's order.
    const twice = ids(map(statement(scheme("A", [bonus(), bonus("10.000", { amount: "0" })]))));
    assert.equal(twice[0], ids(blank)[0]);
    assert.notEqual(twice[1], twice[0]);
    // casparser 1.4.1 read the allotment as a purchase, which counted towards an equal row's ID after it,
    // such as a segregated portfolio's credit, which releases imported.
    const credit = tx("2024-01-10", "SEGREGATION", null, "10.000", null, { description: "Creation of units - Segregated Portfolio" });
    const segregated = { scheme: "Made-up Credit Risk Fund - Segregated Portfolio 1 - Direct Plan - Growth" };
    const creditId = (...rows: CasScheme[]) => ids(map(statement(...rows, scheme("S", [credit], segregated)))).at(-1);
    assert.equal(creditId(scheme("A", [bonus()])), creditId(scheme("A", [{ ...bonus(), type: "PURCHASE" as const satisfies TransactionType }])));
    assert.notEqual(creditId(scheme("A", [bonus()])), creditId());
  });

  test("an invalid bonus keeps its legacy charge candidacy and doesn't advance the dividend's ID", () => {
    for (const units of [null, "0.000"]) {
      const invalid = bonus(units, { amount: "250.00" });
      const dividend = tx(invalid.date, "DIVIDEND_PAYOUT", "250.00", units);
      const savedRows = (rows: CasTransaction[]) => rowsOf(map(statement(scheme("A", rows)), { target: banked }));
      assert.deepEqual(savedRows([invalid, dividend]), savedRows([dividend]));

      const sold = tx(invalid.date, "REDEMPTION", "-300.00", "-30.000", "10.0000");
      const stt = charge(invalid.date, "STT_TAX", "0.05");
      const ambiguous = map(statement(scheme("A", [invalid, sold, stt], { open: "50.000" })));
      assert.deepEqual(ambiguous.transactions, []);
      assert.deepEqual(summary(ambiguous).warnings, Array(2).fill("Can't tell which of the 2 transactions on this day the ₹0.05 STT belongs to."));
    }
  });

  test("an allotment with an amount is left out, as it may be a purchase", () => {
    for (const [amount, shown] of [["250.00", "₹250"], ["0.004", "₹0.004"], ["-250.00", "-₹250"]] as const) {
      const mapping = map(statement(scheme("A", [bonus("10.000", { amount, nav: "25.0000" })])));
      assert.deepEqual(mapping.transactions, [], amount);
      assert.deepEqual(summary(mapping).warnings, [paidBonus(shown)], amount);
      assert.deepEqual(mapping.outcomes.map((o) => o.leftOut!.kind), ["row"], amount);
    }
  });

  test("an allotment with a charge on its day is left out, as it may be a purchase", () => {
    for (const amount of ["0.01", "0.00", null]) {
      const stamp = charge("2024-01-10", "STAMP_DUTY_TAX", amount);
      const mapping = map(statement(scheme("A", [bonus(), stamp])));
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.message]), [
        [[bonus(), stamp], "This bonus row has stamp duty on its day, which bonus units allotted without a payment don't have, so it isn't imported. Check it against the PDF."],
      ]);
    }
    // With a purchase that day too, neither gets it, as for any two candidates.
    const bought = tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000");
    const both = map(statement(scheme("A", [bought, bonus(), charge("2024-01-10", "STAMP_DUTY_TAX", "0.05")])));
    assert.deepEqual(both.transactions, []);
    assert.deepEqual(summary(both).warnings, [1, 2].map(() => "Can't tell which of the 2 transactions on this day the ₹0.05 stamp duty belongs to."));
    // STT can't be an allotment's.
    const sold = tx("2024-01-10", "REDEMPTION", "-300.00", "-30.000", "10.0000");
    const stt = charge("2024-01-10", "STT_TAX", "0.05");
    assert.deepEqual(map(statement(scheme("A", [bonus(), sold, stt], { open: "50.000" }))).transactions.map((t) => t.rows), [[bonus()], [sold, stt]]);
  });

  test("a paid allotment that an earlier version imported as a purchase says how to reconcile it", () => {
    const paid = bonus("10.000", { amount: "250.00", nav: "25.0000" });
    // As released versions imported it: casparser 1.4.1's purchase, with a transfer from the bank account.
    const legacy = rowsOf(map(statement(scheme("A", [{ ...paid, type: "PURCHASE" as const satisfies TransactionType }])), { target: banked }));
    assert.deepEqual(legacy.map((r) => r.activityType), ["BUY", "TRANSFER_IN", "TRANSFER_OUT"]);
    const action = "If the PDF shows bonus units, change that purchase in Wealthfolio's activities to a ₹0 amount with no price and no tax or charges, and delete its cash, only after confirming the fund and checking that those rows came from this row. If it shows a purchase, keep them. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.";
    const saved = `A saved Wealthfolio row may be the purchase or cash from an earlier import of this bonus row, which earlier versions of the add-on read as a purchase. ${action}`;
    const matching = `Wealthfolio has a purchase or cash matching this bonus row, perhaps from an earlier import that read it as a purchase. ${action}`;
    for (const [rows, note] of [
      [legacy, saved],
      // Its cash alone is a lead too.
      [legacy.slice(1), saved],
      [legacy.slice(2), saved],
      // Imported before the IDs.
      [legacy.map(({ sourceRecordId, ...row }) => row), matching],
      [legacy.slice(1, 2).map(({ sourceRecordId, ...row }) => row), matching],
      [[], undefined],
    ] as const) {
      const mapping = map(statement(scheme("A", [paid])), { target: banked, ...indexed(rows) });
      assert.deepEqual(summary(mapping).warnings, [note ? `${paidBonus("₹250")} ${note}` : paidBonus("₹250")], String(rows!.length));
      // A fund left out whole gives the note alone.
      const whole = map(statement(scheme("A", [paid], { open: "5.000" })), { target: (f, s) => ({ ...opening(f, s), bankAccountId: "bank-1" }), ...indexed(rows) });
      assert.deepEqual(whole.warnings.slice(1).map((w) => [w.rows, w.message]), note ? [[[paid], note]] : [], String(rows!.length));
    }
    // An allotment without a payment never was a purchase, even when Wealthfolio has its ₹0 lot.
    const lot = rowsOf(map(statement(scheme("A", [bonus()]))));
    const whole = map(statement(scheme("A", [bonus()], { open: "5.000" })), { target: opening, ...indexed(lot) });
    assert.deepEqual(whole.warnings.map((w) => w.rows), [[]]);
  });

  test("an unchosen or wrongly assigned segregated fund is never checked for earlier bonus imports", () => {
    const paid = bonus("5.000", { amount: "125.00", nav: "25.0000" });
    const data = statement(scheme("A", []), scheme("S", [paid, bonus(), undo()], { scheme: "Made-up Fund - Segregated Portfolio 1" }));
    for (const [target, kind] of [
      [(f: CasFolio, s: CasScheme) => s.isin === "INF-S" ? undefined : input().target(f, s)!, "unchosen"],
      [(f: CasFolio) => input().target(f, data.folios[0].schemes[0])!, "scheme"],
    ] as const) {
      const unexpected = () => assert.fail("No lookup without a confirmed target");
      const mapping = map(data, { target, hasRecord: unexpected, alreadyImported: unexpected });
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(mapping.warnings.map((w) => w.rows), [[]]);
      assert.deepEqual(mapping.outcomes.map((o) => o.leftOut!.kind), Array(3).fill(kind));
    }
  });

  test("a bonus reversal is matched with the one earlier allotment with its opposite units, a blank amount and ₹0 alike", () => {
    for (const [given, undone] of [[null, null], [null, "0.00"], ["0.00", null], ["0", "-0.00"]] as const) {
      const allotment = bonus("10.000", { amount: given });
      const reversal = undo("-10.000", { amount: undone });
      const mapping = map(statement(scheme("A", [allotment, reversal])));
      assert.deepEqual(mapping.transactions, []);
      assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.message]), [[[allotment, reversal], PAIR]]);
      assert.deepEqual(mapping.outcomes.map((o) => o.leftOut!.kind), ["reversal", "reversal"]);
    }
    // Other wordings casparser 1.5.0 types as reversals with fewer units.
    for (const description of ["SIP Bonus Reversal", "Purchase - Bonus Units - Reversed", "Bonus Units Reversed"]) {
      assert.deepEqual(map(statement(scheme("A", [bonus(), undo("-10.000", { description })]))).transactions, [], description);
    }
    // Of other allotments, only the one with the opposite units: +10, +6, +4, −10 leaves +6 and +4 in.
    const six = bonus("6.000", { date: "2024-01-11" });
    const four = bonus("4.000", { date: "2024-01-12" });
    const mixed = map(statement(scheme("A", [bonus(), six, four, undo()])));
    assert.deepEqual(mixed.transactions.map((t) => t.rows), [[six], [four]]);
    assert.deepEqual(mixed.warnings.filter((w) => w.leftOut).map((w) => w.rows), [[bonus(), undo()]]);
    // A reversal that names a sale of bonus units moves units the way a sale does, so it stays held.
    const sale = map(statement(scheme("A", [bonus(), undo("-10.000", { description: "Redemption of Bonus Units - Reversal" })])));
    assert.deepEqual(sale.transactions.map((t) => t.rows), [[bonus()]]);
    assert.deepEqual(sale.warnings.filter((w) => w.leftOut).map((w) => w.message), ["This reversal of a unit movement isn't imported. Check both rows against the PDF."]);
    // Review names the pair by the allotment, which comes first.
    assert.deepEqual(map(statement(scheme("A", [bonus(), undo()]))).outcomes.map((o) => o.row.type), ["BONUS", "REVERSAL"]);
  });

  test("a reversal can't claim a future allotment or one listed later on its day", () => {
    const reversal = undo();
    const later = bonus("10.000", { date: "2024-02-13" });
    for (const rows of [[later, reversal], [reversal, later], [reversal, bonus("10.000", { date: reversal.date })]]) {
      const mapping = map(statement(scheme("A", rows)));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), [[rows.find((row) => row.type === "BONUS")]]);
      assert.deepEqual(mapping.warnings.find((w) => w.leftOut)!.message,
        `No earlier bonus allotment has the opposite units, so this reversal isn't imported. ${CLEANUP}`);
    }
    const sameDay = bonus("10.000", { date: reversal.date });
    assert.deepEqual(map(statement(scheme("A", [sameDay, reversal]))).transactions, []);
  });

  test("a matched allotment that Wealthfolio has from an earlier import says to delete it", () => {
    const lot = rowsOf(map(statement(scheme("A", [bonus()]))));
    const found = `${PAIR} Wealthfolio has a possible match for this allotment's purchase at ₹0. Delete it only after confirming the fund and checking that it came from an earlier import of this allotment.`;
    for (const rows of [lot, lot.map(({ sourceRecordId, ...row }) => row)]) {
      assert.deepEqual(summary(map(statement(scheme("A", [bonus(), undo()])), indexed(rows))).warnings, [found]);
      // The ₹0 written as a blank on the later statement is the same allotment.
      assert.deepEqual(summary(map(statement(scheme("A", [bonus("10.000", { amount: "0.00" }), undo()])), indexed(rows))).warnings, [found]);
    }
    // Also when the fund is left out whole.
    const whole = map(statement(scheme("A", [bonus(), undo()], { open: "5.000" })), { target: opening, ...indexed(lot) });
    assert.deepEqual(whole.warnings.slice(1).map((w) => [w.rows, w.message]), [[[bonus(), undo()], found]]);
  });

  test("a bonus reversal with an amount or a charge, or with a lookalike allotment left out, isn't matched", () => {
    const paid = map(statement(scheme("A", [bonus(), undo("-10.000", { amount: "-250.00" })])));
    assert.deepEqual(paid.transactions.map((t) => t.rows), [[bonus()]]);
    assert.deepEqual(paid.warnings.filter((w) => w.leftOut).map((w) => w.message), [
      "This bonus reversal lists -₹250, which reversing bonus units allotted without a payment doesn't have, so it isn't imported. Check it and the allotment it undoes against the PDF.",
    ]);
    const stt = charge("2024-02-12", "STT_TAX", "0.01");
    const charged = map(statement(scheme("A", [bonus(), undo(), stt])));
    assert.deepEqual(charged.transactions.map((t) => t.rows), [[bonus()]]);
    assert.deepEqual(charged.warnings.filter((w) => w.leftOut).map((w) => [w.rows, w.message]), [
      [[undo(), stt], "This bonus reversal has STT on its day, which reversing bonus units allotted without a payment doesn't have, so it isn't imported. Check it and the allotment it undoes against the PDF."],
    ]);
    const sold = tx(stt.date, "REDEMPTION", "-250.00", "-10.000", "25.00");
    const unclear = map(statement(scheme("A", [bonus(), undo(), sold, stt])));
    assert.deepEqual(unclear.transactions.map((t) => t.rows), [[bonus()]]);
    assert.deepEqual(unclear.warnings.filter((w) => w.leftOut).map((w) => [w.rows, w.message]), [
      [[undo(), stt], "Can't tell which of the 2 transactions on this day the ₹0.01 STT belongs to."],
      [[sold, stt], "Can't tell which of the 2 transactions on this day the ₹0.01 STT belongs to."],
    ]);
    // An allotment with a charge can't be told from the one it undoes, so an equal one isn't matched either.
    const stamp = charge("2024-01-10", "STAMP_DUTY_TAX", "0.01");
    const later = bonus("10.000", { date: "2024-01-20" });
    const lookalike = map(statement(scheme("A", [bonus(), stamp, later, undo()])));
    assert.deepEqual(lookalike.transactions.map((t) => t.rows), [[later]]);
    assert.deepEqual(lookalike.warnings.filter((w) => w.leftOut).map((w) => [w.rows, w.message]), [
      [[bonus(), stamp], "This bonus row has stamp duty on its day, which bonus units allotted without a payment don't have, so it isn't imported. Check it against the PDF."],
      [[undo()], "The bonus allotment on 10 Jan 2024 (“Bonus”) has opposite units but isn't imported, so this reversal isn't either. Check both rows against the PDF."],
    ]);
    // So can one with an amount, which isn't named as imported either.
    const paidLookalike = map(statement(scheme("A", [bonus("10.000", { amount: "250.00" }), later, undo()])));
    assert.deepEqual(paidLookalike.transactions.map((t) => t.rows), [[later]]);
    assert.deepEqual(paidLookalike.warnings.filter((w) => w.leftOut).map((w) => w.message), [
      paidBonus("₹250"),
      "The bonus allotment on 10 Jan 2024 (“Bonus”) has opposite units but isn't imported, so this reversal isn't either. Check both rows against the PDF.",
    ]);
    const partly = map(statement(scheme("A", [bonus("10.000", { amount: "250.00" }), undo("-4.000")])));
    assert.equal(partly.warnings.find((w) => w.rows[0].type === "REVERSAL")!.message,
      `No earlier bonus allotment has the opposite units, so this reversal isn't imported. ${CLEANUP}`);
    // An allotment with no units isn't one either.
    const noUnits = map(statement(scheme("A", [bonus(null), undo("-4.000")])));
    assert.equal(noUnits.warnings.at(-1)!.message, `No earlier bonus allotment has the opposite units, so this reversal isn't imported. ${CLEANUP}`);
  });

  test("a partial, combined or unclear bonus reversal leaves the allotments in and says which it may undo", () => {
    const ten = bonus();
    const five = bonus("5.000", { date: "2024-01-20" });
    const held = (mapping: Mapping) => mapping.warnings.filter((w: MappingWarning) => w.leftOut).map((w: MappingWarning) => [w.rows, w.message] as const);
    const partial = map(statement(scheme("A", [ten, undo("-4.000")])));
    assert.deepEqual(partial.transactions.map((t) => t.rows), [[ten]]);
    assert.deepEqual(held(partial), [[[undo("-4.000")], `No earlier bonus allotment has the opposite units, so this reversal isn't imported. It may undo bonus units allotted in this statement (10.000 units on 10 Jan 2024 (“Bonus”)). ${CLEANUP}`]]);
    const combined = map(statement(scheme("A", [ten, five, undo("-15.000")])));
    assert.deepEqual(combined.transactions.map((t) => t.rows), [[ten], [five]]);
    assert.deepEqual(held(combined), [[[undo("-15.000")], `No earlier bonus allotment has the opposite units, so this reversal isn't imported. It may undo bonus units allotted in this statement (10.000 units on 10 Jan 2024 (“Bonus”) and 5.000 units on 20 Jan 2024 (“Bonus”)). ${CLEANUP}`]]);
    const equal = { ...ten, date: "2024-01-20" };
    const twice = map(statement(scheme("A", [ten, equal, undo()])));
    assert.deepEqual(twice.transactions.map((t) => t.rows), [[ten], [equal]]);
    assert.deepEqual(held(twice), [[[undo()], `More than one bonus allotment has the opposite units (10.000 units on 10 Jan 2024 (“Bonus”) and 10.000 units on 20 Jan 2024 (“Bonus”)), so this reversal isn't imported. ${CLEANUP}`]]);
    // None in the statement: the allotment is on an earlier one, perhaps imported.
    const none = map(statement(scheme("A", [undo()], { open: "10.000" })));
    assert.deepEqual(held(none), [[[undo()], `No earlier bonus allotment has the opposite units, so this reversal isn't imported. ${CLEANUP}`]]);
    // A second reversal of a matched allotment is named in the pair and held.
    const again = undo("-10.000", { date: "2024-02-20" });
    const second = map(statement(scheme("A", [ten, undo(), again])));
    assert.deepEqual(second.transactions, []);
    assert.deepEqual(held(second), [
      [[ten, undo()], `${PAIR} The later reversal on 20 Feb 2024 (“Bonus Reversal”) also matches this bonus allotment and isn't imported.`],
      [[again], `The bonus allotment on 10 Jan 2024 (“Bonus”) has opposite units, but the earlier reversal on 12 Feb 2024 (“Bonus Reversal”) is matched with it, so this reversal isn't imported. ${CLEANUP}`],
    ]);
    // An earlier reversal with the opposite units is held, and so is this one.
    const restore = undo("10.000", { date: "2024-02-01" });
    const undoUndo = map(statement(scheme("A", [ten, restore, undo()])));
    assert.deepEqual(undoUndo.transactions.map((t) => t.rows), [[ten]]);
    assert.deepEqual(held(undoUndo).map(([rows]) => rows), [[restore], [undo()]]);
    assert.match(held(undoUndo)[1][1], /^An earlier reversal, on 1 Feb 2024 \(“Bonus Reversal”\), has opposite units and no amount either, so this row isn't imported\./);
  });
});

describe("transmission", () => {
  // #426: CAMS wordings from casparser's tests and issues; the folios are made up.
  const PREVIOUS = "44444444 / 11";
  const HEIR = "55555555";
  const received = (extra: Partial<CasTransaction> = {}) => tx("2024-02-10", "TRANSMISSION_IN", "5000.00", "500.000", "10.0000", {
    description: "Purchase Transmission In From F. No. 44444444 On 10/02/2024", ...extra,
  });
  const passed = (extra: Partial<CasTransaction> = {}) => tx("2024-02-10", "TRANSMISSION_OUT", "-5000.00", "-500.000", "10.0000", { description: "Transmission Out", ...extra });
  const bought = tx("2023-05-08", "PURCHASE", "4000.00", "500.000", "8.0000");
  const folio = (number: string, ...schemes: CasScheme[]) => ({ folio: number, amc: "Made-up Mutual Fund", name: null, PAN: null, KYC: null, PANKYC: null, schemes });
  const twoFolios = (out: CasTransaction[], into: CasTransaction[], outExtra: Partial<CasScheme> = {}, inExtra: Partial<CasScheme> = {}) => ({
    ...statement(),
    folios: [folio(PREVIOUS, scheme("A", out, outExtra)), folio(HEIR, scheme("A", into, inExtra))],
  });
  const banked = (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, bankAccountId: "bank-1" });
  const opening = (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, openingCovered: false });
  const messages = (mapping: Mapping) => mapping.warnings.map((w: MappingWarning) => [w.folio, w.leftOut, w.message] as const);
  const indexed = (rows: readonly ActivityImport[]) => {
    const funds = new Map(rows.filter((row: ActivityImport) => row.symbol).map((row: ActivityImport) => [row.symbol!, fundRef(row.symbol!, row.exchangeMic)]));
    const existing = rows.map((row: ActivityImport, i: number) => ({ ...row, id: `saved-${i}`, assetId: row.symbol || null, sourceRecordId: row.sourceRecordId && `${RECORD_PREFIX}${row.sourceRecordId}` }));
    const { has, hasRecord } = indexActivities(existing as unknown as ActivityDetails[], funds); // Fake host activities omit unused fields.
    return { alreadyImported: has, hasRecord };
  };
  const RECEIVED =
    "Units received by transmission, imported at NAV 10.0000, their value on the day, as a stand-in cost: Wealthfolio counts their cost and holding period from that day. For tax, they keep the previous holder's cost and purchase dates, which the statement doesn't show. If Wealthfolio has the previous holder's units in another account, add a transfer out of these units there on this day and link it with this transfer in using Link transfer…, so the units keep the costs and purchase dates Wealthfolio has for them.";
  const IN_BY_HAND =
    "To add it by hand, choose Add Activity in Wealthfolio, then Transfer and Securities: either an external transfer in of these units on this day, with a cost basis per unit such as that day's NAV, or, if Wealthfolio has the previous holder's units in another account, a transfer of these units from that account, which keeps the costs and purchase dates Wealthfolio has for them.";
  const OUT_BY_HAND =
    "To add it by hand, choose Add Activity in Wealthfolio, then Transfer and Securities: an external transfer out of these units on this day. They leave at the cost Wealthfolio has for them.";
  const LINKED =
    "A transmission to folio 55555555: Wealthfolio links this transfer out with that folio's transfer in, so the units keep the costs and purchase dates Wealthfolio has for them here.";
  const RIVAL =
    "Wealthfolio's import could link this transmission with another transmission the other way on this day, with the same symbol and value, that may not be its other side, so it isn't imported. Check these transmissions against the PDF, and enter by hand any that Wealthfolio doesn't have.";
  const LINKED_DELETE = "If that transfer is linked with one in another account, deleting either deletes both, so check both folios against the PDF first.";

  test("units received on their own are an external transfer in at the day's NAV, with no cash, and a stand-in note", () => {
    for (const target of [undefined, banked]) {
      const mapping = map(statement(scheme("A", [received()])), target && { target });
      const [t] = mapping.transactions;
      assert.deepEqual(
        [t.rows, t.activity.activityType, t.activity.date, t.activity.symbol, t.activity.quantity, t.activity.unitPrice, t.activity.isExternal, t.cash, t.bank],
        [[received()], "TRANSFER_IN", "2024-02-10", "INF-A", "500.000", "10.0000", true, undefined, undefined],
      );
      assert.deepEqual(messages(mapping), [["F1", false, RECEIVED]]);
      assert.deepEqual(t.activity.metadata!.casparserType, "TRANSMISSION_IN");
    }
  });

  test("units passed on on their own are an external transfer out at the day's NAV, with no cash", () => {
    const mapping = map(statement(scheme("A", [bought, passed()])), { target: banked });
    assert.deepEqual(
      mapping.transactions.map(({ activity: a, cash }) => [a.activityType, a.quantity, a.unitPrice, a.isExternal ?? "", cash?.activityType ?? ""]),
      [["BUY", "500.000", "8.0000", "", "TRANSFER_IN"], ["TRANSFER_OUT", "500.000", "10.0000", true, ""]],
    );
    assert.deepEqual(mapping.warnings, []);
  });

  test("a printed amount off units × NAV, or with the other sign, is a caveat; a blank one isn't", () => {
    for (const [amount, caveat] of [
      ["5100.00", "The statement's ₹5,100 differs from 500.000 units × NAV 10.0000 by more than the units' rounding. It's imported at NAV 10.0000."],
      ["-5000.00", "The statement's -₹5,000 has the opposite sign to its units. It's imported at NAV 10.0000."],
      ["5000.01", undefined],
      [null, undefined],
      ["0", "The statement's ₹0 differs from 500.000 units × NAV 10.0000 by more than the units' rounding. It's imported at NAV 10.0000."],
    ] as const) {
      const mapping = map(statement(scheme("A", [received({ amount })])));
      assert.deepEqual(mapping.transactions.map((t) => t.activity.activityType), ["TRANSFER_IN"], String(amount));
      assert.deepEqual(messages(mapping), [["F1", false, caveat ? `${RECEIVED} ${caveat}` : RECEIVED]], String(amount));
    }
    const outward = map(statement(scheme("A", [bought, passed({ amount: "5000.00" })])));
    assert.deepEqual(messages(outward), [["F1", false, "The statement's ₹5,000 has the opposite sign to its units. It's imported at NAV 10.0000."]]);
  });

  test("without a NAV, or with a charge on its day, a transmission is left out and the warning says how to add it by hand", () => {
    for (const nav of [null, "0"]) {
      const into = map(statement(scheme("A", [received({ nav, amount: null })])));
      assert.deepEqual(into.transactions, []);
      assert.deepEqual(messages(into), [["F1", true, `This transmission has no NAV, so its value on the day isn't known and it isn't imported. ${IN_BY_HAND}`]]);
      const out = map(statement(scheme("A", [bought, passed({ nav, amount: null })])));
      assert.deepEqual(out.transactions.map((t) => t.rows), [[bought]]);
      assert.deepEqual(messages(out), [["F1", true, `This transmission has no NAV, so its value on the day isn't known and it isn't imported. ${OUT_BY_HAND}`]]);
    }
    for (const [row, fee, name] of [[received(), "STAMP_DUTY_TAX", "stamp duty"], [passed(), "STT_TAX", "STT"], [passed(), "TDS_TAX", "TDS"]] as const) {
      const levied = charge(row.date, fee, "0.25");
      const mapping = map(statement(scheme("A", row === received() ? [row, levied] : [bought, row, levied])));
      assert.ok(!mapping.transactions.some((t) => t.activity.activityType.startsWith("TRANSFER_")), name);
      assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.message]), [
        [[row, levied], `This transmission has ${name} on its day, which a transfer can't carry without a cash movement the statement doesn't show, so it isn't imported.`],
      ]);
    }
    const wrongSign = map(statement(scheme("A", [received({ units: "-500.000" })])));
    assert.deepEqual(messages(wrongSign), [["F1", true, "This row has no units, or units with the wrong sign."]]);
    // Its units' sign says no earlier trade of it, whatever Wealthfolio has.
    const turned = map(statement(scheme("A", [received({ units: "-500.000", amount: null })])), { savedTrade: () => true });
    assert.deepEqual(messages(turned), [["F1", true, "This row has no units, or units with the wrong sign."]]);
  });

  test("both sides in different accounts are one transfer, which Wealthfolio links, by either side's folio", () => {
    for (const [out, into] of [
      [passed(), received()],
      [passed({ description: "Transmission To F.No.55555555" }), received({ description: "Transmission In" })],
      [passed(), received({ description: "Transmission From Folio Number - 44444444 - MADE-UP NAME" })],
      [passed(), received({ description: "Transmission In - Folio No: 44444444" })],
    ] as const) {
      const mapping = map(twoFolios([bought, out], [into]));
      const transfer = mapping.transactions.find((t) => t.receiving);
      assert.ok(transfer, into.description);
      assert.deepEqual([transfer.folio, transfer.rows, transfer.receiving!.folio, transfer.receiving!.rows], [PREVIOUS, [out], HEIR, [into]]);
      assert.deepEqual(
        [transfer.activity, transfer.receiving!.activity].map((a) => [a.activityType, a.accountId, a.quantity, a.unitPrice, a.isExternal]),
        [["TRANSFER_OUT", `account-${PREVIOUS}`, "500.000", "10.0000", undefined], ["TRANSFER_IN", `account-${HEIR}`, "500.000", "10.0000", undefined]],
      );
      assert.deepEqual(messages(mapping), [[PREVIOUS, false, LINKED]]);
    }
  });

  test("a transmission pairs only with a transmission, but Wealthfolio could link it with a gift, so both stay out", () => {
    const giftIn = tx("2024-02-10", "GIFT_IN", "5000.00", "500.000", "10.0000", { description: "Gifting of units - From Folio No.44444444", gift_folio: "44444444" });
    const mapping = map(twoFolios([bought, passed()], [giftIn]));
    assert.deepEqual(mapping.transactions.map((t) => [t.activity.activityType, !!t.receiving]), [["BUY", false], ["TRANSFER_OUT", false], ["TRANSFER_IN", false]]);
    assert.deepEqual(leftOutByPlan(mapping), [
      [PREVIOUS, "Wealthfolio's import could link this transmission with a gift the other way on this day, with the same symbol and value, that may not be its other side, so it isn't imported. Check these transfers against the PDF, and enter by hand any that Wealthfolio doesn't have."],
      [HEIR, "Wealthfolio's import could link this gift with a transmission the other way on this day, with the same symbol and value, that may not be its other side, so it isn't imported. Check these transfers against the PDF, and enter by hand any that Wealthfolio doesn't have."],
    ]);
  });

  test("sides that name no folio, or another one, aren't paired, and stay out when Wealthfolio could link them", () => {
    for (const [out, into] of [
      [passed(), received({ description: "Transmission In" })],
      [passed(), received({ description: "Transmission In From F. No. 99999999" })],
    ] as const) {
      const mapping = map(twoFolios([bought, out], [into]));
      assert.deepEqual(mapping.transactions.map((t) => t.activity.activityType), ["BUY", "TRANSFER_OUT", "TRANSFER_IN"], into.description);
      assert.deepEqual(leftOutByPlan(mapping), [[PREVIOUS, RIVAL], [HEIR, RIVAL]], into.description);
    }
    // A named side with other units is misread.
    const misread = map(twoFolios([bought, passed()], [received({ units: "499.000", amount: "4990.00" })]));
    assert.deepEqual(messages(misread).map(([f, out, m]) => [f, out, m.split(",")[0]]), [
      [PREVIOUS, true, "This transmission and its other side"],
      [HEIR, true, "This transmission and its other side"],
    ]);
  });

  test("both sides in one account are left out, and a side left out by the user leaves the other on its own", () => {
    const oneAccount = map(twoFolios([bought, passed()], [received()]), { target: (f, s) => ({ ...input().target(f, s)!, accountId: "account-1" }) });
    assert.deepEqual(oneAccount.transactions.map((t) => t.activity.activityType), ["BUY"]);
    const same = "Both sides of this transmission go to the same Wealthfolio account, so its units stay there and neither side is imported.";
    assert.deepEqual(messages(oneAccount), [[PREVIOUS, true, same], [HEIR, true, same]]);
    // The heir who doesn't track the previous holder's folio: the units received are a transmission on their own.
    const heirOnly = map(twoFolios([bought, passed()], [received()]), { target: (f, s) => (f.folio === PREVIOUS ? undefined : input().target(f, s)!) });
    assert.deepEqual(heirOnly.transactions.map((t) => [t.activity.activityType, t.activity.isExternal]), [["TRANSFER_IN", true]]);
    assert.deepEqual(messages(heirOnly).slice(1), [[HEIR, false, RECEIVED]]);
    // A side that can't be imported takes the other with it.
    const stamped = map(twoFolios([bought, passed()], [received(), charge("2024-02-10", "STAMP_DUTY_TAX", "0.25")]));
    assert.deepEqual(stamped.transactions.map((t) => t.activity.activityType), ["BUY"]);
    assert.deepEqual(messages(stamped)[0], [PREVIOUS, true, "The other side of this transmission can't be imported, so neither side is."]);
  });

  test("a transmission is matched with the reversal that undoes it, and its other side is left out too", () => {
    const PAIR = (what: string) => `This ${what} has the opposite units and amount to the reversal, so neither row is imported. Check in the PDF that the reversal undoes this ${what}. It may undo one on an earlier statement.`;
    const undoIn = (extra: Partial<CasTransaction> = {}) => tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal", ...extra });
    const undoOut = (extra: Partial<CasTransaction> = {}) => tx("2024-02-20", "REVERSAL", "5000.00", "500.000", "10.0000", { description: "Transmission Out - Reversed", ...extra });
    for (const [rows, what] of [
      [[received(), undoIn()], "transmission in"],
      [[received(), undoIn({ description: "Purchase Transmission In-Reversed" })], "transmission in"],
      [[received({ amount: null, nav: null }), undoIn({ amount: null, nav: null })], "transmission in"],
      [[received({ amount: "0" }), undoIn({ amount: null })], "transmission in"],
      [[bought, passed(), undoOut()], "transmission out"],
    ] satisfies [CasTransaction[], string][]) {
      const mapping = map(statement(scheme("A", rows)));
      assert.deepEqual(mapping.transactions.map((t) => t.rows), rows[0] === bought ? [[bought]] : [], what);
      // Without a NAV, the add-on can't look for its transfer.
      const unknown = rows.at(-2)!.nav === null
        ? ` The add-on can't tell whether Wealthfolio has this transmission's transfer from an earlier import. If it has, delete it only after confirming the fund and checking that it came from this transmission. ${LINKED_DELETE}`
        : "";
      assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.message]), [[rows.slice(-2), `${PAIR(what)}${unknown}`]], what);
      assert.deepEqual(mapping.outcomes.slice(-2).map((o) => o.leftOut!.kind), ["reversal", "reversal"]);
    }
    // Wealthfolio has the transfer from an earlier import.
    const [saved] = rowsOf(map(statement(scheme("A", [received()]))));
    for (const rows of [[saved], [{ ...saved, sourceRecordId: undefined }]]) {
      const found = map(statement(scheme("A", [received(), undoIn()])), indexed(rows));
      assert.deepEqual(summary(found).warnings, [
        `${PAIR("transmission in")} Wealthfolio has a possible match for this transmission's transfer. Delete it only after confirming the fund and checking that it came from an earlier import of this transmission. ${LINKED_DELETE}`,
      ]);
    }
    // The other side, in another folio, is held with it.
    const both = map(twoFolios([bought, passed()], [received(), undoIn()]));
    assert.deepEqual(both.transactions.map((t) => t.rows), [[bought]]);
    assert.deepEqual(messages(both), [
      [PREVIOUS, true, "A reversal undoes the other side of this transmission, in folio 55555555, so neither side is imported. Check both folios against the PDF. If Wealthfolio has this transmission as a linked transfer, deleting either side deletes both."],
      [HEIR, true, PAIR("transmission in")],
    ]);
    assert.deepEqual(both.outcomes.map((o) => o.leftOut?.kind), [undefined, "row", "reversal", "reversal"]);
  });

  test("a transmission reversal with no single match, another direction or a charge is left out and says why", () => {
    const undoIn = (extra: Partial<CasTransaction> = {}) => tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal", ...extra });
    const held = (mapping: Mapping) => mapping.warnings.filter((w: MappingWarning) => w.leftOut).map((w: MappingWarning) => [w.rows, w.message] as const);
    const CLEANUP = `Check the PDF for a partial or combined reversal or a transmission on an earlier statement. When Wealthfolio has the transfer it undoes, correct or delete that transfer there. ${LINKED_DELETE}`;
    const partial = map(statement(scheme("A", [received(), undoIn({ units: "-200.000", amount: "-2000.00" })])));
    assert.deepEqual(partial.transactions.map((t) => t.rows), [[received()]]);
    assert.deepEqual(held(partial).map(([, m]) => m), [
      `No earlier transmission in has the opposite units and amount, so this reversal isn't imported. It may undo units received by transmission in this statement (500.000 units on 10 Feb 2024 (“Purchase Transmission In From F. No. 44444444 On 10/02/2024”)). ${CLEANUP}`,
    ]);
    const again = received({ date: "2024-02-12" });
    const twice = map(statement(scheme("A", [received(), again, undoIn()])));
    assert.deepEqual(twice.transactions.map((t) => t.rows), [[received()], [again]]);
    assert.match(held(twice)[0][1], /^More than one transmission in has the opposite units and amount \(500\.000 units on 10 Feb 2024/);
    const second = undoIn({ date: "2024-02-25" });
    const claimed = map(statement(scheme("A", [received(), undoIn(), second])));
    assert.deepEqual(claimed.transactions, []);
    assert.match(held(claimed)[0][1], /The later reversal on 25 Feb 2024 \(“Transmission In Reversal”\) also matches this transmission in and isn't imported\.$/);
    assert.match(held(claimed)[1][1], /^The transmission in on 10 Feb 2024 .* has opposite units and amount, but the earlier reversal on 20 Feb 2024 \(“Transmission In Reversal”\) is matched with it, so this reversal isn't imported\./);
    // Units that move the way the transmission it names did.
    const sameWay = map(statement(scheme("A", [received(), undoIn({ units: "500.000", amount: "5000.00" })])));
    assert.deepEqual(sameWay.transactions.map((t) => t.rows), [[received()]]);
    assert.deepEqual(held(sameWay).map(([, m]) => m), [
      "The units on this row move in the same direction as the transmission in it names, so the reversal isn't imported. Check whether it undoes an earlier reversal, and reconcile the fund's units in Wealthfolio using the PDF.",
    ]);
    // A charge on the reversal's day, or on the transmission's, keeps them apart.
    const stt = charge("2024-02-20", "STT_TAX", "0.01");
    assert.match(held(map(statement(scheme("A", [received(), undoIn(), stt]))))[0][1], /^This reversal of a transmission in has STT on its day/);
    const stamp = charge("2024-02-10", "STAMP_DUTY_TAX", "0.25");
    const LABEL = "on 10 Feb 2024 (“Purchase Transmission In From F. No. 44444444 On 10/02/2024”)";
    assert.deepEqual(held(map(statement(scheme("A", [received(), stamp, undoIn()])))).map(([, m]) => m).at(-1),
      `The transmission in ${LABEL} has opposite units and amount but isn't imported, as it has stamp duty on its day, so this reversal isn't either. Check both rows against the PDF.`);
    // Another transmission with these figures may be the one it undoes, and it goes in.
    const later = received({ date: "2024-02-12" });
    const lookalike = map(statement(scheme("A", [received(), stamp, later, undoIn()])));
    assert.deepEqual(lookalike.transactions.map((t) => t.rows), [[later]]);
    assert.deepEqual(held(lookalike).map(([, m]) => m).at(-1),
      `The transmission in ${LABEL} has opposite units and amount but isn't imported, as it has stamp duty on its day, so this reversal isn't either. It may undo another transmission in with these figures instead: 500.000 units on 12 Feb 2024 (“Purchase Transmission In From F. No. 44444444 On 10/02/2024”). Check these rows against the PDF.`);
    // An earlier reversal with the opposite figures blocks it.
    const restore = undoIn({ date: "2024-02-15", units: "500.000", amount: "5000.00", description: "Transmission In Reversal - Reversed" });
    assert.match(held(map(statement(scheme("A", [received(), restore, undoIn()])))).at(-1)![1], /^An earlier reversal, on 15 Feb 2024 .* has opposite units and amount, so this row isn't imported\./);
  });

  test("review round 1: folio references, blockers, reinvestment wording and rows that can't go in", () => {
    // Every folio a description names must be the other side's.
    const third = map(twoFolios([bought, passed()], [received({ description: "Transmission In from Folio No. 44444444 to Folio No. 78901234" })]));
    assert.deepEqual(third.transactions.map((t) => [t.activity.activityType, !!t.receiving]), [["BUY", false], ["TRANSFER_OUT", false], ["TRANSFER_IN", false]]);
    assert.deepEqual(leftOutByPlan(third), [[PREVIOUS, RIVAL], [HEIR, RIVAL]]);
    // A reversed paid redemption with the same figures doesn't block a transmission's reversal.
    const sold = tx("2024-01-05", "REDEMPTION", "-5000.00", "-500.000", "10.0000");
    const resold = tx("2024-01-08", "REVERSAL", "5000.00", "500.000", "10.0000", { description: "Redemption Reversal" });
    const undoIn = (extra: Partial<CasTransaction> = {}) => tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal", ...extra });
    const both = map(statement(scheme("A", [sold, resold, received(), undoIn()], { open: "500.000" })));
    assert.deepEqual(both.transactions, []);
    assert.deepEqual(both.warnings.map((w) => w.rows.map((row) => row.date)), [["2024-01-05", "2024-01-08"], ["2024-02-10", "2024-02-20"]]);
    // A reversal that names transmission and a reinvestment undoes the transmission.
    const reinvested = map(statement(scheme("A", [received(), undoIn({ description: "Transmission In (IDCW Reinvestment) - Reversed" })])));
    assert.deepEqual(reinvested.transactions, []);
    assert.match(reinvested.warnings[0].message, /^This transmission in has the opposite units and amount to the reversal/);
    // A row in a fund left out whole can't go in, so it doesn't keep another account's transmission out.
    const unnamed = received({ description: "Transmission In" });
    const blocked = map(twoFolios([passed()], [unnamed], { open: "500.000" }), { target: (f, s) => (f.folio === PREVIOUS ? opening(f, s) : input().target(f, s)!) });
    assert.deepEqual(blocked.transactions.map((t) => [t.folio, t.activity.activityType, t.activity.isExternal]), [[HEIR, "TRANSFER_IN", true]]);
    // A named side without a NAV says how to add it by hand.
    const unpriced = map(twoFolios([bought, passed({ nav: null, amount: null })], [received()]));
    assert.deepEqual(unpriced.transactions.map((t) => t.activity.activityType), ["BUY"]);
    const misread = (other: string) => `This transmission and its other side, in folio ${other}, don't have opposite units and the same NAV, so neither side is imported. Check both rows against the PDF.`;
    assert.deepEqual(messages(unpriced), [[PREVIOUS, true, `${misread(HEIR)} ${OUT_BY_HAND}`], [HEIR, true, misread(PREVIOUS)]]);
  });

  test("a reversed side's other side says so, also with a reason of its own, and a pair without a NAV says what to do about a saved transfer", () => {
    const undoIn = tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal" });
    const REVERSED = "A reversal undoes the other side of this transmission, in folio 55555555, so neither side is imported. Check both folios against the PDF. If Wealthfolio has this transmission as a linked transfer, deleting either side deletes both.";
    // The other side has a charge.
    const charged = map(twoFolios([bought, passed(), charge("2024-02-10", "STT_TAX", "0.05")], [received(), undoIn]));
    assert.deepEqual(messages(charged)[0], [PREVIOUS, true,
      `This transmission has STT on its day, which a transfer can't carry without a cash movement the statement doesn't show, so it isn't imported. ${REVERSED}`]);
    // Releases up to 3.4.1 saved the other side as a sale: delete it, as the reversal undoes the transmission.
    // Imported before the IDs, so found by its values.
    const legacy = rowsOf(map(statement(scheme("A", [bought, { ...passed(), type: "REDEMPTION" as const satisfies TransactionType }])))).slice(2)
      .map(({ sourceRecordId, ...r }) => ({ ...r, accountId: `account-${PREVIOUS}` }));
    const saved = map(twoFolios([bought, passed()], [received(), undoIn]), indexed(legacy));
    assert.equal(messages(saved)[0][2],
      `${REVERSED} Wealthfolio has a sale or cash matching this transmission, perhaps from an earlier import that read it as a sale. Check the PDF, then delete that sale and its cash only after confirming the fund and checking that those rows came from this row: the reversal undoes the transmission. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.`);
    // Without a NAV, which its ID needs too, the add-on can't look for this version's transfer of it.
    const blank = { amount: null, nav: null };
    const unpriced = map(statement(scheme("A", [received(blank), { ...undoIn, ...blank }])));
    assert.deepEqual(summary(unpriced).warnings, [
      "This transmission in has the opposite units and amount to the reversal, so neither row is imported. Check in the PDF that the reversal undoes this transmission in. It may undo one on an earlier statement. " +
        "The add-on can't tell whether Wealthfolio has this transmission's transfer from an earlier import. If it has, delete it only after confirming the fund and checking that it came from this transmission. If that transfer is linked with one in another account, deleting either deletes both, so check both folios against the PDF first.",
    ]);
  });

  test("two funds' equal transmissions of a day keep their IDs when a statement lists them in another order, or the confirmed fund changes", () => {
    const other = received({ nav: "20.0000", amount: "10000.00" });
    const ids = (overrides: Partial<MappingInput> | undefined, ...schemes: CasScheme[]) => Object.fromEntries(map(statement(...schemes), overrides).transactions.map((t) => [t.scheme, t.activity.sourceRecordId]));
    const listed = ids(undefined, scheme("A", [received()]), scheme("B", [other]));
    assert.deepEqual(ids(undefined, scheme("B", [other]), scheme("A", [received()])), listed);
    // An exchange corrected on the confirmed fund keeps the IDs.
    const moved = { target: (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, asset: { ...input().target(f, s)!.asset, exchangeMic: "XNSE" } }) };
    assert.deepEqual(ids(moved, scheme("A", [received()]), scheme("B", [other])), listed);
  });

  test("sides with matching figures whose descriptions name folios that don't match stay out in one account", () => {
    const into = received({ description: "Transmission In from Folio No. 44444444 to Folio No. 78901234" });
    const oneAccount = map(twoFolios([bought, passed()], [into]), { target: (f, s) => ({ ...input().target(f, s)!, accountId: "account-1" }) });
    assert.deepEqual(oneAccount.transactions.map((t) => t.activity.activityType), ["BUY"]);
    const unsure = (other: string) => `This transmission and one the other way in folio ${other} have opposite units and the same NAV, but the folios their descriptions name don't match, so the add-on can't tell whether they're each other's sides, and neither is imported. Check both rows against the PDF and enter them in Wealthfolio by hand.`;
    assert.deepEqual(messages(oneAccount), [[PREVIOUS, true, unsure(HEIR)], [HEIR, true, unsure(PREVIOUS)]]);
    // Neither naming a folio, they stay two external transfers, as agreed for unnamed sides.
    const unnamed = map(twoFolios([bought, passed()], [received({ description: "Transmission In" })]), { target: (f, s) => ({ ...input().target(f, s)!, accountId: "account-1" }) });
    assert.deepEqual(unnamed.transactions.map((t) => [t.activity.activityType, t.activity.isExternal ?? ""]), [["BUY", ""], ["TRANSFER_OUT", true], ["TRANSFER_IN", true]]);
  });

  test("a row whose other side is reversed, or whose units have the wrong sign, links with no transfer", () => {
    const THIRD = "66666666";
    const undoIn = tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal" });
    const unnamed = received({ description: "Transmission In" });
    const data = { ...twoFolios([bought, passed()], [received(), undoIn]), folios: [...twoFolios([bought, passed()], [received(), undoIn]).folios, folio(THIRD, scheme("A", [unnamed]))] };
    const mapping = map(data);
    assert.deepEqual(mapping.transactions.filter((t) => t.folio === THIRD).map((t) => [t.activity.activityType, t.activity.isExternal]), [["TRANSFER_IN", true]]);
    const turned = map(twoFolios([bought, passed({ units: "500.000" })], [unnamed]));
    assert.deepEqual(turned.transactions.filter((t) => t.folio === HEIR).map((t) => [t.activity.activityType, t.activity.isExternal]), [["TRANSFER_IN", true]]);
  });

  test("a reversed pair names a trade an earlier import saved from the row, found by its description, whatever amount it printed", () => {
    const undoIn = tx("2024-02-20", "REVERSAL", null, "-500.000", "10.0000", { description: "Transmission In Reversal" });
    const asked: ActivityImport[] = [];
    const savedTrade = (activity: ActivityImport) => (asked.push(activity), activity.activityType === "TRANSFER_IN" && activity.metadata!.folio === "F1");
    const mapping = map(statement(scheme("A", [received({ amount: null }), undoIn])), { savedTrade });
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(summary(mapping).warnings, [
      "This transmission in has the opposite units and amount to the reversal, so neither row is imported. Check in the PDF that the reversal undoes this transmission in. It may undo one on an earlier statement. " +
        "Wealthfolio has a purchase of these units on this day that an earlier import saved from a transmission row of this folio, perhaps this one, which earlier versions of the add-on read as a purchase. Another row of this statement may be matched with that purchase by its row ID, as when this statement prints the transmission's amount otherwise, so check the PDF and this day's activities in Wealthfolio, and correct them by hand: the reversal undoes the transmission.",
    ]);
    assert.deepEqual(asked.map((a) => [a.activityType, a.quantity, a.date, a.symbol]), [["TRANSFER_IN", "500.000", "2024-02-10", "INF-A"]]);
    // One that could be imported is held too, before transfers are matched, so it's no rival of another;
    // as another row may be matched with that trade, the note asks for hand correction.
    asked.length = 0;
    const alone = map(statement(scheme("A", [received({ amount: null })])), { savedTrade });
    assert.deepEqual(alone.transactions, []);
    assert.match(summary(alone).warnings[0],
      /^Wealthfolio may have this transmission as a trade from an earlier import, so it isn't imported\. Wealthfolio has a purchase of these units on this day that an earlier import saved from a transmission row of this folio, perhaps this one, .* correct them by hand, as the add-on leaves this transmission out\.$/);
    assert.deepEqual(asked.map((a) => [a.activityType, a.quantity, a.unitPrice]), [["TRANSFER_IN", "500.000", "10.0000"], ["TRANSFER_IN", "500.000", "10.0000"]]);
  });

  test("review round 3: equal NAVs, rows already left out, and a reversed side's saved transfer", () => {
    // Transmissions of a folio with the same day, units and NAV too can't keep their IDs, of two funds
    // or one, so none goes in.
    const EQUAL = "Another transmission in this folio on this day has the same units and NAV, and the add-on can't give such transmissions row IDs that stay the same on every statement, so none of them is imported. Check this day's transfers in Wealthfolio against the PDF and correct them by hand.";
    const funds = map(statement(scheme("A", [received()]), scheme("B", [received()])));
    assert.deepEqual(funds.transactions, []);
    assert.deepEqual(summary(funds).warnings, [EQUAL, EQUAL]);
    assert.deepEqual(funds.outcomes.map((o) => o.leftOut!.kind), ["row", "row"]);
    // Also when one of them is in a scheme the user left out, as both still count towards the IDs.
    const unchosen = map(statement(scheme("A", [received()]), scheme("B", [received()])), { target: (f, s) => (s.isin === "INF-B" ? undefined : input().target(f, s)!) });
    assert.deepEqual(unchosen.transactions, []);
    const one = map(statement(scheme("A", [received(), received()])));
    assert.deepEqual([one.transactions, summary(one).warnings], [[], [EQUAL, EQUAL]]);
    // Without a NAV, they aren't imported anyway, and say how to add them by hand.
    const unpriced = map(statement(scheme("A", [received({ nav: null, amount: null })]), scheme("B", [received({ nav: null, amount: null })])));
    assert.ok(summary(unpriced).warnings.every((w) => w.startsWith("This transmission has no NAV")));
    // A reversed one is matched with its reversal, and its warning can't tell whether Wealthfolio has its transfer.
    const undone = tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal" });
    const [transferOfOne] = rowsOf(map(statement(scheme("A", [received()]))));
    const reversedOne = map(statement(scheme("B", [received()]), scheme("A", [received(), undone])), indexed([transferOfOne]));
    assert.deepEqual(reversedOne.transactions, []);
    assert.deepEqual(summary(reversedOne).warnings, [
      EQUAL,
      "This transmission in has the opposite units and amount to the reversal, so neither row is imported. Check in the PDF that the reversal undoes this transmission in. It may undo one on an earlier statement. " +
        `The add-on can't tell whether Wealthfolio has this transmission's transfer from an earlier import. If it has, delete it only after confirming the fund and checking that it came from this transmission. ${LINKED_DELETE}`,
    ]);
    // An earlier import's trade of one of them is to be cleaned up, but not by reading the statement again.
    const legacyOne = rowsOf(map(statement(scheme("A", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }]))));
    const cleanup = map(statement(scheme("A", [received()]), scheme("B", [received()])), indexed(legacyOne));
    assert.match(summary(cleanup).warnings[0],
      /^Another transmission in this folio .* A saved Wealthfolio row may be the purchase or cash from an earlier import of this transmission, .* came from this row, and then correct this day's transfers in Wealthfolio by hand, as the add-on leaves this transmission out\./);
    // So is a trade saved for one of a pair whose other side is equal to another, or one found only
    // by its saved description, as when this statement leaves the amounts blank.
    const elsewhere = received({ description: "Transmission In From F. No. 12312312" });
    const legacyOut = rowsOf(map({ ...statement(), folios: [folio(PREVIOUS, scheme("A", [bought, { ...passed(), type: "REDEMPTION" as const satisfies TransactionType }]))] })).slice(2);
    const pairOut = map(twoFolios([bought, passed()], [received(), elsewhere]), indexed(legacyOut));
    assert.match(pairOut.warnings.find((w) => w.folio === PREVIOUS)!.message,
      /^Wealthfolio may have this transmission as a trade from an earlier import, so it isn't imported\. .* came from this row, and then correct this day's transfers in Wealthfolio by hand, as the add-on leaves this transmission out\./);
    const savedTrade = (activity: ActivityImport) => activity.activityType === "TRANSFER_IN";
    const blankBoth = map(statement(scheme("A", [received({ amount: null }), received({ amount: null })])), { savedTrade });
    assert.deepEqual(summary(blankBoth).warnings, Array(2).fill(
      `${EQUAL} Wealthfolio has a purchase of these units on this day that an earlier import saved from a transmission row of this folio, perhaps this one, which earlier versions of the add-on read as a purchase. Another row of this statement may be matched with that purchase by its row ID, as when this statement prints the transmission's amount otherwise, so check the PDF and this day's activities in Wealthfolio, and correct them by hand, as the add-on leaves this transmission out.`,
    ));
    // Another NAV tells them apart.
    assert.equal(map(statement(scheme("A", [received()]), scheme("B", [received({ nav: "20.0000", amount: "10000.00" })]))).transactions.length, 2);
    // A row left out for folios that don't match keeps no unrelated receipt in another account out.
    const THIRD = "77777777";
    const named = received({ description: "Transmission In from Folio No. 99999999" });
    const data = { ...statement(), folios: [folio(PREVIOUS, scheme("A", [bought, passed()])), folio(HEIR, scheme("A", [named])), folio(THIRD, scheme("A", [received({ description: "Transmission In" })]))] };
    const mapping = map(data, { target: (f, s) => ({ ...input().target(f, s)!, accountId: f.folio === THIRD ? "account-B" : "account-A" }) });
    assert.deepEqual(mapping.transactions.map((t) => [t.folio, t.activity.activityType]), [[PREVIOUS, "BUY"], [THIRD, "TRANSFER_IN"]]);
    // A reversed side's transfer is found by its ID, though equal other sides can't be told apart.
    const undoIn = tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal" });
    const [transfer] = rowsOf(map({ ...statement(), folios: [folio(HEIR, scheme("A", [received()]))] }));
    const later = map(twoFolios([bought, passed(), passed()], [received(), undoIn]), indexed([transfer]));
    assert.match(later.warnings.find((w) => w.rows.includes(undoIn))!.message, /Wealthfolio has a possible match for this transmission's transfer\./);
  });

  test("agy pass: a pair that can't go in is no rival, and a left-out transmission names a trade found by its description", () => {
    // A pair whose sides go to one account isn't imported, so it keeps no receipt in another account out.
    const THIRD = "88888888";
    const data = { ...twoFolios([bought, passed()], [received()]), folios: [...twoFolios([bought, passed()], [received()]).folios, folio(THIRD, scheme("A", [received({ description: "Transmission In" })]))] };
    const mapping = map(data, { target: (f, s) => ({ ...input().target(f, s)!, accountId: f.folio === THIRD ? "account-B" : "account-A" }) });
    assert.deepEqual(mapping.transactions.map((t) => [t.folio, t.activity.activityType]), [[PREVIOUS, "BUY"], [THIRD, "TRANSFER_IN"]]);
    // A transmission left out for its own reason, here no NAV, still names a trade saved from a row like it.
    const asked = [];
    const unpriced = map(statement(scheme("A", [received({ amount: null, nav: null })])), { savedTrade: (a) => (asked.push(a), true) });
    assert.equal(asked.length, 1);
    assert.match(summary(unpriced).warnings[0],
      /^This transmission has no NAV, .* Wealthfolio has a purchase of these units on this day that an earlier import saved from a transmission row of this folio, perhaps this one, .* correct them by hand, as the add-on leaves this transmission out\./);
  });

  test("a transmission held back with its fund's rows, until the user imports them anyway, keeps no gift out", () => {
    const THIRD = "99999999";
    const giftOut = tx("2024-02-10", "GIFT_OUT", "-5000.00", "-500.000", "10.0000", { description: "Gifting of units" });
    const data = { ...statement(), folios: [folio(PREVIOUS, scheme("A", [received({ description: "Transmission In" })], { close: "1" })), folio(THIRD, scheme("A", [giftOut]))] };
    const accounts = (importUnbalanced: boolean) => ({ target: (f: CasFolio, s: CasScheme) => ({ ...input().target(f, s)!, accountId: f.folio === THIRD ? "account-B" : "account-A", importUnbalanced }) });
    const held = map(data, accounts(false));
    assert.deepEqual(held.transactions.map((t) => [t.folio, t.activity.activityType, !!t.held]), [[PREVIOUS, "TRANSFER_IN", true], [THIRD, "TRANSFER_OUT", false]]);
    assert.deepEqual(leftOutByPlan(held), []);
    // Imported with its difference, it could be linked with that gift, so both stay out.
    const answered = map(data, accounts(true));
    assert.deepEqual(answered.transactions.map((t) => [t.folio, !!t.held]), [[PREVIOUS, false], [THIRD, false]]);
    assert.deepEqual(leftOutByPlan(answered).map(([folio, problem]) => [folio, /^Wealthfolio's import could link this /.test(problem!)]), [[PREVIOUS, true], [THIRD, true]]);
  });

  test("a segregated portfolio left out as its main fund's asset links with no transfer", () => {
    const segregated = { scheme: "Made-up Fund - Segregated Portfolio 1 - Direct Plan - Growth" };
    const data = { ...statement(), folios: [folio(PREVIOUS, scheme("M", [bought]), scheme("S", [passed()], segregated)), folio(HEIR, scheme("M", [received({ description: "Transmission In" })]))] };
    const mapping = map(data, { target: (f, s) => ({ ...input().target(f, s)!, asset: { ...input().target(f, s)!.asset, symbol: "INF-M" } }) });
    assert.deepEqual(mapping.transactions.map((t) => [t.folio, t.activity.activityType, t.activity.isExternal ?? ""]), [[PREVIOUS, "BUY", ""], [HEIR, "TRANSFER_IN", true]]);
  });

  test("each transmission has an ID of its own, the same whether its amount is printed or blank", () => {
    const ids = (mapping: Mapping) => mapping.transactions.map((t: MappedTransaction) => t.activity.sourceRecordId);
    const [printed] = ids(map(statement(scheme("A", [received()]))));
    assert.deepEqual(ids(map(statement(scheme("A", [received({ amount: null })])))), [printed]);
    // Equal transmissions of a day aren't imported: `checkEqualTransmissions`.
    assert.deepEqual(ids(map(statement(scheme("A", [received(), received()])))), []);
    // Not the ID earlier versions gave the row when they imported it as a purchase.
    const [legacy] = ids(map(statement(scheme("A", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }]))));
    assert.notEqual(printed, legacy);
  });

  test("a transmission an earlier version imported as a trade is left out, saying how to reconcile it", () => {
    const action = (as: string, after: string) => `Check the PDF, then delete that ${as} and its cash only after confirming the fund and checking that those rows came from this row${after}. If that cash is a transfer, unlink it first because Wealthfolio deletes both sides of a linked transfer. Delete the bank account's side only if it belongs to the same import. Keep any row from your bank statement.`;
    const reread = ", and read the statement again: unless something else keeps it out, Review then offers the transmission for import as a transfer";
    const HELD = "Wealthfolio may have this transmission as a trade from an earlier import, so it isn't imported.";
    for (const [row, type, as, rows] of [
      [received(), "PURCHASE", "purchase", []],
      [passed(), "REDEMPTION", "sale", [bought]],
    ] as const) {
      // As releases up to 3.4.1 imported it: casparser 1.4.1's trade, with a transfer to or from the bank account.
      const legacy = rowsOf(map(statement(scheme("A", [...rows, { ...row, type }])), { target: banked })).slice(rows.length ? 3 : 0);
      assert.deepEqual(legacy.map((r) => r.activityType), type === "PURCHASE" ? ["BUY", "TRANSFER_IN", "TRANSFER_OUT"] : ["SELL", "TRANSFER_OUT", "TRANSFER_IN"]);
      const saved = `A saved Wealthfolio row may be the ${as} or cash from an earlier import of this transmission, which earlier versions of the add-on read as a ${as}. ${action(as, reread)}`;
      const matching = `Wealthfolio has a ${as} or cash matching this transmission, perhaps from an earlier import that read it as a ${as}. ${action(as, reread)}`;
      for (const [found, note] of [
        [legacy, saved],
        // Its cash alone is a lead too, by its ID.
        [legacy.slice(1), saved],
        [legacy.slice(2), saved],
        // Imported before the IDs: the trade or its cash, a possible match to check.
        [legacy.map(({ sourceRecordId, ...r }) => r), matching],
        [legacy.slice(1).map(({ sourceRecordId, ...r }) => r), matching],
        [[], undefined],
      ] as const) {
        const mapping = map(statement(scheme("A", [...rows, row])), { target: banked, ...indexed(found) });
        const moved = mapping.transactions.filter((t) => t.activity.activityType.startsWith("TRANSFER_"));
        assert.equal(moved.length, note ? 0 : 1, `${type} ${found!.length}`);
        if (note) assert.deepEqual(mapping.warnings.map((w) => [w.rows, w.leftOut, w.message]), [[[row], true, `${HELD} ${note}`]]);
        // A fund left out whole gives the note alone.
        const whole = map(statement(scheme("A", [...rows, row], { open: "5.000" })), { target: (f, s) => ({ ...opening(f, s), bankAccountId: "bank-1" }), ...indexed(found) });
        assert.deepEqual(whole.warnings.slice(1).map((w) => [w.rows, w.message]), note ? [[[row], note]] : [], `${type} ${found!.length}`);
      }
    }
    // Left out for another reason too, such as a charge, reading the statement again shows that reason.
    const stamped = [received(), charge("2024-02-10", "STAMP_DUTY_TAX", "0.25")];
    const legacyStamped = rowsOf(map(statement(scheme("A", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }, stamped[1]]))));
    assert.match(summary(map(statement(scheme("A", stamped)), indexed(legacyStamped))).warnings[0],
      /^This transmission has stamp duty on its day, .* A saved Wealthfolio row may be the purchase .* came from this row, and read the statement again: unless something else keeps it out, Review then offers the transmission for import as a transfer\./);
    // So does one whose pair's other side can't go in, here for its STT.
    const legacyIn = rowsOf(map({ ...statement(), folios: [folio(HEIR, scheme("A", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }]))] }));
    const charged = map(twoFolios([bought, passed(), charge("2024-02-10", "STT_TAX", "0.25")], [received()]), indexed(legacyIn));
    assert.match(charged.warnings.find((w) => w.folio === HEIR)!.message,
      /^Wealthfolio may have this transmission as a trade from an earlier import, so it isn't imported\. .* came from this row, and read the statement again: unless something else keeps it out, Review then offers the transmission for import as a transfer\./);
    // Without that charge, the pair goes in once the earlier trade is deleted, so reading again is the advice.
    const plain = map(twoFolios([bought, passed()], [received()]), indexed(legacyIn));
    assert.match(plain.warnings.find((w) => w.folio === HEIR)!.message, /came from this row, and read the statement again: unless something else keeps it out, Review then offers the transmission for import as a transfer\./);
    assert.equal(plain.warnings.find((w) => w.folio === PREVIOUS)!.message, "The other side of this transmission can't be imported, so neither side is.");
    // Another fund's trade under the row's old ID, as two funds' rows can share it, isn't this transmission's.
    const otherFund = rowsOf(map(statement(scheme("B", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }]))));
    assert.equal(otherFund[0].sourceRecordId, rowsOf(map(statement(scheme("A", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }]))))[0].sourceRecordId);
    assert.deepEqual(map(statement(scheme("A", [received()])), indexed(otherFund)).transactions.map((t) => t.activity.activityType), ["TRANSFER_IN"]);
    // Also when that fund isn't one of this statement's, as Review's fund map then lacks it.
    const savedB = otherFund.map((row, i) => ({ ...row, id: `saved-${i}`, assetId: row.symbol || null, sourceRecordId: `${RECORD_PREFIX}${row.sourceRecordId}` }));
    const onlyA = indexActivities(savedB as unknown as ActivityDetails[], new Map([["INF-A", fundRef("INF-A", "XBOM")]])); // Fake host activities omit unused fields.
    assert.deepEqual(map(statement(scheme("A", [received()])), { alreadyImported: onlyA.has, hasRecord: onlyA.hasRecord }).transactions.map((t) => t.activity.activityType), ["TRANSFER_IN"]);
    // A reversed transmission's pair says so, with what to delete.
    const undo = tx("2024-02-20", "REVERSAL", "-5000.00", "-500.000", "10.0000", { description: "Transmission In Reversal" });
    const legacy = rowsOf(map(statement(scheme("A", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }]))));
    const pair = map(statement(scheme("A", [received(), undo])), indexed(legacy));
    assert.deepEqual(summary(pair).warnings, [
      "This transmission in has the opposite units and amount to the reversal, so neither row is imported. Check in the PDF that the reversal undoes this transmission in. It may undo one on an earlier statement. " +
        `A saved Wealthfolio row may be the purchase or cash from an earlier import of this transmission, which earlier versions of the add-on read as a purchase. ${action("purchase", ": the reversal undoes the transmission")}`,
    ]);
    // A transmission without a payment's figures was never imported as a trade.
    const blank = map(statement(scheme("A", [received({ amount: null })])), indexed(rowsOf(map(statement(scheme("A", [{ ...received(), type: "PURCHASE" as const satisfies TransactionType }]))))));
    assert.deepEqual(blank.transactions.map((t) => t.activity.activityType), ["TRANSFER_IN"]);
  });
});

test("a retyped credit does not compete with a redemption for STT on the same day", () => {
  const bonus = tx("2024-01-10", "BONUS", null, "10.000", null, { description: "Bonus" });
  const redemption = tx(bonus.date, "REDEMPTION", "-300.00", "-30.000", "10.0000");
  const stt = charge(bonus.date, "STT_TAX", "0.05");
  const mapping = map(statement(scheme("A", [bonus, redemption, stt], { open: "50.000" })));
  assert.deepEqual(mapping.transactions.map((t) => t.rows), [[bonus], [redemption, stt]]);
  assert.deepEqual(summary(mapping), {
    rows: [["BUY", "", "10.000", "0", "", ""], ["SELL", "", "30.000", "299.95", "0.05", "WITHDRAWAL"]],
    warnings: [BONUS_NOTE],
  });
});

test("a row that prints only a balance is skipped unless the balance changes", () => {
  const bought = tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000", { balance: "100.000" });
  const restated = (balance: string) => tx("2024-02-10", "MISC", null, null, null, { description: "Transmission", balance });
  assert.deepEqual(summary(map(statement(scheme("A", [bought, restated("100.000")])))).warnings, []);
  assert.deepEqual(summary(map(statement(scheme("A", [bought, restated("150.000")])))), {
    rows: [["BUY", "", "100.000", "1000", "", "DEPOSIT"]],
    warnings: ["This row changes the unit balance from 100 to 150 without listing any units, so it isn't imported."],
  });
  // Without an earlier balance, the units held count from the opening balance.
  assert.deepEqual(summary(map(statement(scheme("A", [restated("10.000")])))).warnings, [
    "This row changes the unit balance from 0 to 10 without listing any units, so it isn't imported.",
  ]);
  assert.ok(closedScheme(scheme("A", [restated("0.000")])));
  assert.ok(!closedScheme(scheme("A", [restated("10.000"), { ...restated("0.000"), date: "2024-03-10" }])));
});

test("balance-only rows do not compete for charges, including before the first printed balance", () => {
  const bought = tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000");
  const stamp = charge("2024-01-10", "STAMP_DUTY_TAX", "0.05");
  const unchanged = tx("2024-01-10", "MISC", null, null, null, { balance: "105.000" });
  const restated = { ...unchanged, balance: "150.000" };
  const mapping = map(statement(scheme("A", [bought, stamp, unchanged, restated], { open: "5.000" })));
  assert.deepEqual(mapping.transactions.map((t) => t.rows), [[bought, stamp]]);
  assert.deepEqual(mapping.warnings.map((w) => w.rows), [[restated]]);
  assert.deepEqual(summary(mapping), {
    rows: [["BUY", "", "100.000", "1000.05", "0.05", "DEPOSIT"]],
    warnings: ["This row changes the unit balance from 105 to 150 without listing any units, so it isn't imported."],
  });
});

test("explicitly rejected instructions without unit movement are skipped", () => {
  for (const [type, units] of [["UNKNOWN", "0"], ["MISC", null]] as const) {
    const descriptions = ["SIP Rejected - insufficient funds", "Purchase rejection", "Payment dishonoured", "Insufficient balance", "Payment not received"];
    const mapping = map(statement(scheme("A", descriptions.map((description) =>
      tx("2024-01-10", type, "1000", units, null, { description }),
    ))));
    assert.deepEqual(mapping, { transactions: [], warnings: [], outcomes: [] });
  }
});

test("a scheme without units at either end is closed when its rows record nothing", () => {
  const nominee = tx("2024-05-10", "MISC", null);
  const rejected = tx("2024-01-10", "UNKNOWN", "1000", "0", null, { description: "SIP Rejected - insufficient funds" });
  assert.ok(closedScheme(scheme("A", [])));
  assert.ok(closedScheme(scheme("A", [nominee, rejected])));
  // Bought and sold within the statement, held throughout, or an unknown row: not closed.
  const bought = tx("2023-05-05", "PURCHASE", "1000.00", "100.000", "10.0000");
  const sold = tx("2024-05-05", "REDEMPTION", "-1100.00", "-100.000", "11.0000");
  assert.ok(!closedScheme(scheme("A", [bought, sold])));
  assert.ok(!closedScheme(scheme("A", [], { open: "100.000", close: "100.000" })));
  assert.ok(!closedScheme(scheme("A", [tx("2024-04-10", "MISC", "50.00")])));
});

test("a detailed statement's schemes are named readable, and nothing else about their rows changes", () => {
  const buy = (date: string) => tx(date, "PURCHASE", "1000.00", "100.000", "10.0000");
  const out = tx("2024-08-01", "SWITCH_OUT_MERGER", "-1000.00", "-100.000", "10.0000");
  const into = tx("2024-08-01", "SWITCH_IN_MERGER", "1000.00", "50.000", "20.0000");
  const bonus = tx("2024-06-05", "PURCHASE", null, "5.000");
  const printed = statement(
    scheme("A", [buy("2024-06-03"), bonus, out], { scheme: "Fictiva\u0002 Flexi Cap Fund - Direct Plan - Growth\u0002" }),
    scheme("B", [into], { scheme: "Testbridge\tGilt  Fund\r\n" }),
    // Nothing readable: the ISIN, or without one, the registrar's scheme code.
    scheme("C", [buy("2024-06-07")], { scheme: "\u0002 \u0002" }),
    scheme("D", [buy("2024-06-09")], { scheme: "\u007f", isin: null }),
  );
  const readable = withReadableNames(printed);
  const names = ["Fictiva Flexi Cap Fund - Direct Plan - Growth", "Testbridge Gilt Fund", "INF-C", "D"];
  assert.deepEqual(readable.folios[0].schemes.map((s) => s.scheme), names);
  assert.deepEqual(printed.folios[0].schemes[0].scheme, "Fictiva\u0002 Flexi Cap Fund - Direct Plan - Growth\u0002");
  const mapping = map(readable);
  // Rows, the activities' and conversions' names, and warnings.
  assert.deepEqual(mapping.transactions.map((t) => [t.scheme, t.activity.symbolName, t.arriving?.scheme, t.arriving?.activity.symbolName]), [
    [names[0], names[0], undefined, undefined],
    [names[0], names[0], names[1], names[1]],
    [names[2], names[2], undefined, undefined],
    [names[3], names[3], undefined, undefined],
  ]);
  assert.deepEqual(mapping.warnings.map((w) => w.scheme), [names[0]]);
  // Only the names differ from the printed statement's: the same rows, IDs and fund keys.
  const unnamed = (m: Mapping): unknown => JSON.parse(JSON.stringify(m, (key, value) => (key === "scheme" || key === "symbolName" ? undefined : value)));
  assert.deepEqual(unnamed(mapping), unnamed(map(printed)));
  assert.deepEqual(readable.folios[0].schemes.map(fundKey), printed.folios[0].schemes.map(fundKey));
  // Closed schemes go the same way.
  assert.deepEqual(withoutClosed(withReadableNames(printed)), withReadableNames(withoutClosed(printed)));
});

test("withoutClosed drops closed schemes and the folios they leave empty", () => {
  const [folio] = statement().folios;
  const data = {
    ...statement(),
    folios: [
      { ...folio, folio: "F1", schemes: [scheme("A", []), scheme("B", [], { open: "100.000", close: "100.000" })] },
      { ...folio, folio: "F2", schemes: [scheme("C", [tx("2024-05-10", "MISC", null)])] },
    ],
  };
  assert.deepEqual(
    withoutClosed(data).folios.map((f) => [f.folio, f.schemes.map((s) => s.scheme)]),
    [["F1", ["B"]]],
  );
  assert.equal(data.folios[0].schemes.length, 2);
});

test("scientific decimal strings from casparser are sent as printed and computed exactly", () => {
  const mapping = map(statement(scheme("A", [
    tx("2024-01-10", "PURCHASE", "0.01", "1E-7", "100000"),
  ], { open: "0E-8" })));
  assert.deepEqual(mapping.warnings, []);
  assert.equal(mapping.transactions[0].activity.quantity, "1E-7");
  assert.equal(mapping.transactions[0].activity.amount, "0.01");
});

describe("bank account", () => {
  const banked = (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, bankAccountId: "bank-1" });
  const types = ({ transactions }: Mapping) =>
    transactions.map(({ activity, cash, bank }) =>
      [activity.activityType, cash?.activityType, bank && `${bank.activityType} ${bank.accountId}`].filter(Boolean).join(" "),
    );

  test("purchases, redemptions and payouts are transfers between the bank and fund accounts", () => {
    const mapping = map(
      statement(
        scheme("A", [
          tx("2024-01-10", "PURCHASE_SIP", "1000.00", "100.000", "10.0000", { balance: "100.000" }),
          tx("2024-02-10", "PURCHASE", "1000.00", "100.000", "10.0000", { balance: "200.000" }),
          tx("2024-03-10", "REDEMPTION", "-500.00", "-50.000", "10.0000", { balance: "150.000" }),
          tx("2024-04-10", "DIVIDEND_PAYOUT", "150.00", null, null, { dividend_rate: "1.00" }),
          tx("2024-05-10", "DIVIDEND_REINVEST", "150.00", "15.000", "10.0000"),
        ]),
      ),
      { target: banked },
    );
    assert.deepEqual(types(mapping), [
      "BUY TRANSFER_IN TRANSFER_OUT bank-1",
      "BUY TRANSFER_IN TRANSFER_OUT bank-1",
      "SELL TRANSFER_OUT TRANSFER_IN bank-1",
      "DIVIDEND TRANSFER_OUT TRANSFER_IN bank-1",
      "DIVIDEND",
    ]);
    const lines = mapping.transactions.flatMap((t) => [t.activity, t.cash, t.bank].filter(Boolean).map((row) => row!.lineNumber));
    assert.deepEqual(lines, lines.map((_, i) => i + 1));
  });

  test("switches keep the fund house's money in the fund account, and mergers have no cash", () => {
    const mapping = map(
      statement(
        scheme("A", [tx("2024-06-20", "SWITCH_OUT", "-1000.00", "-100.000", "10.0000"), tx("2024-08-01", "SWITCH_OUT_MERGER", "-500.00", "-50.000", "10.0000")]),
        scheme("B", [tx("2024-06-20", "SWITCH_IN", "1000.00", "50.000", "20.0000"), tx("2024-08-01", "SWITCH_IN_MERGER", "500.00", "25.000", "20.0000")]),
      ),
      { target: banked },
    );
    // An investor's switch is a sale and a purchase.
    assert.deepEqual(types(mapping), ["SELL WITHDRAWAL", "ADJUSTMENT", "BUY DEPOSIT"]);
    assert.deepEqual(mapping.transactions[0].earlier, undefined);
    assert.equal(mapping.transactions[1].arriving!.activity.subtype, "CONVERSION_IN");
    const lines = mapping.transactions.flatMap((t) =>
      [t.activity, t.cash, t.bank, t.arriving?.activity].filter(Boolean).map((row) => row!.lineNumber),
    );
    assert.deepEqual(lines, lines.map((_, i) => i + 1));
  });
});

const units = (activity: ActivityImport) =>
  activity.activityType === "SELL" ? sub(dec("0"), dec((activity.quantity) as Decimal)) : dec((activity.quantity ?? "0") as Decimal);

describe("the made-up statement", async () => {
  const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas.json", "utf8"));

  test("maps every row, ending each scheme at its closing balance", () => {
    const mapping = map(data);
    assert.deepEqual(mapping.warnings, []);
    assert.equal(mapping.transactions.length, 39);
    const lineNumbers = mapping.transactions.flatMap((t) => [t.activity, t.cash].filter(Boolean).map((row) => row!.lineNumber));
    assert.deepEqual(lineNumbers, lineNumbers.map((_, i) => i + 1));
    for (const s of data.folios.flatMap((f: CasFolio) => f.schemes)) {
      const held = mapping.transactions
        .filter((t) => t.scheme === s.scheme)
        .reduce((sum, t) => add(sum, units(t.activity)), dec(s.open));
      assert.equal(cmp(held, dec(s.close)), 0, s.scheme);
    }
  });

  test("leaves out the fund whose opening units have no history", () => {
    const mapping = map(data, { target: (folio, s) => ({ ...input().target(folio, s)!, openingCovered: false }) });
    assert.deepEqual(
      mapping.warnings.map((w) => w.scheme),
      ["Fictiva Flexi Cap Fund - Direct Plan - Growth"],
    );
    assert.equal(mapping.transactions.length, 13);
  });

  test("its closed schemes need no account or fund", () => {
    const closed = data.folios.flatMap((f: CasFolio) => f.schemes).filter(closedScheme).map((s: CasScheme) => s.scheme);
    assert.deepEqual(closed, ["Fictiva Midcap Fund - Direct Plan - Growth", "Testbridge Gilt Fund - Direct Plan - Growth"]);
    const open = withoutClosed(data);
    assert.equal(open.folios.flatMap((f) => f.schemes).length, 5);
    assert.equal(map(open).transactions.length, 39);
  });

  test("amounts are units × NAV ± charges, within the units' rounding of the statement", () => {
    const rows = Object.fromEntries(
      map(data).transactions.map(({ activity: a }) => [`${a.date} ${a.symbol}`, [a.quantity ?? "", a.unitPrice ?? "", a.amount, a.tax ?? ""]]),
    );
    assert.deepEqual(rows["2023-04-10 INFZ90K01FC8"], ["103.088", "48.5000", "5000.018", "0.25"]);
    assert.deepEqual(rows["2024-01-15 INFZ90K01FC8"], ["200.000", "57.2214", "11444.17", "0.11"]);
    // ₹1.15 above the ₹25,000 paid; half of 0.001 units at this NAV is ₹1.28.
    assert.deepEqual(rows["2023-05-05 INFZ90K01LQ6"], ["9.747", "2564.8812", "25001.1470564", "1.25"]);
    assert.deepEqual(rows["2023-09-25 INFZ90K01BA1"], ["84.054", "15.6145", "1312.461183", "0.07"]);
    assert.deepEqual(rows["2023-12-28 INFZ91T01CB6"], ["", "", "7276.48", "808.5"]);
    assert.deepEqual(rows["2025-03-10 TONDG"], ["6.250", "1306.9834", "8168.64625", ""]);
  });
});

describe("the made-up statement without a Price column", async () => {
  // casparser gives each trade amount ÷ units as its NAV and marks it as derived.
  const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas-no-price.json", "utf8"));
  const printed: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas.json", "utf8"));

  test("maps the same rows as with its NAVs printed, but at amount ÷ units", () => {
    const mapping = map(data);
    assert.deepEqual(mapping.warnings, []);
    const withoutPrices = ({ activity, cash }: MappedTransaction) => {
      const { unitPrice, amount, ...rest } = activity;
      return [rest, cash && { ...cash, amount: undefined }];
    };
    assert.deepEqual(mapping.transactions.map(withoutPrices), map(printed).transactions.map(withoutPrices));
    for (const { activity, rows } of mapping.transactions) assert.equal(activity.unitPrice, rows[0].nav ?? undefined);
  });

  test("values before charges stay within the units' rounding of the statement's amounts", () => {
    const { transactions } = map(data);
    for (const { activity, rows: [row] } of transactions.filter(({ activity }) => activity.unitPrice)) {
      const nav = dec((activity.unitPrice) as Decimal);
      const off = abs(sub(mul(dec((activity.quantity) as Decimal), nav), abs(dec(row.amount!))));
      assert.ok(cmp(off, mul(mul(nav, dec("0.5")), dec("0.001"))) <= 0, `${row.date} ${row.amount}`);
    }
    const rows = Object.fromEntries(
      transactions.map(({ activity: a }) => [`${a.date} ${a.symbol}`, [a.quantity ?? "", a.unitPrice ?? "", a.amount, a.tax ?? ""]]),
    );
    assert.deepEqual(rows["2023-04-10 INFZ90K01FC8"], ["103.088", "48.4998", "4999.9973824", "0.25"]);
    // ₹25,000 paid; the printed NAV, 2564.8812, gives ₹25,001.15.
    assert.deepEqual(rows["2023-05-05 INFZ90K01LQ6"], ["9.747", "2564.7635", "24999.9998345", "1.25"]);
    assert.deepEqual(rows["2025-03-10 TONDG"], ["6.250", "1306.9840", "8168.65", ""]);
  });

  test("the derived NAV flag leaves activities, cash, bank transfers and row IDs unchanged", () => {
    const unmarked = structuredClone(data);
    for (const { schemes } of unmarked.folios) {
      for (const { transactions } of schemes) {
        for (const row of transactions) delete row.nav_derived;
      }
    }
    const withBank = { target: (folio: CasFolio, scheme: CasScheme) => ({ ...input().target(folio, scheme)!, bankAccountId: "bank" }) };
    assert.deepEqual(rowsOf(map(data, withBank)), rowsOf(map(unmarked, withBank)));
  });
});

describe("rows that don't add up to the closing balance", async () => {
  // The made-up statement without one of the Flexi Cap fund's purchases.
  const data: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas-mismatch.json", "utf8"));
  const flexi = data.folios[0].schemes[0];
  const anyway = { target: (folio: CasFolio, s: CasScheme) => ({ ...input().target(folio, s)!, importUnbalanced: true }) };
  const gap =
    "The rows take the unit balance from 1250 to 2798.066, but the statement's closing balance is 2892.104, 94.038 units apart: a row was probably dropped or misread.";

  test("hold back the fund's transactions, with both figures", () => {
    const mapping = map(data);
    assert.equal(mapping.transactions.length, 38);
    // Its transactions are made, to find those Wealthfolio has, but held back.
    const held = mapping.transactions.filter((t) => t.held);
    assert.equal(held.length, 25);
    assert.ok(held.every((t) => t.scheme === flexi.scheme && t.held!.length === 1 && t.held![0].scheme === flexi && t.held![0].folio === data.folios[0]));
    assert.ok(mapping.transactions.every((t) => !!t.held === (t.scheme === flexi.scheme)));
    // The removed purchase's stamp duty is left out on its own, as when the rows are imported anyway.
    assert.deepEqual(
      mapping.warnings.map((w) => [w.section, w.folio, w.rows.map((row) => row.type), w.leftOut, w.unbalanced, w.units, w.message]),
      [
        [
          flexi,
          "91234567 / 12",
          [],
          true,
          true,
          { added: "2798.066", closing: "2892.104" },
          `${gap} None of this fund's rows are imported unless you choose to import it with this difference: then check them against the PDF.`,
        ],
        [flexi, "91234567 / 12", ["STAMP_DUTY_TAX"], true, undefined, undefined, "There's no transaction on this day to add this stamp duty to."],
      ],
    );
    const outcomes = mapping.outcomes.filter((o) => o.scheme === flexi);
    assert.deepEqual([outcomes.filter((o) => o.transaction?.held).length, outcomes.filter((o) => o.leftOut?.kind === "row").length, outcomes.length], [25, 1, 26]);
  });

  test("the user can import them anyway, with a caveat", () => {
    const mapping = map(data, anyway);
    const rows = mapping.transactions.filter((t) => t.scheme === flexi.scheme);
    assert.equal(rows.length, 25);
    assert.equal(mapping.transactions.length, 38);
    assert.equal(format(rows.reduce((sum, t) => add(sum, units(t.activity)), dec(flexi.open))), flexi.close_calculated);
    assert.deepEqual(
      mapping.warnings.map((w) => [w.leftOut, w.section, w.unbalanced ?? false, w.message]),
      [
        [false, flexi, true, `${gap} Its rows are imported with this difference, as you chose: check them against the PDF, and after importing add or correct the missing rows in Wealthfolio.`],
        [true, flexi, false, "There's no transaction on this day to add this stamp duty to."],
      ],
    );
  });

  test("they add up within casparser's 0.005 units", () => {
    const purchase = tx("2024-01-10", "PURCHASE", "1000.00", "100.000", "10.0000");
    for (const [close, apart] of [["100.005", ""], ["99.995", ""], ["100.006", "0.006"], ["99.994", "0.006"]] as const) {
      const mapping = map(statement(scheme("A", [purchase], { close, close_calculated: "100.000" })));
      assert.deepEqual(mapping.transactions.map((t) => !!t.held), [!!apart], close);
      assert.deepEqual(
        mapping.warnings.map((w) => w.message.split(":")[0]),
        apart ? [`The rows take the unit balance from 0 to 100, but the statement's closing balance is ${close}, ${apart} units apart`] : [],
        close,
      );
    }
  });

  test("a fund held back still says how to correct earlier imports, and leaves out rows it can't import for their own reasons", () => {
    const purchase = tx("2024-01-10", "PURCHASE_SIP", "999.95", "99.995", "10.0000");
    const reversal = tx("2024-01-15", "REVERSAL", "-999.95", "-99.995", "10.0000");
    const orphan = tx("2024-02-15", "REVERSAL", "-300.00", "-30.000", "10.0000");
    const redemption = tx("2024-04-01", "REDEMPTION", "-500.00", "-50.000", "10.0000");
    const putBack = tx("2024-04-05", "PURCHASE", "500.00", "50.000", "10.0000");
    const gift = tx("2024-05-01", "GIFT_IN", "0", "10.000");
    const rows = [purchase, reversal, orphan, redemption, putBack, gift];
    const mapping = map(statement(scheme("A", rows, { close: "1" })), {
      alreadyImported: (activity) => activity.activityType === "BUY" || activity.activityType === "SELL",
    });
    assert.deepEqual(mapping.transactions, []);
    assert.deepEqual(
      mapping.warnings.map((w) => [w.rows.map((row) => row.date), w.leftOut, !!w.unbalanced]),
      [
        [[], true, true],
        [["2024-01-10", "2024-01-15"], true, false],
        [["2024-02-15"], true, false],
        [["2024-04-01", "2024-04-05"], true, false],
        [["2024-05-01"], true, false],
      ],
    );
    assert.match(mapping.warnings[1].message, /possible match for the purchase or its cash\. Delete saved rows only after confirming the fund/);
    assert.match(mapping.warnings[2].message, /^No matching trade was found in the statement/);
    assert.match(mapping.warnings[3].message, /Delete saved sale and cash rows only after confirming this is a reversal/);
    assert.equal(mapping.warnings[4].message, "This gift has no NAV, so its value on the day isn't known and it isn't imported.");
    assert.deepEqual(mapping.outcomes.map((o) => o.leftOut!.kind), ["reversal", "reversal", "row", "reversal", "reversal", "row"]);
  });

  test("a merger with a fund whose rows don't add up is held back whole", () => {
    const out = tx("2024-08-01", "SWITCH_OUT_MERGER", "-1000.00", "-100.000", "10.0000");
    const into = tx("2024-08-01", "SWITCH_IN_MERGER", "1000.00", "50.000", "20.0000");
    for (const [a, b, held] of [[{ close: "1" }, {}, ["A"]], [{}, { close: "1" }, ["B"]], [{ close: "1" }, { close: "1" }, ["A", "B"]]] as const) {
      const mapping = map(statement(scheme("A", [out], a), scheme("B", [into], b)));
      const [merger] = mapping.transactions;
      assert.equal(mapping.transactions.length, 1);
      assert.ok(merger.arriving);
      assert.deepEqual(merger.held!.map(({ scheme }) => scheme.scheme), held);
      assert.deepEqual(mapping.warnings.map((w) => [w.scheme, !!w.unbalanced]), held.map((name: string) => [name, true]));
      assert.deepEqual(mapping.outcomes.map((o) => o.transaction === merger), [true, true]);
    }
  });
});

test("decimals drop trailing zeros and read exponents exactly", () => {
  assert.equal(format(dec("-0.050")), "-0.05");
  assert.equal(format(dec("1.25E+3")), "1250");
  assert.equal(format(dec("-1.25e-3")), "-0.00125");
});
