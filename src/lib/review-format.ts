import { dec, div, format } from "../cas/decimal.ts";

// How the Review screen writes dates, units, amounts and the names of exchanges, and how it reads a
// purchase cost the user types.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-07-31" → "31 Jul 2026"; anything else as it is. */
export function longDate(iso: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1] ?? match[2]} ${match[1]}`;
}

/** "2026-07-31" → "31 Jul"; anything else as it is. */
export const shortDate = (iso: string) => longDate(iso).replace(/ \d{4}$/, "");

/** A statement row's movement as the statement words it: "purchase", "redemption", "cash dividend". */
export const STATEMENT_WORDS: Record<string, string> = {
  PURCHASE: "purchase", PURCHASE_SIP: "SIP purchase", REDEMPTION: "redemption", SWITCH_IN: "switch in", SWITCH_IN_MERGER: "switch in",
  SWITCH_OUT: "switch out", SWITCH_OUT_MERGER: "switch out", DIVIDEND_PAYOUT: "cash dividend", DIVIDEND_REINVEST: "reinvested dividend",
  BONUS: "bonus allotment", TRANSMISSION_IN: "transmission in", TRANSMISSION_OUT: "transmission out",
};

/** A movement's plural: "purchases", "SIP purchases", "switches in", "gifts received", "transmissions in". */
export const movements = (word: string) => {
  const [first, ...rest] = word.split(" ");
  // Only the noun before "in", "out", "received" or "given" takes the plural.
  const noun = ["switch", "gift", "transmission"].includes(first) && rest.length ? first : undefined;
  if (!noun) return `${word}s`;
  return [noun === "switch" ? "switches" : `${noun}s`, ...rest].join(" ");
};

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
/** "first" to "tenth", then "11th", "21st", "22nd", "23rd". */
export function ordinal(n: number) {
  if (ORDINALS[n - 1]) return ORDINALS[n - 1];
  const teen = Math.floor(n / 10) % 10 === 1;
  return `${n}${!teen && n % 10 === 1 ? "st" : !teen && n % 10 === 2 ? "nd" : !teen && n % 10 === 3 ? "rd" : "th"}`;
}

/** An integer's digits with Indian grouping: "102310" → "1,02,310". */
function indian(digits: string) {
  if (digits.length <= 3) return digits;
  const last = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${rest},${last}`;
}

/** A decimal string with Indian grouping and its decimals as given: "2010.400" → "2,010.400". */
export function grouped(value: string) {
  const match = /^(-?)(\d+)(\.\d+)?$/.exec(value.trim());
  if (!match) return value;
  return `${match[1]}${indian(match[2])}${match[3] ?? ""}`;
}

/** Units as the statement prints them, grouped, with at least three decimals for funds: "812.3" → "812.300". */
export function units(value: string, decimals = 3) {
  const match = /^(-?\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return value;
  const fraction = (match[2] ?? "").padEnd(decimals, "0");
  return grouped(fraction ? `${match[1]}.${fraction}` : match[1]);
}

/** What a holding's quantity counts: a fund's or NPS scheme's units, or shares or bonds. */
export type Counted = "unit" | "share" | "bond";

/** A quantity's figure: units with `units`, shares and bonds grouped as given: "1,500.000", "1,500". */
export const figure = (counted: Counted, value: string) => (counted === "unit" ? units(value) : grouped(value));

/** What a quantity counts, in a word: "units", even for 1.000 units, and "share" for 1 share. */
export const counts = (counted: Counted, value: string) => (counted === "unit" || !/^0*1(?:\.0+)?$/.test(value.trim()) ? `${counted}s` : counted);

/** A quantity and what it counts: "1,500.000 units", "1 share", "150 bonds". */
export const quantity = (counted: Counted, value: string) => `${figure(counted, value)} ${counts(counted, value)}`;

/**
 * A rupee amount, grouped and rounded to paise, with its paise only when it has any: "102310.50" →
 * "₹1,02,310.50", "40000" → "₹40,000", an average cost's "39999.9999999999" → "₹40,000".
 */
export function rupees(value: string) {
  let rounded: string;
  try {
    rounded = format(div(dec(value.trim()), dec("1"), 2));
  } catch {
    return `₹${value}`;
  }
  const [whole, paise = ""] = rounded.split(".");
  return `₹${grouped(whole)}${paise ? `.${paise.padEnd(2, "0")}` : ""}`;
}

/**
 * A purchase cost as typed: digits with Indian (1,02,310) or Western (102,310) grouping commas or
 * none, at most two decimals, and an optional ₹, more than 0. The whole input must be such an amount:
 * "40O00" is no amount, never ₹40. Returns the amount without commas or ₹, or undefined.
 */
export function parseCost(typed: string) {
  const text = typed.trim().replace(/^₹\s*/, "");
  const match = /^(\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3}|\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return undefined;
  const whole = match[1].replace(/,/g, "").replace(/^0+(?=\d)/, "");
  const amount = match[2] ? `${whole}.${match[2]}` : whole;
  return /[1-9]/.test(amount) ? amount : undefined;
}

/** What a cost box says when what's typed isn't an amount. */
export const COST_HINT = "Enter the total purchase cost using numbers, for example 40000.";

/** Indian stock exchanges by their MIC, as the Review screen names a share's listing. */
const EXCHANGES = new Map([
  ["XNSE", { short: "NSE", long: "National Stock Exchange (NSE)" }],
  ["XBOM", { short: "BSE", long: "Bombay Stock Exchange (BSE)" }],
]);

export const exchangeOf = (mic: string | null | undefined) => (mic ? EXCHANGES.get(mic) : undefined);
