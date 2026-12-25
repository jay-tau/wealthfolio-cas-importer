// Checks casparser's JSON before the add-on reads it: the fields that transaction mapping, holdings
// and the Review screens read, with the types and nulls in types.ts, so a malformed reply stops at
// the read error instead of partway through preparing the statement. Other fields pass unchecked.

import { boundedDecimal as decimal } from "./decimal.ts";
import { statementDay } from "./plan.ts";
import { type Statement, TRANSACTION_TYPES } from "./types.ts";

type Check = (value: unknown) => boolean;

const string: Check = (value) => typeof value === "string";
const absent: Check = (value) => value === undefined;
const oneOf = (...values: unknown[]): Check => (value) => values.includes(value);
const orNull = (check: Check): Check => (value) => value === null || check(value);
const list = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);
const shape = (fields: Record<string, Check>): Check => {
  const entries = Object.entries(fields);
  return (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    entries.every(([key, check]) => check((value as Record<string, unknown>)[key]));
};

/** A real calendar day written `YYYY-MM-DD`. */
const day: Check = (value) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value).toJSON()?.slice(0, 10) === value;

// A CAMS or KFintech statement has folios, and `isDepository` takes any reply with accounts for an
// NSDL or CDSL one, which has no `cas_type`.
const registrar = { file_type: oneOf("CAMS", "KFINTECH"), accounts: absent };
const unknownType = shape({ ...registrar, cas_type: oneOf("UNKNOWN") });
const common = {
  // Read by `statementDay` once the rest checks out: see `readablePeriod`.
  statement_period: shape({ from: string, to: string }),
  investor_info: shape({ name: string, email: string }),
  parse_warnings: list(string),
};
const scheme = { scheme: string, isin: orNull(string), rta: string, rta_code: string, close: decimal };

const detailed = shape({
  ...registrar,
  cas_type: oneOf("DETAILED"),
  ...common,
  folios: list(shape({
    folio: string,
    amc: string,
    name: orNull(string),
    PAN: orNull(string),
    schemes: list(shape({
      ...scheme,
      open: decimal,
      close_calculated: decimal,
      transactions: list(shape({
        date: day,
        description: string,
        type: oneOf(...TRANSACTION_TYPES),
        amount: orNull(decimal),
        units: orNull(decimal),
        nav: orNull(decimal),
        nav_derived: oneOf(undefined, false, true),
        balance: orNull(decimal),
        dividend_rate: orNull(decimal),
        gift_folio: orNull(string),
      })),
    })),
  })),
});

const summary = shape({
  ...registrar,
  cas_type: oneOf("SUMMARY"),
  ...common,
  folios: list(shape({
    folio: string,
    amc: string,
    schemes: list(shape({ ...scheme, valuation: shape({ nav: decimal, value: decimal, cost: orNull(decimal) }) })),
  })),
});

const named = { name: orNull(string), isin: string };
const depository = shape({
  file_type: oneOf("NSDL", "CDSL"),
  cas_type: absent,
  ...common,
  // An account's `balance` is left to `accountGap`, which skips its check when it can't read it.
  accounts: list(shape({
    name: string,
    type: string,
    dp_id: orNull(string),
    client_id: orNull(string),
    owners: list(shape({ PAN: string })),
    equities: list(shape({ ...named, num_shares: decimal, price: decimal, value: decimal })),
    mutual_funds: list(shape({
      ...named,
      folio: orNull(string),
      balance: decimal,
      nav: decimal,
      value: decimal,
      avg_cost: orNull(decimal),
      total_cost: orNull(decimal),
    })),
    bonds: list(shape({
      ...named,
      num_bonds: decimal,
      value: decimal,
      market_price: orNull(decimal),
      face_value: orNull(decimal),
      coupon_rate: orNull(decimal),
      coupon_frequency: orNull(string),
      // Kept as printed: `assetDetails` reads the date when it can.
      maturity_date: orNull(string),
    })),
  })),
  nps: orNull(shape({
    pran: orNull(string),
    schemes: list(shape({
      scheme: string,
      fund_manager: orNull(string),
      tier: orNull(string),
      asset_class: orNull(string),
      units: decimal,
      nav: decimal,
      value: decimal,
    })),
  })),
});

/** A CAMS or KFintech statement that casparser couldn't tell as detailed or a summary. */
export const undetermined = (data: unknown): data is { file_type: "CAMS" | "KFINTECH" } =>
  unknownType(data);

export const isStatement = (data: unknown): data is Statement => detailed(data) || summary(data) || depository(data);

/** Whether `statementDay` reads both ends of the statement's period as real days. */
export function readablePeriod({ statement_period: { from, to } }: Statement) {
  try {
    return day(statementDay(from)) && day(statementDay(to));
  } catch {
    return false;
  }
}
