// Generated checks of exact decimal math, counts and quantities in words, the names the Review
// screen shows, and the rows a detailed statement maps to, with Hegel. Each property runs 50
// made-up cases by default (PROPERTY_CASES overrides it). Expected results use digits
// and BigInt for the decimal checks.
//
// For a failing generated case, Hegel prints a shrunk example and a token. To replay it, run the
// property through the Hegel builder with the token for now, as in
//   test("…", () => new hegel.Hegel((tc) => { … }).reproduceFailure("AXic…").runSync());
// and rerun `node --test tests/hegel-properties.test.ts`. Once the bug is fixed, the replay throws
// DidNotReproduceError: put `hegel.test(…, SETTINGS)` back.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { ActivityImport, ActivityType } from "@wealthfolio/addon-sdk";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { abs, add, cmp, dec, type Dec, div, format, step, sub } from "../src/cas/decimal.ts";
import { readHoldings } from "../src/cas/holdings.ts";
import { mapStatement } from "../src/cas/mapping.ts";
import { rowsOf } from "../src/cas/plan.ts";
import { rowUnits } from "../src/cas/review.ts";
import type { CasData, CasFolio, CasScheme, CasTransaction } from "../src/cas/types.ts";
import { readableName } from "../src/lib/fund-name.ts";
import { nameNumber } from "../src/lib/name-number.ts";
import { plural } from "../src/lib/plural.ts";
import { type Counted, quantity } from "../src/lib/review-format.ts";

const cases = Number(process.env.PROPERTY_CASES ?? 50);
assert.ok(Number.isSafeInteger(cases) && cases > 0, "PROPERTY_CASES must be a positive safe integer");
const SETTINGS = { testCases: cases };
const { seed, derandomize } = hegel.resolveSettings();
console.log(`# property tests: ${cases} cases, seed ${seed ?? (derandomize ? "derived from each test's identity" : "random")}`);
const pow10 = (power: number) => 10n ** BigInt(power);
const digit = gs.integers({ minValue: 1, maxValue: 9 });

// Enough digits to keep the whole part past Number.MAX_SAFE_INTEGER with up to 12 decimals.
const WIDE = (BigInt(Number.MAX_SAFE_INTEGER) + 1n) * pow10(12);

/** Plain form of `digits × 10^power`, with unsigned zero. A nonzero coefficient must end in 1–9. */
function plainDecimal(negative: boolean, digits: bigint, power: number) {
  if (digits === 0n) return "0";
  let text = `${digits}${"0".repeat(Math.max(0, power))}`;
  if (power < 0) {
    const padded = text.padStart(1 - power, "0");
    text = `${padded.slice(0, power)}.${padded.slice(power)}`;
  }
  return negative ? `-${text}` : text;
}

/**
 * `digits × 10^power` spelled with `exponent`: the digits with `extra` zeros at their end beyond what
 * the exponent needs, and `leading` zeros at their start, with the point where it keeps the value.
 */
function spelling(negative: boolean, digits: bigint, power: number, exponent: number, { extra, leading, upper, plus }: {
  extra: number; leading: number; upper: boolean; plus: boolean;
}) {
  const zeros = Math.max(0, power - exponent) + extra;
  const places = exponent - power + zeros;
  const all = `${"0".repeat(leading)}${digits * pow10(zeros)}`.padStart(places + 1, "0");
  const mantissa = places ? `${all.slice(0, -places)}.${all.slice(-places)}` : all;
  const written = exponent ? `${upper ? "E" : "e"}${exponent > 0 && plus ? "+" : ""}${exponent}` : "";
  return `${negative ? "-" : ""}${mantissa}${written}`;
}

