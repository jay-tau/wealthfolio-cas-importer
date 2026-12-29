// What scripts/check-private.ts counts on the made-up statements, every other count zero. The
// figures match the parse, mapping and holdings tests: made-up-cas-mismatch's one balance warning,
// its Flexi Cap fund's 25 held transactions and the stamp duty left out on its own, the summary's
// six funds, made-up-cdsl-dropped's two recovered funds and one inferred-ISIN warning, and
// made-up-cdsl-unresolved's two unidentified funds and resulting account gap. None breaks an import rule:
// every rules.* count is zero, made-up-cas-mismatch's included, as its unbalanced fund's
// transactions are held and none of their rows is offered.
import { COUNT_KEYS } from "../scripts/check-private.ts";

const counts = (nonzero: Record<string, number>) => Object.fromEntries(COUNT_KEYS.map((key) => [key, nonzero[key] ?? 0]));

export const EXPECTED = {
  "made-up-cas-mismatch": counts({
    "warnings.balance": 1,
    folios: 2,
    schemes: 7,
    transactionRows: 77,
    schemesWithinTolerance: 6,
    schemesOutsideTolerance: 1,
    "rows.BUY": 5,
    "rows.SELL": 2,
    "rows.DIVIDEND": 6,
    "rows.DEPOSIT": 5,
    "rows.WITHDRAWAL": 5,
    heldTransactions: 25,
    "leftOut.row": 1,
  }),
  "made-up-cas": counts({
    folios: 2,
    schemes: 7,
    transactionRows: 78,
    schemesWithinTolerance: 7,
    "rows.BUY": 29,
    "rows.SELL": 4,
    "rows.DIVIDEND": 6,
    "rows.DEPOSIT": 29,
    "rows.WITHDRAWAL": 7,
  }),
  "made-up-summary-cams": counts({ "holdings.fund": 6 }),
  "made-up-cdsl-dropped": counts({ "warnings.other": 1, "holdings.fund": 10, "holdings.share": 4, "holdings.nps": 3, holdingsLeftOut: 1 }),
  "made-up-cdsl-unresolved": counts({ "warnings.skipped": 2, "warnings.account": 1, "holdings.fund": 8, "holdings.share": 4, "holdings.nps": 3, holdingsLeftOut: 1, accountGaps: 1 }),
};
