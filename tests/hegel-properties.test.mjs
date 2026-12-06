// Generated checks of exact decimal math, counts and quantities in words, and the names the Review
// screen shows, with Hegel. Each property runs 50 made-up cases of bounded size. The expected
// results come from the generated inputs, using digits and BigInt for the decimal checks.
//
// For a failing generated case, Hegel prints a shrunk example and a token. To replay it, run the
// property through the Hegel builder with the token for now, as in
//   test("…", () => new hegel.Hegel((tc) => { … }).reproduceFailure("AXic…").runSync());
// and rerun `node --test tests/hegel-properties.test.mjs`. Once the bug is fixed, the replay throws
// DidNotReproduceError: put `hegel.test(…, SETTINGS)` back.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { add, cmp, dec, div, format, step, sub } from "../src/cas/decimal.ts";
import { readableName } from "../src/lib/fund-name.ts";
import { nameNumber } from "../src/lib/name-number.ts";
import { plural } from "../src/lib/plural.ts";
import { quantity } from "../src/lib/review-format.ts";

const SETTINGS = { testCases: 50 };
const pow10 = (power) => 10n ** BigInt(power);
const digit = gs.integers({ minValue: 1, maxValue: 9 });

// Enough digits to keep the whole part past Number.MAX_SAFE_INTEGER with up to 12 decimals.
const WIDE = (BigInt(Number.MAX_SAFE_INTEGER) + 1n) * pow10(12);

/** Plain form of `digits × 10^power`, with unsigned zero. A nonzero coefficient must end in 1–9. */
function plainDecimal(negative, digits, power) {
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
function spelling(negative, digits, power, exponent, { extra, leading, upper, plus }) {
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
    for (const [coefficient, at] of [[0n, -power], [wide, -power], [digits, -power], [digits, 0], [digits, power]]) {
      const expected = plainDecimal(negative, coefficient, at);
      // Plain, with zeros at either end; with a negative exponent; and with a positive one, which
      // has to append integer zeros for a value that ends in some.
      for (const [exponent, extra] of [[0, style.extra], [-shift, style.extra], [shift, 0]]) {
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
const atCommonScale = (a) => a.n * pow10(12 - a.scale);
const order = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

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
    const spell = (whole, digits) =>
      `${"0".repeat(leading)}${whole}${digits || trailing ? `.${digits}${"0".repeat(trailing)}` : ""}`;
    // Values just above and below 1 that JavaScript reads as 1.
    const nearOne = ["1.00000000000000001", spell(0n, "9".repeat(tiny))];
    for (const value of nearOne) assert.equal(Number(value), 1, value);
    const values = [0n, 1n, other].flatMap((whole) => [[spell(whole, ""), whole === 1n], [spell(whole, fraction), false]]);
    for (const [value, one] of [...values, ...nearOne.map((value) => [value, false])]) {
      for (const counted of ["unit", "share", "bond"]) {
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
const gaps = (minSize) => gs.text({ alphabet: SPACES, minSize, maxSize: 3 });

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
