// casparser's warnings on the Review screen, read from their text and shown in plain words.
// Unknown warnings are kept to copy and report.
// Made-up funds and numbers.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CasData, CasFolio, CasScheme, CasTransaction } from "../src/cas/types.ts";
import { fundKey } from "../src/lib/choices.ts";
import { type ParseWarning, readWarning, type WarningContext, type WarningLine, warningLines } from "../src/lib/parse-warnings.ts";

const MISREAD = "; a transaction row may be missing or mis-parsed";
const balance = (label: string, date: string, type: string, computed: string, printed: string, delta: string) =>
  `${label}: unit-balance discontinuity at ${date} (${type}) — computed ${computed} but statement printed ${printed} (Δ=${delta})${MISREAD}`;
const closing = (label: string, computed: string, printed: string, delta: string) => `${label}: closing unit balance mismatch — computed ${computed} but statement printed ${printed} (Δ=${delta})${MISREAD}`;
const onPage = (page: number, text: string) =>
  `unparseable scheme header region before 'Opening Unit Balance' on page ${page}; the scheme and its transactions were skipped: ${text}`;
const discarded = (where: string, text: string) =>
  `scheme header region discarded at ${where} without an 'Opening Unit Balance' anchor; its scheme and transactions were skipped: ${text}`;
const inferred = (isin: string) => `MF holdings ${isin}: no closing nav/value pair; inferred from max tail`;
const account = (type: string, name: string, read: string, printed: string) => `${type} (${name}): parsed holdings value ${read} does not match statement balance ${printed}`;

const FLEXI = "'Fictiva Flexi Cap Fund - Direct Plan - Growth' [FFCDG]";
const flexiGap = balance(FLEXI, "2023-10-10", "TransactionType.PURCHASE_SIP", "1831.591", "1925.629", "-94.038");

// The fake schemes and statements omit fields the warnings never read.
type StatementFixture = { folios: (Pick<CasFolio, "schemes"> & Partial<Pick<CasFolio, "folio">>)[] };
type ContextFixture = Omit<Partial<WarningContext>, "statement"> & { statement: StatementFixture };
const scheme = (name: string, code: string, isin: string, close: string, calculated = close): CasScheme => (({
  scheme: name, rta_code: code, rta: "CAMS", isin, open: "0", close, close_calculated: calculated, transactions: [],
} satisfies Partial<CasScheme>) as unknown as CasScheme);
const flexi = scheme("Fictiva Flexi Cap Fund - Direct Plan - Growth", "FFCDG", "INFZ90K01FC8", "2892.104", "2798.066");
const liquid = scheme("Fictiva Liquid Fund - Direct Plan - Growth", "FLQDG", "INFZ90K01LQ6", "8.053");
const statement = ({ folios: [{ folio: "91234567 / 12", schemes: [flexi, liquid] }] } satisfies StatementFixture) as unknown as CasData;
/** The Review screen's names, as a detailed one shortens them, for the funds it lists. */
const listed = new Map([[fundKey(flexi), "Fictiva Flexi Cap Fund"], [fundKey(liquid), "Fictiva Liquid Fund"]]);
const nameOf = (key: string) => listed.get(key);
const lines = (warnings: readonly string[], context: Partial<WarningContext> = {}) => warningLines(warnings, { statement, nameOf, ...context }).map((l) => (l.message === undefined ? l.text : l));