test("format(dec(…)) gives a decimal's plain digits from plain and scientific spellings", () =>
  hegel.test((tc) => {
    const negative = tc.draw(gs.booleans(), "negative");
    const last = BigInt(tc.draw(digit, "last"));
    const digits = 10n * tc.draw(gs.bigIntegers({ minValue: 0n, maxValue: 10n ** 6n }), "digits") + last;
    const wide = 10n * tc.draw(gs.bigIntegers({ minValue: WIDE / 10n, maxValue: 10n ** 32n }), "wide") + last;
    const power = tc.draw(gs.integers({ minValue: 1, maxValue: 12 }), "power");
    const shift = tc.draw(gs.integers({ minValue: 1, maxValue: 12 }), "shift");
    const style = {
      extra: tc.draw(gs.integers({ minValue: 0, maxValue: 3 }), "extra"),
      leading: tc.draw(gs.integers({ minValue: 0, maxValue: 3 }), "leading"),
      upper: tc.draw(gs.booleans(), "upper"),
      plus: tc.draw(gs.booleans(), "plus"),
    };
    // Include zero and a wide fraction, then move the point in the shorter number.
    for (const [coefficient, at] of [[0n, -power], [wide, -power], [digits, -power], [digits, 0], [digits, power]] satisfies [bigint, number][]) {
      const expected = plainDecimal(negative, coefficient, at);
      // Plain, with zeros at either end; with a negative exponent; and with a positive one, which
      // has to append integer zeros for a value that ends in some.
      for (const [exponent, extra] of [[0, style.extra], [-shift, style.extra], [shift, 0]] satisfies [number, number][]) {
        const spelled = spelling(negative, coefficient, at, exponent, { ...style, extra });
        assert.equal(format(dec(spelled)), expected, spelled);
      }
    }
  }, SETTINGS));

const signedDigits = gs.bigIntegers({ minValue: -(10n ** 20n), maxValue: 10n ** 20n });
const DECIMAL = gs.record({
  n: signedDigits,
  scale: gs.integers({ minValue: 0, maxValue: 6 }),
});
// Every decimal below has at most 12 decimals, so each is a whole number of 10^-12.
const atCommonScale = (a: Dec) => a.n * pow10(12 - a.scale);
const order = <T extends string | number | bigint>(x: T, y: T) => (x < y ? -1 : x > y ? 1 : 0);

test("add sums exactly in any order and grouping, and cmp and sub order decimals", () =>
  hegel.test((tc) => {
    const a = tc.draw(DECIMAL, "a");
    const more = tc.draw(gs.integers({ minValue: 1, maxValue: 6 }), "more");
    const b = { n: tc.draw(signedDigits, "b"), scale: a.scale + more };
    const c = tc.draw(DECIMAL, "c");
    // b's digits at a's scale, and a's value written with more decimals.
    const sameScale = { n: b.n, scale: a.scale };
    const twin = { n: a.n * pow10(more), scale: a.scale + more };
    for (const [x, y] of [[a, b], [a, sameScale], [a, twin]]) {
      const sum = atCommonScale(x) + atCommonScale(y);
      assert.equal(atCommonScale(add(x, y)), sum);
      assert.equal(atCommonScale(add(y, x)), sum);
    }
    const total = atCommonScale(a) + atCommonScale(b) + atCommonScale(c);
    assert.equal(atCommonScale(add(add(a, b), c)), total);
    assert.equal(atCommonScale(add(a, add(b, c))), total);

    for (const [x, y] of [[a, b], [b, a], [a, sameScale], [a, a], [a, twin], [twin, a]]) {
      const expected = order(atCommonScale(x), atCommonScale(y));
      assert.equal(cmp(x, y), expected);
      assert.equal(order(sub(x, y).n, 0n), expected);
    }
  }, SETTINGS));