test("reads casparser's balance, unread scheme, value and account warnings", () => {
  assert.deepEqual(readWarning(flexiGap), {
    kind: "balance",
    scheme: { name: "Fictiva Flexi Cap Fund - Direct Plan - Growth", code: "FFCDG" },
    date: "2023-10-10",
    type: "TransactionType.PURCHASE_SIP",
    computed: "1831.591",
    printed: "1925.629",
  });
  assert.deepEqual(readWarning(closing(FLEXI, "2798.066", "2892.104", "-94.038")), {
    kind: "closing",
    scheme: { name: "Fictiva Flexi Cap Fund - Direct Plan - Growth", code: "FFCDG" },
    computed: "2798.066",
    printed: "2892.104",
  });
  assert.deepEqual(readWarning(onPage(3, "'FFXDG-Fictiva X Fund / Registrar : CAMS'")), { kind: "skipped", page: "3", text: "FFXDG-Fictiva X Fund / Registrar : CAMS" });
  assert.deepEqual(readWarning(discarded("folio boundary", "'FFXDG-Fictiva X Fund'")), { kind: "skipped", where: "folio boundary", text: "FFXDG-Fictiva X Fund" });
  assert.deepEqual(readWarning(inferred("INFZ90K01BA1")), { kind: "value", isin: "INFZ90K01BA1" });
  const mismatch = account("CDSL Demat Account", "FICTIVA (INDIA) SECURITIES LIMITED", "0", "546150.95");
  assert.deepEqual(readWarning(mismatch), { kind: "account", text: mismatch });
  // casparser quotes names and printed text as Python's repr does: a control character is an escape,
  // and a name with a single quote is in double quotes, unless it has a double quote too.
  const quoted = [
    [String.raw`'Fictiva\x02 Flexi Cap Fund\x7f'`, "Fictiva\u0002 Flexi Cap Fund\u007f"],
    [`"Fictiva Investor's Fund"`, "Fictiva Investor's Fund"],
    [String.raw`'Fictiva\'s "Fund"'`, `Fictiva's "Fund"`],
    [String.raw`'Back\\slash\tTab\nLine\rReturn\u2028\U000e0001'`, "Back\\slash\tTab\nLine\rReturn\u2028\u{e0001}"],
  ];
  for (const [repr, name] of quoted) {
    assert.deepEqual((readWarning(closing(`${repr} [FX]`, "1", "2", "-1")) as Extract<ParseWarning, { kind: "closing" }>).scheme, { name, code: "FX" }, repr);
    assert.equal((readWarning(onPage(1, repr)) as Extract<ParseWarning, { kind: "skipped" }>).text, name, repr);
  }
  // An older Python formats the row type as its value.
  assert.equal((readWarning(balance(FLEXI, "2023-10-10", "PURCHASE_SIP", "1", "2", "-1")) as Extract<ParseWarning, { kind: "balance" }>).type, "PURCHASE_SIP");
  // Text that's any different, as a later casparser may write, isn't read as one of these.
  for (const text of [
    flexiGap.replace("mis-parsed", "misparsed"),
    inferred("X").replace("max tail", "the tail"),
    "Fictiva [FFCDG]: closing unit balance mismatch",
    ...[flexiGap, closing(FLEXI, "1", "2", "-1"), onPage(1, "'Fictiva Fund'"), discarded("folio boundary", "'Fictiva Fund'"), inferred("INFZ90K01BA1")]
      .map((text) => `${text}\n`),
  ]) {
    assert.deepEqual(readWarning(text), { kind: "other", text });
  }
});

test("explains when a CDSL holding has an inferred ISIN or was left out", () => {
  const resolved = "CDSL MF holding with scheme code TN-1 printed no ISIN; inferred INFZ91T01SD8 from the scheme code and name";
  const omitted = "CDSL MF holding with scheme code TCBRP printed no ISIN and could not be identified; left out";
  assert.deepEqual(readWarning(resolved), { kind: "isin", code: "TN-1", isin: "INFZ91T01SD8" });
  assert.deepEqual(readWarning(omitted), { kind: "isin", code: "TCBRP", isin: undefined });
  assert.deepEqual(lines([resolved, omitted, omitted], { checksAccounts: true }), [
    "The CDSL holding with scheme code TN-1 has no ISIN printed in the holdings table. We inferred INFZ91T01SD8 from the scheme code and name. Check this ISIN before saving.",
    "2 CDSL holdings with scheme code TCBRP have no ISIN printed in the holdings table. We couldn't identify these holdings, so they were left out.",
  ]);
  assert.deepEqual(lines([omitted]), [
    "The CDSL holding with scheme code TCBRP has no ISIN printed in the holdings table. We couldn't identify the fund, so it was left out.",
  ]);
  for (const text of [`${omitted}\n`, resolved.replace("INFZ91T01SD8", "X")]) {
    assert.deepEqual(readWarning(text), { kind: "other", text });
  }
});

test("reads cas_parse.py's warnings about joined and clipped summary amounts", () => {
  const named = "summary Cost 11,00,000.00 (printed as 1 + 1,00,000.00) may be two numbers; line ISIN INFZ90K01LQ6, folio 91234567 / 12, scheme code FLQDG";
  const unnamed = "summary MarketValue 12,34,56,789.01 (printed as 1 + 2,34,56,789.01) may be two numbers; line ISIN none, folio 91234567, scheme code 117 IOD1G";
  const whole = "summary Cost 1 (drawn in the scheme name's text) may be part of the name; line ISIN none, folio 91234567, scheme code FFMP1";
  const clipped = "summary Cost 2,34,567.00 (following 1) may be missing leading digits; line ISIN INFZ90K01LQ6, folio 91234567 / 12, scheme code FLQDG";
  assert.deepEqual(readWarning(named), { kind: "joined", field: "Cost", amount: "11,00,000.00", parts: ["1", "1,00,000.00"], isin: "INFZ90K01LQ6", folio: "91234567 / 12", code: "FLQDG" });
  assert.deepEqual(readWarning(unnamed), { kind: "joined", field: "MarketValue", amount: "12,34,56,789.01", parts: ["1", "2,34,56,789.01"], isin: "", folio: "91234567", code: "117 IOD1G" });
  assert.deepEqual(readWarning(whole), { kind: "joined", field: "Cost", amount: "1", parts: [], isin: "", folio: "91234567", code: "FFMP1" });
  assert.deepEqual(readWarning(clipped), { kind: "joined", field: "Cost", amount: "2,34,567.00", parts: [], prefix: "1", isin: "INFZ90K01LQ6", folio: "91234567 / 12", code: "FLQDG" });
  assert.equal((readWarning(whole.replace("FFMP1", "")) as Extract<ParseWarning, { kind: "joined" }>).code, "");
  assert.equal(readWarning(named.replace("91234567 / 12", "१२३४५६ / १२").replace("FLQDG", "F Œ")).kind, "joined");
  for (const field of ["NAV", "Balance"]) assert.equal((readWarning(named.replace("Cost", field)) as Extract<ParseWarning, { kind: "joined" }>).field, field);
  for (const text of [
    `${named}\n`, `${clipped}\n`, named.replace(" + ", " "), named.replace("INFZ90K01LQ6", "X"), named.replace("Cost", "amount"), named.replace("Cost", "cost"),
    named.replace("1 + 1,00,000.00", "2 + 1,00,000.00"),
    whole.replace("may be part of the name", "may be two numbers"), whole.replace(" (drawn in the scheme name's text)", ""),
    ...["MarketValue", "NAV", "Balance"].map((field) => whole.replace("Cost", field)),
    ...["1.00", "1,000", "+1", "-1"].map((amount) => whole.replace("Cost 1", `Cost ${amount}`)),
  ]) {
    assert.deepEqual(readWarning(text), { kind: "other", text });
  }
  const read = (figure: string, amount: string, parts: string) =>
    `the ${figure} ${amount} was read from numbers printed separately, ${parts}. They may be two numbers, such as the end of a fund's name and its cost: check the line against the PDF.`;
  assert.deepEqual(lines([named, unnamed, whole, clipped, named.replace("Cost", "Balance").replace("FLQDG", "FLQ")]), [
    `Fictiva Liquid Fund (folio 91234567 / 12): ${read("cost", "11,00,000.00", "1 and 1,00,000.00")}`,
    `On a line of folio 91234567 (scheme code 117 IOD1G), ${read("value", "12,34,56,789.01", "1 and 2,34,56,789.01")}`,
    "On a line of folio 91234567 (scheme code FFMP1), the cost 1 was drawn in the same text as the fund's name. It may be the end of the name rather than a cost: check the line against the PDF.",
    "Fictiva Liquid Fund (folio 91234567 / 12): the cost 2,34,567.00 may be missing leading digits. Check whether the 1 printed before it belongs to the figure.",
    `Fictiva Liquid Fund (folio 91234567 / 12): ${read("unit balance", "11,00,000.00", "1 and 1,00,000.00")}`,
  ]);
});