test("div gives the decimals asked for, rounded half away from zero", () =>
  hegel.test((tc) => {
    const places = tc.draw(gs.integers({ minValue: 0, maxValue: 6 }), "places");
    // The quotient's size at `places` decimals, rounded toward zero, and how many more digits it has.
    const whole = tc.draw(gs.bigIntegers({ minValue: 0n, maxValue: 10n ** 12n }), "whole");
    const more = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }), "more");
    const half = 5n * pow10(more - 1);
    const gap = tc.draw(gs.bigIntegers({ minValue: 1n, maxValue: half - 1n }), "gap");
    const divisor = tc.draw(gs.bigIntegers({ minValue: 1n, maxValue: 10n ** 6n }), "divisor");
    const divisorScale = tc.draw(gs.integers({ minValue: places === 0 ? 1 : 0, maxValue: 6 }), "divisorScale");
    const lift = tc.draw(gs.integers({ minValue: 1, maxValue: places + divisorScale }), "lift");
    // Below, at and above the tie between `whole` and `whole + 1`.
    for (const [rest, rounded] of [[half - gap, whole], [half, whole + 1n], [half + gap, whole + 1n]]) {
      const size = whole * pow10(more) + rest;
      // Give the numerator more or fewer decimals than `places + divisorScale`.
      for (const shift of [-more, lift]) {
        const scale = places + divisorScale - shift;
        for (const divisorSign of [1n, -1n]) {
          const b = { n: divisorSign * divisor * pow10(more + shift), scale: divisorScale };
          for (const sign of [1n, -1n]) {
            // a / b = sign × size × 10^-(places + more)
            const a = { n: sign * size * divisorSign * divisor, scale };
            assert.deepEqual(div(a, b, places), { n: sign * rounded, scale: places }, `${a.n}e-${a.scale} / ${b.n}e-${b.scale}`);
          }
        }
      }
    }
  }, SETTINGS));

test("step(places) is 10^-places at that scale", () =>
  hegel.test((tc) => {
    const places = tc.draw(gs.integers({ minValue: 1, maxValue: 40 }), "places");
    for (const scale of [0, places]) {
      const increment = step(scale);
      assert.deepEqual(increment, { n: 1n, scale });
      assert.equal(format(increment), scale ? `0.${"0".repeat(scale - 1)}1` : "1");
    }
  }, SETTINGS));

// One to three lower-case words.
const WORDS = gs
  .arrays(gs.text({ alphabet: "abcdefghijklmnopqrstuvwxyz", minSize: 1, maxSize: 8 }), { minSize: 1, maxSize: 3 })
  .map((words) => words.join(" "));

test("plural gives the count and its noun, singular only for one", () =>
  hegel.test((tc) => {
    const noun = tc.draw(WORDS, "noun");
    // A noun given its own plural, like "bank entries" for "bank entry".
    const stem = tc.draw(WORDS, "stem");
    const many = tc.draw(gs.integers({ minValue: 2, maxValue: 1_000_000_000 }), "many");
    for (const count of [0, 1, many]) {
      assert.equal(plural(count, noun), `${count} ${count === 1 ? noun : `${noun}s`}`);
      assert.equal(plural(count, `${stem}y`, `${stem}ies`), `${count} ${count === 1 ? `${stem}y` : `${stem}ies`}`);
    }
  }, SETTINGS));

test("a quantity ends in units, or in a share or bond only for exactly one", () =>
  hegel.test((tc) => {
    const other = tc.draw(gs.bigIntegers({ minValue: 2n, maxValue: 10n ** 12n }), "other");
    // A fraction with a digit other than 0 in it.
    const fraction = tc.draw(gs.text({ alphabet: "0123456789", maxSize: 6 }), "fraction") + tc.draw(digit, "last");
    const leading = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }), "leading");
    const trailing = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }), "trailing");
    const tiny = tc.draw(gs.integers({ minValue: 17, maxValue: 30 }), "tiny");
    const spell = (whole: bigint, digits: string) =>
      `${"0".repeat(leading)}${whole}${digits || trailing ? `.${digits}${"0".repeat(trailing)}` : ""}`;
    // Values just above and below 1 that JavaScript reads as 1.
    const nearOne = ["1.00000000000000001", spell(0n, "9".repeat(tiny))];
    for (const value of nearOne) assert.equal(Number(value), 1, value);
    const values: [string, boolean][] = [0n, 1n, other].flatMap((whole) => [[spell(whole, ""), whole === 1n], [spell(whole, fraction), false]]);
    for (const [value, one] of [...values, ...nearOne.map((value) => [value, false] satisfies [string, boolean])]) {
      for (const counted of ["unit", "share", "bond"] satisfies Counted[]) {
        const words = quantity(counted, value);
        const noun = counted === "unit" ? "units" : one ? counted : `${counted}s`;
        assert.equal(words.slice(words.lastIndexOf(" ") + 1), noun, words);
      }
    }
  }, SETTINGS));