test("malformed repr names and snippets keep the warning's message instead of changing its details", () => {
  for (const repr of [
    String.raw`'Fictiva\q Fund'`,
    String.raw`'Fictiva\xZZ Fund'`,
    String.raw`'Fictiva\u123 Fund'`,
    String.raw`'Fictiva\U00110000 Fund'`,
    "'Fictiva\nFund'",
  ]) {
    for (const text of [closing(`${repr} [FX]`, "1", "2", "-1"), onPage(1, repr)]) {
      assert.deepEqual(readWarning(text), { kind: "other", text });
    }
  }
  const literalSlash = String.raw`'Fictiva\\q Fund'`;
  assert.equal((readWarning(onPage(1, literalSlash)) as Extract<ParseWarning, { kind: "skipped" }>).text, String.raw`Fictiva\q Fund`);
});

test("a fund's rows that don't add up are worded as the Review screen words funds, dates and units", () => {
  assert.deepEqual(lines([flexiGap]), [
    "Fictiva Flexi Cap Fund: after the SIP purchase on 10 Oct 2023, its rows add up to 1,831.591 units, but the statement prints 1,925.629. A row may be missing or misread.",
  ]);
  const liquidLabel = "'Fictiva Liquid Fund - Direct Plan - Growth' [FLQDG]";
  assert.deepEqual(lines([closing(liquidLabel, "8.1", "8.053", "0.047")]), [
    "Fictiva Liquid Fund: its rows add up to 8.100 units, but the statement's closing balance is 8.053. A row may be missing or misread.",
  ]);
  // Each row type as a word; one without a word is "the row".
  const words = [
    ["TransactionType.REDEMPTION", "the redemption"],
    ["SWITCH_IN_MERGER", "the switch in"],
    ["TransactionType.DIVIDEND_REINVEST", "the reinvested dividend"],
    ["TransactionType.STAMP_DUTY_TAX", "the stamp duty"],
    ["TransactionType.SEGREGATION", "the credit of segregated units"],
    ["TransactionType.GIFT_OUT", "the gift given"],
    ["TransactionType.REVERSAL", "the reversal"],
    ["TransactionType.BONUS", "the bonus units"],
    ["TRANSMISSION_IN", "the units received by transmission"],
    ["TransactionType.TRANSMISSION_OUT", "the units passed on by transmission"],
    ["TransactionType.MISC", "the row"],
    ["TransactionType.UNKNOWN", "the row"],
    ["TransactionType.SOMETHING_NEW", "the row"],
  ];
  for (const [type, words_] of words) {
    assert.deepEqual(lines([balance(liquidLabel, "2024-02-29", type, "-12345.5", "102310", "-114655.5")]), [
      `Fictiva Liquid Fund: after ${words_} on 29 Feb 2024, its rows add up to -12,345.500 units, but the statement prints 1,02,310.000. A row may be missing or misread.`,
    ], type);
  }
});

test("a fund a warning names is called what the Review screen calls it, and nothing is made up when it isn't listed", () => {
  // A confirmed fund goes by its listing's name, as the screen's Questions do.
  assert.match(warningLines([flexiGap], { statement, nameOf: () => "Fictiva Flexi Cap Dir Gr" })[0].text, /^Fictiva Flexi Cap Dir Gr: after the SIP purchase /);
  // Its name with control characters, as a CDSL statement prints some, matches the statement's.
  const escaped = flexiGap.replace("'Fictiva Flexi Cap", String.raw`'Fictiva\x02 Flexi Cap`);
  const withControl = ({ folios: [{ folio: "1", schemes: [{ ...flexi, scheme: "Fictiva\u0002 Flexi Cap Fund - Direct Plan - Growth" }] }] } satisfies StatementFixture) as unknown as CasData;
  assert.match(warningLines([escaped], { statement: withControl, nameOf })[0].text, /^Fictiva Flexi Cap Fund: after/);
  // A scheme the screen doesn't list, such as a closed one, by its printed name, shortened as the
  // screen shortens fund names; without a readable name, by its scheme code; without either, "A fund".
  const unlisted = (label: string) => warningLines([closing(label, "1", "2", "-1")], { statement, nameOf })[0].text;
  assert.match(unlisted("'Fictiva Midcap Fund - Direct Plan - Growth' [FMCDG]"), /^Fictiva Midcap Fund: its rows add up to 1\.000 units, /);
  assert.match(unlisted(String.raw`'\x02' [FMCDG]`), /^The fund with scheme code FMCDG: its rows /);
  assert.match(unlisted("'' []"), /^A fund: its rows /);
  assert.match(warningLines([flexiGap], { nameOf })[0].text, /^Fictiva Flexi Cap Fund: after/);
  // A depository statement's fund goes by its ISIN's holding; one the screen doesn't list by its ISIN.
  const holdings = (isin: string) => warningLines([inferred(isin)], { nameOf: (key) => (key === "isin:INFZ90K01BA1" ? "Fictiva Balanced Advantage Fund" : undefined) })[0].text;
  assert.equal(
    holdings("INFZ90K01BA1"),
    "Fictiva Balanced Advantage Fund: its NAV and value couldn't be read from its line, so the largest amount on that line was taken as its value. Check its NAV, value and cost against the PDF.",
  );
  assert.match(holdings("INFZ90K01ZZ9"), /^The fund with ISIN INFZ90K01ZZ9: its NAV and value /);
  assert.match(holdings(""), /^A fund: its NAV and value /);
});

test("a fund that wasn't read says its transactions aren't imported, and where to find it in the PDF", () => {
  const after = "Its transactions aren't in this import: find it in the PDF and add them in Wealthfolio yourself.";
  assert.deepEqual(lines([onPage(3, "'FFXDG-Fictiva X Fund - Direct Plan - Growth / Registrar : CAMS'")]), [
    `A fund on page 3 couldn't be read: “FFXDG-Fictiva X Fund - Direct Plan - Growth / Registrar : CAMS”. ${after}`,
  ]);
  assert.deepEqual(lines([onPage(12, "''")]), [`A fund on page 12 couldn't be read. ${after}`]);
  assert.deepEqual(
    lines(["AMC boundary", "folio boundary", "end of document", "somewhere new"].map((where) => discarded(where, String.raw`'FFYDG-Fictiva\x02 Y Fund'`))),
    [
      `A fund just before the next fund house couldn't be read: “FFYDG-Fictiva Y Fund”. ${after}`,
      `A fund just before the next folio couldn't be read: “FFYDG-Fictiva Y Fund”. ${after}`,
      `A fund at the end of the statement couldn't be read: “FFYDG-Fictiva Y Fund”. ${after}`,
      `A fund couldn't be read: “FFYDG-Fictiva Y Fund”. ${after}`,
    ],
  );
});

test("a CDSL account warning leaves the depository Review screen to do its own check", () => {
  const folios = account("Mutual Fund Folios", "Mutual Fund Folios", "319411.56", "367206.37");
  const demat = account("CDSL Demat Account", "FICTIVA SECURITIES\u0002 LIMITED", "546150.950", "546150.9");
  const unnamed = account("NSDL Demat Account", "", "0", "1250.00");
  assert.equal((lines([folios])[0] as WarningLine).message, folios);
  // The holdings Review screen checks every account itself, allowing for rounding.
  assert.deepEqual(lines([folios, demat, unnamed, flexiGap], { checksAccounts: true }), [lines([flexiGap])[0]]);
  // Figures it can't read keep casparser's text to copy and report.
  for (const text of [account("Mutual Fund Folios", "Mutual Fund Folios", "NaN", "1000"), account("Mutual Fund Folios", "Mutual Fund Folios", "1000", "x".repeat(65))]) {
    assert.equal(readWarning(text).kind, "other", text);
    assert.deepEqual(lines([text], { checksAccounts: true }), [{ text: "casparser found something it couldn't read cleanly. To report it, copy its message:", message: text }]);
  }
});