// Words leave whitespace and controls to the generated gaps and padding.
const WORD = gs.text({ minSize: 1, maxSize: 8, excludeCategories: ["C", "Z"] });
// What can come between a printed name's words: spaces, ASCII controls and DEL.
const CONTROLS = gs.text({
  alphabet: ` ${Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join("")}\x7f`,
  minSize: 1,
  maxSize: 4,
});

test("readableName cleans runs of spaces and controls out of a name, and keeps a clean one", () =>
  hegel.test((tc) => {
    const words = tc.draw(gs.arrays(WORD, { minSize: 3, maxSize: 6 }), "words");
    // DEL alone, a space and NUL, then generated runs.
    const gaps = ["\x7f", " \0", ...words.slice(3).map(() => tc.draw(CONTROLS, "between"))];
    const start = tc.draw(CONTROLS, "start");
    const end = tc.draw(CONTROLS, "end");
    const printed = `${start}${words.map((word, i) => (i ? `${gaps[i - 1]}${word}` : word)).join("")}${end}`;
    const clean = readableName(printed);
    assert.equal(clean, words.join(" "), JSON.stringify(printed));
    assert.equal(readableName(clean), clean);
  }, SETTINGS));

// Examples of whitespace matched by JavaScript's \s.
const SPACES = " \t\n\v\f\r\u00a0\u2003\u2028\u3000\ufeff";
const gaps = (minSize: number) => gs.text({ alphabet: SPACES, minSize, maxSize: 3 });

test("nameNumber numbers each name that repeats with whitespace collapsed, by its row", () =>
  hegel.test((tc) => {
    const noun = tc.draw(WORDS, "noun");
    const names = tc.draw(gs.arrays(gs.arrays(WORD, { minSize: 1, maxSize: 3 }), { minSize: 2, maxSize: 4 }), "names");
    // The first name repeats and the last one doesn't, in rows in any order.
    const copies = names.map((_, i) =>
      i === names.length - 1 ? 1 : tc.draw(gs.integers({ minValue: i ? 1 : 2, maxValue: 3 }), "copies"));
    const rows = tc.draw(gs.permutations(copies.flatMap((count, i) => Array(count).fill(i))), "rows");
    const cleanRow = rows.indexOf(0);
    const items = rows.map((i, row) => {
      const words = [`${i + 1}`, ...names[i]];
      if (row === cleanRow) return { name: words.join(" ") };
      const start = tc.draw(gaps(1), "start");
      const between = tc.draw(gaps(2), "between");
      const end = tc.draw(gaps(1), "end");
      return { name: `${start}${words.join(between)}${end}` };
    });
    rows.forEach((i, row) => {
      assert.equal(nameNumber(items, row, noun), copies[i] > 1 ? `, ${noun} ${row + 1}` : "", JSON.stringify(items));
    });
  }, SETTINGS));

const DETAILED: CasData = JSON.parse(await readFile("tests/fixtures/made-up-cas.json", "utf8"));
const SUMMARY: CasData = JSON.parse(await readFile("tests/fixtures/made-up-sequence-summary.json", "utf8"));
// The made-up statement's first fund in each of its first two folios, both with an ISIN.
const FUNDS = DETAILED.folios.slice(0, 2).map(({ schemes: [scheme], ...folio }) => ({ folio, scheme }));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NO_UNITS = { n: 0n, scale: 3 };