test("a warning the add-on doesn't recognise keeps casparser's text to copy and report", () => {
  assert.deepEqual(lines(["Fictiva\u0002 Flexi Cap Fund: something new happened  here"]), [
    { text: "casparser found something it couldn't read cleanly. To report it, copy its message:", message: "Fictiva Flexi Cap Fund: something new happened here" },
  ]);
});

test("a closing balance warning isn't repeated beside the question about its fund, and each line shows once", () => {
  const flexiClosing = closing(FLEXI, "2798.066", "2892.104", "-94.038");
  const liquidClosing = closing("'Fictiva Liquid Fund - Direct Plan - Growth' [FLQDG]", "8", "8.053", "-0.053");
  const midcapClosing = closing("'Fictiva Midcap Fund - Direct Plan - Growth' [FMCDG]", "1", "2", "-1");
  // A detailed Review screen asks about Flexi Cap, whose rows add up to less than its closing balance.
  // Liquid's rows add up by the add-on's sum, so it isn't asked about; Midcap isn't on the statement.
  assert.deepEqual(lines([flexiGap, flexiClosing, liquidClosing, midcapClosing], { asksUnbalanced: true }).map((l) => (l as string).split(":")[0]), [
    "Fictiva Flexi Cap Fund",
    "Fictiva Liquid Fund",
    "Fictiva Midcap Fund",
  ]);
  // A screen that doesn't ask keeps it.
  assert.equal(lines([flexiClosing]).length, 1);
  // Two folios holding the scheme: left out only when every one is asked about.
  const twice = (other: CasScheme) => (({ folios: [{ folio: "1", schemes: [flexi] }, { folio: "2", schemes: [other] }] } satisfies StatementFixture) as unknown as CasData);
  assert.equal(warningLines([flexiClosing], { statement: twice(flexi), nameOf, asksUnbalanced: true }).length, 0);
  assert.equal(warningLines([flexiClosing], { statement: twice({ ...flexi, close_calculated: flexi.close }), nameOf, asksUnbalanced: true }).length, 1);
  // A warning repeated word for word, or naming a fund in two ways that read the same, shows once.
  const escaped = flexiGap.replace("'Fictiva Flexi Cap", String.raw`'Fictiva\x02 Flexi Cap`);
  assert.equal(lines([flexiGap, flexiGap, escaped]).length, 1);
  assert.deepEqual(lines([]), []);
});