/** `2025-03-31` as casparser prints a statement's period: `31-Mar-2025`. */
const statementDate = (day: string) => `${day.slice(8)}-${MONTHS[Number(day.slice(5, 7)) - 1]}-${day.slice(0, 4)}`;
/** The day `days` after `day`, both like `2025-03-31`. */
const dayAfter = (day: string, days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);

/** A decimal with all of its decimals, as a statement prints it: `-12.500`. Its scale is at least 1. */
function printed({ n, scale }: Dec) {
  const digits = (n < 0n ? -n : n).toString().padStart(scale + 1, "0");
  return `${n < 0n ? "-" : ""}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

const FOLIO_MIN = 10_000_000;
const FOLIO_MAX = 999_999_999;
const PURCHASE_CHOICES = 10_000 * 999;

// Draw from one fewer integer and skip the excluded value without rejecting the draw.
function drawOther(tc: hegel.TestCase, minValue: number, maxValue: number, excluded: number, label: string) {
  const n = tc.draw(gs.integers({ minValue, maxValue: maxValue - 1 }), label);
  return n < excluded ? n : n + 1;
}

// Ranks 1, 2, … map to 1, …, 999, 1001, …, skipping whole units.
const fractionalThousandths = (rank: number) => rank + Math.floor((rank - 1) / 999);
// A NAV with four decimals, from 1 to 1,000.
const NAV = gs.integers({ minValue: 10_000, maxValue: 10_000_000 }).map((n) => ({ n: BigInt(n), scale: 4 }));

// Compute the fixture and expected amounts independently of the mapper's multiplication.
const valueAt = (units: Dec, nav: Dec): Dec => ({ n: units.n * nav.n, scale: units.scale + nav.scale });

type LedgerRow = { date: string; units: Dec; nav: Dec };
type LedgerFund = { folio: Omit<CasFolio, "schemes">; scheme: CasScheme; rows: LedgerRow[]; lastNav: Dec };

/**
 * The rows of a made-up detailed CAMS statement: two folios with distinct numbers and one fund each,
 * starting at zero units. On one day each fund has purchases at that day's NAV, two with different
 * units in the first; on the next day the first fund, and maybe the second, redeems part of its
 * units. All purchases precede redemptions. There are no charges, reversals, or equal rows to
 * make matching or IDs depend on row order.
 */
function drawLedger(tc: hegel.TestCase) {
  const day = dayAfter("2020-01-01", tc.draw(gs.integers({ minValue: 0, maxValue: 3650 }), "day"));
  const next = dayAfter(day, 1);
  const number = tc.draw(gs.integers({ minValue: FOLIO_MIN, maxValue: FOLIO_MAX }), "folio");
  const numbers = [number, drawOther(tc, FOLIO_MIN, FOLIO_MAX, number, "other folio")];
  const funds = FUNDS.map(({ folio, scheme }, i) => {
    const first = tc.draw(gs.integers({ minValue: 1, maxValue: PURCHASE_CHOICES }), "units");
    const ranks = i ? [first] : [first, drawOther(tc, 1, PURCHASE_CHOICES, first, "other units")];
    const nav = tc.draw(NAV, "nav");
    // Purchase from 1.001 to 10,000.999 units, with a nonzero fraction.
    const rows: LedgerRow[] = ranks.map((rank) => ({ date: day, units: { n: BigInt(1000 + fractionalThousandths(rank)), scale: 3 }, nav }));
    if (!i || tc.draw(gs.booleans(), "redeems")) {
      // Leave at least one thousandth held, and skip each whole unit below that limit.
      const limit = Number(rows.reduce((held, { units }) => held + units.n, 0n)) - 1;
      const rank = tc.draw(gs.integers({ minValue: 1, maxValue: limit - Math.floor(limit / 1000) }), "sold");
      rows.push({ date: next, units: { n: -BigInt(fractionalThousandths(rank)), scale: 3 }, nav: tc.draw(NAV, "next nav") });
    }
    return { folio: { ...folio, folio: String(numbers[i]) }, scheme, rows, lastNav: rows.at(-1)!.nav };
  });
  const from = dayAfter(day, -tc.draw(gs.integers({ minValue: 0, maxValue: 31 }), "days before"));
  const to = dayAfter(next, tc.draw(gs.integers({ minValue: 0, maxValue: 31 }), "days after"));
  return { day, next, from, to, funds };
}

/**
 * The detailed statement from `from` to `to` of each fund's rows, in their order, with running
 * balances from its folio's units in `opening`, or zero, and its last NAV for its valuation.
 */
function detailed(funds: LedgerFund[], from: string, to: string, opening: ReadonlyMap<string, Dec> = new Map()): CasData {
  return {
    ...DETAILED,
    statement_period: { from: statementDate(from), to: statementDate(to) },
    folios: funds.map(({ folio, scheme, rows, lastNav }) => {
      const open = opening.get(folio.folio) ?? NO_UNITS;
      let balance = open;
      const transactions: CasTransaction[] = rows.map((row) => {
        balance = add(balance, row.units);
        const bought = row.units.n > 0n;
        return {
          date: row.date,
          description: bought ? "Purchase" : "Redemption",
          amount: printed(valueAt(row.units, row.nav)),
          units: printed(row.units),
          nav: printed(row.nav),
          balance: printed(balance),
          type: bought ? "PURCHASE" : "REDEMPTION",
          dividend_rate: null,
          gift_folio: null,
        };
      });
      const close = printed(balance);
      const last = rows.at(-1)?.nav ?? lastNav;
      const valuation = { date: to, nav: printed(last), cost: null, value: printed(valueAt(balance, last)) };
      return { ...folio, schemes: [{ ...scheme, open: printed(open), close, close_calculated: close, valuation, transactions }] };
    }),
  };
}

/** A summary statement on `data`'s closing date, shaped like the made-up one, with each fund's closing units and valuation. */
function summaryOf(data: CasData): CasData {
  const { schemes: [shape], ...folioShape } = SUMMARY.folios[0];
  const { to } = data.statement_period;
  return {
    ...SUMMARY,
    investor_info: data.investor_info,
    statement_period: { from: to, to },
    folios: data.folios.map(({ folio, amc, schemes }) => ({
      ...folioShape,
      folio,
      amc,
      schemes: schemes.map(({ scheme, rta_code, rta, isin, close, valuation }) =>
        ({ ...shape, scheme, rta_code, rta, isin, open: close, close, close_calculated: close, valuation })),
    })),
  };
}

const accountOf = (folio: string) => `account-${folio}`;

/** The rows `mapStatement` sends to the import: each folio in its own account, its fund's ISIN as the asset, no bank account. */
const mappedRows = (data: CasData, openingCovered = false) =>
  rowsOf(mapStatement(data, {
    target: (folio, scheme) => ({
      accountId: accountOf(folio.folio),
      asset: { symbol: scheme.isin!, quoteCcy: "INR", instrumentType: "MUTUALFUND" },
      openingCovered,
    }),
    alreadyImported: () => false,
  }));

/** Put projected rows and holdings in a fixed order. */
const sorted = <T>(items: T[]) => items.map((item) => [JSON.stringify(item), item] satisfies [string, T]).sort(([a], [b]) => order(a, b)).map(([, item]) => item);
/** Compare full rows in ID order, leaving out the line numbers. */
const unordered = (rows: ActivityImport[]) => rows.map(({ lineNumber: _, ...row }) => row)
  .sort((a, b) => order(a.sourceRecordId!, b.sourceRecordId!));

function assertIds(rows: ActivityImport[]) {
  const ids = rows.map((row) => row.sourceRecordId);
  for (const id of ids) assert.ok(typeof id === "string" && id !== "", `row ID ${JSON.stringify(id)}`);
  assert.equal(new Set(ids).size, ids.length, "Two rows have the same ID");
}

const TRADES = new Set<ActivityType>(["BUY", "SELL"]);

/**
 * Exactly one BUY and DEPOSIT for each purchase and one SELL and WITHDRAWAL for each redemption, in
 * its folio's account on its day for its amount, the trade with its fund and units; and present,
 * distinct row IDs.
 */
function assertRows(rows: ActivityImport[], funds: LedgerFund[]) {
  const expected = funds.flatMap(({ folio, scheme, rows: ledger }) =>
    ledger.flatMap(({ date, units, nav }) => {
      const bought = units.n > 0n;
      const cash = { activityType: bought ? "DEPOSIT" : "WITHDRAWAL", accountId: accountOf(folio.folio), date, amount: format(abs(valueAt(units, nav))) };
      return [{ ...cash, activityType: bought ? "BUY" : "SELL", symbol: scheme.isin, quantity: format(abs(units)) }, cash];
    }));
  const actual = rows.map(({ activityType, accountId, date, amount, symbol, quantity }) => ({
    activityType,
    accountId,
    date,
    amount: format(dec(String(amount))),
    ...(TRADES.has(activityType) && { symbol, quantity: format(dec(String(quantity))) }),
  }));
  assert.deepEqual(sorted(actual), sorted(expected));
  assertIds(rows);
}

test("mapStatement maps the same rows with the folios, or a fund's purchases on a day, in another order", () =>
  hegel.test((tc) => {
    const { funds, from, to } = drawLedger(tc);
    const rows = mappedRows(detailed(funds, from, to));
    assertRows(rows, funds);
    const [first, ...others] = funds;
    const [a, b, ...later] = first.rows;
    for (const variant of [[...funds].reverse(), [{ ...first, rows: [b, a, ...later] }, ...others]]) {
      const reordered = mappedRows(detailed(variant, from, to));
      assertRows(reordered, variant);
      assert.deepEqual(unordered(reordered), unordered(rows));
    }
  }, SETTINGS));

test("mapStatement maps a statement split between its two days to the whole statement's rows", () =>
  hegel.test((tc) => {
    const { day, next, from, to, funds } = drawLedger(tc);
    const whole = mappedRows(detailed(funds, from, to));
    assertRows(whole, funds);
    const before = funds.map((fund) => ({ ...fund, rows: fund.rows.filter((row) => row.date === day) }));
    const after = funds.map((fund) => ({ ...fund, rows: fund.rows.filter((row) => row.date === next) }));
    const first = detailed(before, from, day);
    // The second part opens with the first's closing units, which Wealthfolio has once the first is imported.
    const opening = new Map(first.folios.map(({ folio, schemes: [scheme] }) => [folio, dec(scheme.close)]));
    const parts = [mappedRows(first), mappedRows(detailed(after, next, to, opening), true)];
    assertRows(parts[0], before);
    assertRows(parts[1], after);
    const combined = parts.flat();
    assertIds(combined);
    assert.deepEqual(unordered(combined), unordered(whole));
  }, SETTINGS));

test("a summary on the same closing date holds, in each folio and fund, the units the detailed rows add up to", () =>
  hegel.test((tc) => {
    const { funds, from, to } = drawLedger(tc);
    const data = detailed(funds, from, to);
    const net = new Map<string, Dec>();
    for (const row of mappedRows(data)) {
      const units = rowUnits(row);
      if (!units) continue;
      const key = JSON.stringify([row.metadata!.folio, row.symbol]);
      net.set(key, add(net.get(key) ?? NO_UNITS, units));
    }
    const expected = [...net].map(([key, units]) => [...JSON.parse(key), format(units)]);
    const holdings = readHoldings(summaryOf(data));
    assert.equal(holdings.date, to);
    // A summary folio's source ID is `folio|<number>|amc:<fund house>`.
    const held = holdings.sources.flatMap((source) =>
      source.holdings.map(({ isin, units }) => [source.id.split("|")[1], isin, format(dec(units))]));
    assert.deepEqual(sorted(held), sorted(expected));
  }, SETTINGS));