test("a fund whose rows don't add up that the screen doesn't ask about has its closing balance among the warnings, once (#348)", () => {
  const flexiClosing = closing(FLEXI, "2798.0660", "2892.104", "-94.038");
  const said = "Fictiva Flexi Cap Fund: its rows add up to 2,798.066 units, but the statement's closing balance is 2,892.104. A row may be missing or misread.";
  const unasked = { asksUnbalanced: true, unasked: [flexi] };
  // Without casparser's warning about it, the add-on's own, after casparser's.
  assert.deepEqual(lines([flexiGap], unasked), [lines([flexiGap])[0], said]);
  // With it, casparser's, figures written either way, and no other.
  assert.deepEqual(lines([flexiClosing, flexiGap], unasked), [lines([flexiClosing])[0], lines([flexiGap])[0]]);
  assert.equal(lines([flexiClosing], unasked).length, 1);
  // In two folios, keep a warning about the other printed balance, not a second warning about this one.
  const balanced = { ...flexi, close: "2701", close_calculated: "2701" };
  const inTwoFolios = (scheme: CasScheme, other = balanced): Partial<WarningContext> => (({
    asksUnbalanced: true, unasked: [scheme], statement: { folios: [{ schemes: [scheme] }, { schemes: [other] }] },
  } satisfies ContextFixture) as unknown as Partial<WarningContext>);
  const otherFolio = closing(FLEXI, "2700", "2701", "-1");
  const reset = closing(FLEXI, "2800", "2892.104", "-92.104");
  const resynced = { ...flexi, transactions: [({ units: flexi.close_calculated, balance: "2800" } satisfies Partial<CasTransaction>) as CasTransaction] };
  assert.deepEqual(lines([reset, otherFolio], inTwoFolios(resynced)), [lines([otherFolio])[0], said]);
  const samePrinted = { ...flexi, close_calculated: flexi.close, transactions: [({ units: flexi.close, balance: flexi.close } satisfies Partial<CasTransaction>) as CasTransaction] };
  assert.deepEqual(lines([reset], inTwoFolios(resynced, samePrinted)), [said]);
  // Two folios could have produced the warning. Drop it only when both have their own closing line.
  const another = { ...flexi, close_calculated: "2799.066", transactions: [({ units: "2799.066", balance: "2800" } satisfies Partial<CasTransaction>) as CasTransaction] };
  const threeFolios = ({
    asksUnbalanced: true, unasked: [{ ...resynced }, { ...another }],
    statement: { folios: [{ schemes: [resynced] }, { schemes: [another] }, { schemes: [balanced] }] },
  } satisfies ContextFixture) as unknown as Partial<WarningContext>;
  assert.deepEqual(lines([reset], threeFolios), [said, said.replace("2,798.066", "2,799.066")]);
  assert.deepEqual(lines([reset], { ...threeFolios, unasked: [{ ...resynced }] }), [lines([reset])[0], said]);
  const tiny = { ...flexi, close_calculated: "0.0000001" };
  const exponential = closing(FLEXI, "1E-7", "2892.104", "-2892.1039999");
  assert.deepEqual(lines([exponential], inTwoFolios(tiny)), lines([exponential]));
  assert.deepEqual(lines([flexiClosing, closing(FLEXI, "2798.066", "2892.104", "-94.038")], unasked), lines([flexiClosing]));
  // A screen that asks about every fund, or doesn't ask at all, has none of its own.
  assert.deepEqual(lines([flexiGap], { asksUnbalanced: true }), lines([flexiGap]));
  assert.deepEqual(lines([], { unasked: [flexi] }), []);
});

test("a parser closing warning with the same figures as a settled fund can come from another fund (#348)", () => {
  const own = { ...flexi, scheme: "", close: "20", close_calculated: "11", transactions: [({ units: "11", balance: "20" } satisfies Partial<CasTransaction>) as CasTransaction] };
  const other = { ...liquid, scheme: "", rta_code: own.rta_code, rta: "KFINTECH", close: "20", close_calculated: "20", transactions: [({ units: "20", balance: "11" } satisfies Partial<CasTransaction>) as CasTransaction] };
  const parsed = closing("'' [FFCDG]", "11", "20", "-9");
  const context = ({ asksUnbalanced: true, unasked: [own], statement: { folios: [{ schemes: [other] }, { schemes: [own] }] } } satisfies ContextFixture) as unknown as Partial<WarningContext>;
  assert.deepEqual(lines([parsed], context).map((line) => (line as string).split(":")[0]).sort(), ["Fictiva Flexi Cap Fund", "Fictiva Liquid Fund"]);
});

test("a closing balance warning with either figure longer than 64 characters matches no fund's closing line (#384)", () => {
  const said = "Fictiva Flexi Cap Fund: its rows add up to 2,798.066 units, but the statement's closing balance is 2,892.104. A row may be missing or misread.";
  const unasked = { asksUnbalanced: true, unasked: [flexi] };
  const [gap] = lines([flexiGap]);
  // As printed, the warning is Flexi Cap's closing balance line.
  assert.deepEqual(lines([closing(FLEXI, "2798.066", "2892.104", "-94.038"), flexiGap], unasked), [said, gap]);
  // With leading zeroes past 64 characters it isn't, as with any other figure: the screen adds its own.
  const pad = (figure: string) => figure.padStart(65, "0");
  assert.deepEqual(lines([closing(FLEXI, "2798.066", pad("2892.104"), "-94.038"), flexiGap], unasked), [gap, said]);
  assert.deepEqual(lines([closing(FLEXI, pad("2798.066"), "2892.104", "-94.038"), flexiGap], unasked), [gap, said]);
  assert.deepEqual(lines([closing(FLEXI, "2798.066", "2892.105", "-94.039"), flexiGap], unasked), [gap, said]);
});
